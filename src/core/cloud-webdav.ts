import http from 'http'
import https from 'https'
import tls from 'tls'
import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { Transform } from 'stream'
import type { TransformCallback } from 'stream'
import type { CloudBackendProfile, CloudErrorCode, CloudManifestEntry, CloudManifestV1 } from './types'
import { getCloudManifestCachePath, toWinLongPath } from './user-paths'

/**
 * 云端冷归档的 WebDAV 传输与 manifest 协议层。
 *
 * 为什么不用 fetch / http-client：大包上传必须显式 Content-Length、发送期与收尾期用
 * 不同超时，还要手动控制跨源重定向与代理隧道；fetch 无法精确观测这些阶段。
 */

export type ProxyResolver = (targetUrl: string) => Promise<string>

export interface WebDavTransportDeps {
  /** 主进程注入 async (u) => session.defaultSession.resolveProxy(u)；单测默认 DIRECT */
  resolveProxy?: ProxyResolver
  httpAgent?: http.Agent
  httpsAgent?: https.Agent
}

export interface CloudWebDavClientOptions {
  webdavUrl: string
  backendProfile: CloudBackendProfile
  remoteBasePath: string
  username: string
  deviceId: string
  /** 密码只经此函数按需读取，任何字段/日志都不持有明文 */
  getPassword: () => string | null | Promise<string | null>
  uploadLimitKBps?: number
  transport?: WebDavTransportDeps
  stallTimeoutMs?: number
  standardFinalizeTimeoutMs?: number
  responseStallTimeoutMs?: number
  /** 响应体缓冲上限，默认 16MiB；仅为测试可注入更小值 */
  maxResponseBytes?: number
  redirectLimit?: number
  /** 上次探针结果，默认 false（安全降级为不支持 MOVE） */
  supportsMove?: boolean
}

export interface WebDavResponse {
  statusCode: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}

export interface WebDavPropfindEntry {
  href: string
  /** normalizeHrefPath 后的解码路径 */
  path: string
  name: string
  isCollection: boolean
  contentLength?: number
  lastModified?: number
}

export interface WebDavConnectionStep {
  name: string
  ok: boolean
  detail?: string
}

export interface WebDavConnectionResult {
  ok: boolean
  latencyMs: number
  supportsMove: boolean
  supportsRange: boolean
  steps: WebDavConnectionStep[]
}

export interface CleanupOrphanBlobsOptions {
  gameId: string
  dryRun?: boolean
  ignoreGraceWindow?: boolean
  /** WAL 在途 archiveId，由服务层注入；本模块不读写 WAL */
  walArchiveIds?: Iterable<string>
  now?: number
}

export interface CleanupOrphanBlobsResult {
  scannedCount: number
  orphanCount: number
  deletedCount: number
  skippedRecentCount: number
  freedBytes: number
  errors: string[]
}

export class CloudWebDavError extends Error {
  public readonly code: CloudErrorCode

  constructor(code: CloudErrorCode, message: string) {
    super(message)
    this.name = 'CloudWebDavError'
    this.code = code
  }
}

interface RequestSpec {
  method: string
  headers: Record<string, string>
  body?: Buffer
  filePath?: string
  fileSize?: number
  byteRate?: number
  /** 跨源重定向后禁止重新注入 Basic 鉴权 */
  stripAuth?: boolean
  /** 取消信号：收到 abort 时销毁请求与文件流，以 AbortError 语义抛出 */
  signal?: AbortSignal
  /** 上传进度：按从本地文件读出的字节数回调（含限速前的读入量） */
  onProgress?: (bytes: number, total: number) => void
  /** 下载落盘路径：响应体直接流式写入文件，绝不整包缓冲进内存 */
  downloadPath?: string
}

export interface PutFileOptions {
  contentType?: string
  signal?: AbortSignal
  onProgress?: (bytes: number, total: number) => void
}

function createAbortError(message = '上传已取消'): Error {
  // 不能复用 CloudWebDavError：调用方需要靠 name === 'AbortError' 区分“主动暂停”与真实传输失败
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

type TimeoutErrorCode =
  | 'ERR_LZ_STALL_TIMEOUT'
  | 'ERR_LZ_FINALIZE_TIMEOUT'
  | 'ERR_LZ_RESPONSE_STALL_TIMEOUT'

const TIMEOUT_CODE_REASONS: ReadonlyMap<string, string> = new Map([
  ['ERR_LZ_STALL_TIMEOUT', '发送停滞超时（stall timeout）'],
  ['ERR_LZ_FINALIZE_TIMEOUT', '收尾等待超时（finalize timeout）'],
  ['ERR_LZ_RESPONSE_STALL_TIMEOUT', '响应停滞超时（response stall timeout）']
])

function createTimeoutError(code: TimeoutErrorCode, rawMessage: string): Error {
  // 内部超时与底层网络错误都经 mapWebDavTransportError 映射，必须用 code 区分具体阶段
  const err = new Error(rawMessage) as Error & { code?: string }
  err.code = code
  return err
}

interface ProxyDirective {
  type: 'DIRECT' | 'PROXY' | 'HTTPS'
  host?: string
  port?: number
}

export const FINALIZE_TIMEOUT_MIN_MS = 600_000
export const FINALIZE_TIMEOUT_MAX_MS = 3_600_000
const OPENLIST_SUSTAINED_BYTES_PER_SECOND = 1.5 * 1024 * 1024
const DEFAULT_STALL_TIMEOUT_MS = 30_000
const DEFAULT_STANDARD_FINALIZE_TIMEOUT_MS = 120_000
const DEFAULT_RESPONSE_STALL_TIMEOUT_MS = 60_000
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024
const DEFAULT_REDIRECT_LIMIT = 3
const PROPFIND_BODY = Buffer.from(
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:"><d:prop>' +
  '<d:resourcetype/><d:getcontentlength/><d:getlastmodified/>' +
  '</d:prop></d:propfind>',
  'utf8'
)

export function encodeWebDavSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  )
}

export function buildWebDavUrl(baseUrl: string, ...relSegments: string[]): string {
  const u = new URL(baseUrl)
  const baseParts = u.pathname.split('/').filter(Boolean)
  const rawParts = relSegments.flatMap((s) => s.split('/')).filter(Boolean)
  // fail-closed：不静默丢弃 '.'/'..'，否则写请求会落到调用方没预期的路径上
  for (const part of rawParts) {
    if (part === '.' || part === '..') {
      throw new CloudWebDavError('CLOUD_INVALID_PATH', `WebDAV 路径段非法：${part}`)
    }
  }
  const extraParts = rawParts.map(encodeWebDavSegment)
  u.pathname = '/' + [...baseParts, ...extraParts].join('/')
  return u.toString()
}

export function normalizeHrefPath(href: string): string {
  const pathOnly = href.startsWith('http://') || href.startsWith('https://')
    ? new URL(href).pathname
    : href
  return decodeURIComponent(pathOnly).replace(/\/+$/, '') || '/'
}

/**
 * 收尾等待按包体估算：openlist_115 沿用 [10min, 60min] 夹取；
 * standard_webdav 以调用方的固定值（默认 120s）为下限，大包按同一吞吐估算放宽到上限。
 *
 * 为什么 standard 也要放宽：OpenList+115 接入时 backendProfile 常是 standard_webdav，
 * 实测 308MB 包体送完后收尾约 118s，紧贴 120s 上限会偶发 finalize timeout。
 * 小包不套用 FINALIZE_TIMEOUT_MIN_MS——把 120s 抬到 600s 只会让真正卡死的上传白等 10 分钟。
 */
export function computeFinalizeTimeoutMs(
  backendProfile: CloudBackendProfile,
  totalBytes: number,
  standardFinalizeTimeoutMs: number = DEFAULT_STANDARD_FINALIZE_TIMEOUT_MS
): number {
  const estimated = Math.ceil(totalBytes / OPENLIST_SUSTAINED_BYTES_PER_SECOND) * 1000
  if (backendProfile === 'openlist_115') {
    return Math.min(FINALIZE_TIMEOUT_MAX_MS, Math.max(FINALIZE_TIMEOUT_MIN_MS, estimated))
  }
  return Math.max(standardFinalizeTimeoutMs, Math.min(FINALIZE_TIMEOUT_MAX_MS, estimated))
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

function decodeXmlText(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
}

/**
 * 令牌桶容量：至少保留 64KB 最小突发；高限速时容量必须覆盖单个 50ms tick 的补充量，
 * 否则 tick 末封顶会把稳态吞吐压到 capacity/0.05，设定 2048KB/s 也跑不满。
 */
export function computeThrottleCapacity(bytesPerSecond: number): number {
  return Math.max(64 * 1024, Math.ceil((bytesPerSecond * 50) / 1000))
}

/** 按动态容量（下限 64KB，高限速时抬升到覆盖单个 50ms tick 补充量）切片的令牌桶；uploadLimitKBps <= 0 时调用方不接此流 */
export class ThrottleTransform extends Transform {
  private readonly bytesPerSecond: number
  private readonly timer: NodeJS.Timeout
  private tokens = 0
  private readonly capacity: number
  private pending: Buffer | null = null
  private pendingCallback: TransformCallback | null = null
  private blocked = false

  constructor(bytesPerSecond: number) {
    super()
    this.bytesPerSecond = bytesPerSecond
    this.capacity = computeThrottleCapacity(bytesPerSecond)
    this.tokens = this.capacity
    this.timer = setInterval(() => {
      this.tokens = Math.min(this.capacity, this.tokens + this.bytesPerSecond / 20)
      this.flush()
    }, 50)
    this.timer.unref?.()
  }

  public _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.pending = chunk
    this.pendingCallback = callback
    this.flush()
  }

  public _read(size: number): void {
    // 为什么必须先调父类：Transform 在 readable 缓冲达到高水位时会把 writable callback
    // 暂存到内部状态，只有 Transform.prototype._read 会在下游排空时释放它；漏调会让
    // source.pipe(throttle) 在上游写侧永久停住，真实慢 socket 背压下死锁
    super._read(size)
    this.blocked = false
    this.flush()
  }

  private flush(): void {
    // 按令牌增量切片输出：低限速下每次只放行少量字节，收到的阻塞数据不会让
    // 发送停滞计时器误判（源文件早已读空，实际进展只体现在这里）
    while (this.pending && !this.blocked) {
      const take = Math.min(Math.floor(this.tokens), this.pending.length)
      if (take <= 0) return
      const chunk = this.pending
      this.tokens -= take
      if (take >= chunk.length) {
        this.pending = null
        if (!this.push(chunk)) this.blocked = true
      } else {
        this.pending = chunk.subarray(take)
        if (!this.push(chunk.subarray(0, take))) this.blocked = true
      }
    }
    if (this.pending) return
    const callback = this.pendingCallback
    this.pendingCallback = null
    if (callback) callback()
  }

  public _flush(callback: TransformCallback): void {
    this.clearTimer()
    callback()
  }

  public _destroy(err: Error | null, callback: (err?: Error | null) => void): void {
    this.clearTimer()
    callback(err)
  }

  private clearTimer(): void {
    clearInterval(this.timer)
  }
}

class KeyedMutex {
  private tails = new Map<string, Promise<void>>()

  public async runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) || Promise.resolve()
    const next = previous.catch(() => undefined).then(fn)
    const tail = next.then(() => undefined, () => undefined)
    this.tails.set(key, tail)
    try {
      return await next
    } finally {
      // 队列排空后删键，否则长跑进程会按 gameId/端点无限累积已完成的 Promise
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
  }
}

/**
 * 锁必须跨实例共享：main 每个 WebDAV 方法都新建 client，实例字段的互斥等于没有。
 * 键 = 规范化远端基址 + remoteBasePath + gameId，唯一标识“同一份远端 manifest”：
 * 同端点不同 gameId 是两份独立清单可并行；不含用户名/密码是因为锁保护的是远端位置，
 * 主进程同一时刻只有一套凭据，若把凭据算进键反而会让同一文件出现两把锁。
 */
const MANIFEST_MUTEX = new KeyedMutex()

function normalizeRemoteBase(webdavUrl: string): string {
  try {
    // URL 会归一 host 大小写与默认端口；路径大小写可能被后端区分，不能整体 lowercase
    return new URL(webdavUrl).toString().replace(/\/+$/, '')
  } catch {
    return String(webdavUrl || '').trim().replace(/\/+$/, '')
  }
}

function manifestLockKey(
  options: Pick<CloudWebDavClientOptions, 'webdavUrl' | 'remoteBasePath'>,
  gameId: string
): string {
  const root = String(options.remoteBasePath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
  return `${normalizeRemoteBase(options.webdavUrl)}\0${root}\0${gameId}`
}

const TLS_ERROR_CODES: ReadonlySet<string> = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
])

/**
 * 只输出白名单内的 Node 传输层固定错误码：底层 message 可能夹带请求 URL、userinfo、
 * Authorization、查询参数等凭据，任意回显会经 UI toast 泄露；白名单外一律降级为通用文案。
 */
const SAFE_TRANSPORT_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_FAIL',
  'EAI_NONAME',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENETDOWN',
  'ENOTSOCK',
  'ENOTCONN',
  'EPROTO',
  'ERR_SOCKET_CLOSED',
  'ERR_SOCKET_TIMEOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_HTTP_REQUEST_TIMEOUT',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_WRONG_VERSION_NUMBER'
])

/** 只回显自有固定文案或 Node 固定套接字短语；按精确匹配，不截断、不改写任意底层文本 */
const SAFE_TRANSPORT_MESSAGES: ReadonlyMap<string, string> = new Map([
  ['socket hang up', 'socket hang up'],
  ['Client network socket disconnected before secure TLS connection was established', 'TLS 连接在建立前被断开'],
  ['下载连接提前中断', '下载连接提前中断'],
  ['下载未完整接收', '下载未完整接收']
])

const MAX_TRANSPORT_CAUSE_DEPTH = 3

/**
 * 底层错误只保留白名单 code 或自有固定原因，绝不回显任意 message，
 * 从根上避免 URL userinfo、Authorization、查询参数等凭据进入文案。
 * 部分包装错误只有 cause 携带 code，有限深度向下读取（固定上限同时挡住循环引用）。
 */
function describeTransportCause(err: Error): string {
  let current: unknown = err
  for (let depth = 0; depth < MAX_TRANSPORT_CAUSE_DEPTH && current && typeof current === 'object'; depth += 1) {
    const rawCode = (current as { code?: unknown }).code
    if (typeof rawCode === 'string' && SAFE_TRANSPORT_CODES.has(rawCode)) return rawCode
    const rawMessage = (current as { message?: unknown }).message
    if (typeof rawMessage === 'string') {
      const safeReason = SAFE_TRANSPORT_MESSAGES.get(rawMessage.split(/\r?\n/)[0].trim())
      if (safeReason) return safeReason
    }
    current = (current as { cause?: unknown }).cause
  }
  return ''
}

export type MappedTransportError = CloudWebDavError | (Error & { readonly code?: string | number })

export function mapWebDavTransportError(err: Error, method: string): MappedTransportError {
  if (err instanceof CloudWebDavError) return err
  const raw = err as Error & { code?: unknown }
  const code = typeof raw?.code === 'string' ? raw.code : ''
  // 主动取消不是网络错误：Node 的 AbortError 常带 code=ABORT_ERR，必须先于 code/原因映射判断
  if (raw?.name === 'AbortError' || code === 'ABORT_ERR') return err
  if (TLS_ERROR_CODES.has(code)) {
    return new CloudWebDavError('CLOUD_WEBDAV_HTTP_ERROR', 'WebDAV TLS 证书校验失败')
  }
  const timeoutReason = TIMEOUT_CODE_REASONS.get(code)
  if (timeoutReason) {
    return new CloudWebDavError(
      'CLOUD_WEBDAV_HTTP_ERROR',
      `${method} 请求失败（网络错误或超时：${timeoutReason}）`
    )
  }
  const cause = describeTransportCause(err)
  if (cause) {
    return new CloudWebDavError(
      'CLOUD_WEBDAV_HTTP_ERROR',
      `${method} 请求失败（网络错误或超时：${cause}）`
    )
  }
  return new CloudWebDavError('CLOUD_WEBDAV_HTTP_ERROR', `${method} 请求失败（网络错误或超时）`)
}

export class CloudWebDavClient {
  private options: CloudWebDavClientOptions
  private transport: WebDavTransportDeps
  private supportsMove: boolean
  /** 本实例已确认存在的集合（相对 webdavUrl 根，含 remoteBasePath 各段），避免每次 PUT 重复 MKCOL */
  private ensuredCollections = new Set<string>()

  constructor(options: CloudWebDavClientOptions) {
    this.options = options
    this.transport = options.transport || {}
    this.supportsMove = options.supportsMove === true
  }

  // -------------------------------------------------------------------------
  // 公共 WebDAV 操作
  // -------------------------------------------------------------------------

  public buildUrl(...relSegments: string[]): string {
    return buildWebDavUrl(this.options.webdavUrl, this.options.remoteBasePath, ...relSegments)
  }

  /** 相对 webdavUrl 根构建地址（remoteBasePath 自身的层级创建用） */
  private buildRootUrl(...relSegments: string[]): string {
    return buildWebDavUrl(this.options.webdavUrl, ...relSegments)
  }

  /**
   * WebDAV 不会为 PUT 隐式创建目录：目标集合不存在时服务端返回 409
   * （OpenList+115 实测，单段只建子集合同样 409）。因此从 webdavUrl 根开始逐段 MKCOL，
   * remoteBasePath 自身也包含在内——全新远端根不会被服务端自动创建，漏建时首个 MKCOL/PUT 即 409。
   * 根层级必须走 buildRootUrl，不能经 buildUrl 再拼一次 remoteBasePath。
   * 405/301 由 mkcol 视为已存在；其余失败照常抛出，不能吞成上传成功。
   */
  private async ensureParentCollections(relPath: string): Promise<void> {
    const baseSegments = this.options.remoteBasePath.split('/').filter(Boolean)
    const relSegments = relPath.split('/').filter(Boolean)
    // 最后一段是文件本身，只创建父集合
    const segments = [...baseSegments, ...relSegments.slice(0, -1)]
    let prefix = ''
    for (const segment of segments) {
      prefix = prefix ? `${prefix}/${segment}` : segment
      if (this.ensuredCollections.has(prefix)) continue
      await this.mkcolFromRoot(prefix)
      this.ensuredCollections.add(prefix)
    }
  }

  /** 普通 JSON/XML 写入；never chunked */
  public async putText(relPath: string, text: string, contentType = 'application/octet-stream'): Promise<void> {
    const body = Buffer.from(text, 'utf8')
    await this.ensureParentCollections(relPath)
    const res = await this.sendWithRedirects(this.buildUrl(relPath), {
      method: 'PUT',
      headers: { 'Content-Type': contentType, 'Content-Length': String(body.length) },
      body
    })
    this.ensureSuccess(res, 'PUT')
  }

  /** 文件上传：显式 Content-Length，可选令牌桶限速；第三参兼容旧 contentType 字符串 */
  public async putFile(
    relPath: string,
    localFile: string,
    contentTypeOrOptions: string | PutFileOptions = 'application/octet-stream'
  ): Promise<void> {
    const options: PutFileOptions = typeof contentTypeOrOptions === 'string'
      ? { contentType: contentTypeOrOptions }
      : contentTypeOrOptions
    await this.ensureParentCollections(relPath)
    const stats = await fs.promises.stat(toWinLongPath(localFile))
    const byteRate = (this.options.uploadLimitKBps || 0) > 0 ? this.options.uploadLimitKBps! * 1024 : undefined
    const res = await this.sendWithRedirects(this.buildUrl(relPath), {
      method: 'PUT',
      headers: { 'Content-Type': options.contentType || 'application/octet-stream', 'Content-Length': String(stats.size) },
      filePath: localFile,
      fileSize: stats.size,
      byteRate,
      signal: options.signal,
      onProgress: options.onProgress
    })
    this.ensureSuccess(res, 'PUT')
  }

  /**
   * 流式下载到本地文件：与 putFile 共用同一套代理/重定向/鉴权管线。
   * 先写同目录临时文件，完整收完后原子改名，失败或取消时只清理临时文件，
   * 不会留下半包，也不会提前破坏已存在的旧文件。
   */
  public async downloadFile(
    relPath: string,
    localFile: string,
    onProgress?: (bytes: number, total: number) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const res = await this.sendWithRedirects(this.buildUrl(relPath), {
      method: 'GET',
      headers: {},
      downloadPath: localFile,
      onProgress,
      signal
    })
    // 非 2xx 时响应体没有被写入任何文件，这里沿用 GET 的统一错误映射
    this.ensureSuccess(res, 'GET')
  }

  /** 404 返回 null；401/403/5xx/网络错误照常抛错 */
  public async getTextOrNull(relPath: string): Promise<string | null> {
    const res = await this.sendWithRedirects(this.buildUrl(relPath), { method: 'GET', headers: {} })
    if (res.statusCode === 404) return null
    this.ensureSuccess(res, 'GET')
    return res.body.toString('utf8')
  }

  public async head(relPath: string): Promise<WebDavResponse | null> {
    const res = await this.sendWithRedirects(this.buildUrl(relPath), { method: 'HEAD', headers: {} })
    if (res.statusCode === 404) return null
    this.ensureSuccess(res, 'HEAD')
    return res
  }

  public async propfind(relPath: string, depth: '0' | '1' = '0'): Promise<WebDavPropfindEntry[]> {
    const res = await this.sendWithRedirects(this.buildUrl(relPath), {
      method: 'PROPFIND',
      headers: {
        Depth: depth,
        'Content-Type': 'application/xml; charset=utf-8',
        'Content-Length': String(PROPFIND_BODY.length)
      },
      body: PROPFIND_BODY
    })
    if (res.statusCode === 404) return []
    if (res.statusCode !== 207 && res.statusCode !== 200) {
      if (res.statusCode === 401 || res.statusCode === 403) {
        throw new CloudWebDavError('CLOUD_WEBDAV_AUTH_FAILED', 'WebDAV 鉴权失败，请检查用户名与密码')
      }
      throw new CloudWebDavError('CLOUD_WEBDAV_HTTP_ERROR', `PROPFIND 失败（HTTP ${res.statusCode}）`)
    }
    return this.parsePropfind(res.body.toString('utf8'))
  }

  public async mkcol(relPath: string): Promise<boolean> {
    return this.sendMkcol(this.buildUrl(relPath))
  }

  /** 相对 webdavUrl 根建集合：remoteBasePath 各段自身的创建不能经 buildUrl 二次拼接 */
  private async mkcolFromRoot(rootRelPath: string): Promise<boolean> {
    return this.sendMkcol(this.buildRootUrl(rootRelPath))
  }

  private async sendMkcol(url: string): Promise<boolean> {
    const res = await this.sendWithRedirects(url, {
      method: 'MKCOL',
      headers: { 'Content-Length': '0' }
    })
    if (res.statusCode >= 200 && res.statusCode < 300) return true
    if (res.statusCode === 405 || res.statusCode === 301) return false
    this.ensureSuccess(res, 'MKCOL')
    return true
  }

  public async move(fromRelPath: string, toRelPath: string, overwrite = true): Promise<void> {
    const res = await this.sendWithRedirects(this.buildUrl(fromRelPath), {
      method: 'MOVE',
      headers: {
        Destination: this.buildUrl(toRelPath),
        Overwrite: overwrite ? 'T' : 'F',
        'Content-Length': '0'
      }
    })
    this.ensureSuccess(res, 'MOVE')
  }

  public async delete(relPath: string): Promise<boolean> {
    const res = await this.sendWithRedirects(this.buildUrl(relPath), {
      method: 'DELETE',
      headers: { 'Content-Length': '0' }
    })
    if (res.statusCode === 404) return false
    this.ensureSuccess(res, 'DELETE')
    return true
  }

  // -------------------------------------------------------------------------
  // 6 步连通性与能力探针（§4.1.3）
  // -------------------------------------------------------------------------

  public async testConnection(): Promise<WebDavConnectionResult> {
    const startedAt = Date.now()
    const steps: WebDavConnectionStep[] = []
    const push = (name: string, ok: boolean, detail?: string) => steps.push({ name, ok, detail })
    let probeName: string
    let movedName: string

    try {
      const base = new URL(this.options.webdavUrl)
      if (base.protocol !== 'http:' && base.protocol !== 'https:') {
        throw new CloudWebDavError('CLOUD_WEBDAV_HTTP_ERROR', 'WebDAV 地址必须是 http:// 或 https://')
      }
      const directLoopback = isLoopbackHost(base.hostname)
      if (!directLoopback && this.transport.resolveProxy) {
        await this.transport.resolveProxy(this.options.webdavUrl)
      }
      push('url', true, directLoopback ? 'loopback 直连' : '代理策略已解析')

      const baseParts = this.options.remoteBasePath.split('/').filter(Boolean)
      const baseEntries = await this.propfind('', '0')
      if (baseEntries.length === 0) {
        let current: string[] = []
        for (const part of baseParts) {
          current = [...current, part]
          const prefix = current.join('/')
          await this.mkcolFromRoot(prefix)
          this.ensuredCollections.add(prefix)
        }
      } else {
        // 基址已存在：WebDAV 中集合存在必然带父集合，整条链记入缓存，
        // 否则后续 putText 探针会再对 remoteBasePath 发一次多余的 MKCOL
        let current: string[] = []
        for (const part of baseParts) {
          current = [...current, part]
          this.ensuredCollections.add(current.join('/'))
        }
      }
      push('base-directory', true)

      const probeId = randomUUID().slice(0, 8)
      probeName = `.lz_probe_${probeId}.tmp`
      movedName = `.lz_probe_${probeId}.moved`
      await this.putText(probeName, 'LZ_PROBE_V5', 'text/plain; charset=utf-8')
      push('write', true)

      // MOVE 失败时探针仍叫 .tmp；Range 必须打实际存在的那个名字
      let currentProbeName = probeName
      try {
        await this.move(probeName, movedName, true)
        this.supportsMove = true
        currentProbeName = movedName
        push('move', true, '支持 MOVE')
      } catch (err: any) {
        this.supportsMove = false
        push('move', true, `不支持 MOVE，降级为双 PUT（${err?.code || 'HTTP'}）`)
      }

      let supportsRange = false
      try {
        const rangeRes = await this.sendWithRedirects(this.buildUrl(currentProbeName), {
          method: 'GET',
          headers: { Range: 'bytes=0-3', 'Content-Length': '0' }
        })
        supportsRange = rangeRes.statusCode === 206 && rangeRes.body.toString('utf8') === 'LZ_P'
      } catch {
        supportsRange = false
      }
      push('range', supportsRange, supportsRange ? '支持 Range' : '不支持 Range')

      await this.delete(movedName).catch(() => false)
      await this.delete(probeName).catch(() => false)
      push('cleanup', true)
    } catch (err: any) {
      push('failed', false, err?.message || '未知错误')
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        supportsMove: this.supportsMove,
        supportsRange: false,
        steps
      }
    }

    return {
      ok: steps.every((step) => step.ok || step.name === 'range'),
      latencyMs: Date.now() - startedAt,
      supportsMove: this.supportsMove,
      supportsRange: steps.some((step) => step.name === 'range' && step.ok),
      steps
    }
  }

  // -------------------------------------------------------------------------
  // manifest 读取、三路合并与零蒸发提交（§4.1.4）
  // -------------------------------------------------------------------------

  public async readManifestWithFallback(gameId: string): Promise<{ manifest: CloudManifestV1; rawText: string | null }> {
    const emptyManifest = (): CloudManifestV1 => ({
      schemaVersion: 1,
      gameId,
      revision: 0,
      updatedAt: '',
      writerDeviceId: '',
      entries: {}
    })

    const parseValid = (raw: string): CloudManifestV1 | null => {
      try {
        const parsed = JSON.parse(raw)
        if (parsed && parsed.schemaVersion === 1 && parsed.entries && typeof parsed.entries === 'object') {
          return parsed as CloudManifestV1
        }
        return null
      } catch {
        return null
      }
    }

    const mainRes = await this.getTextOrNull(`${gameId}/manifest.json`)
    if (mainRes !== null) {
      const valid = parseValid(mainRes)
      if (valid) return { manifest: valid, rawText: mainRes }
      const prevRes = await this.getTextOrNull(`${gameId}/manifest.prev.json`)
      if (prevRes !== null) {
        const validPrev = parseValid(prevRes)
        if (validPrev) return { manifest: validPrev, rawText: prevRes }
      }
      throw new CloudWebDavError('CLOUD_MANIFEST_CORRUPTED', '远端 manifest.json 与备份清单均损坏')
    }

    const prevRes = await this.getTextOrNull(`${gameId}/manifest.prev.json`)
    if (prevRes !== null) {
      const validPrev = parseValid(prevRes)
      if (validPrev) return { manifest: validPrev, rawText: prevRes }
      throw new CloudWebDavError('CLOUD_MANIFEST_CORRUPTED', '远端 manifest.json 缺失且 manifest.prev.json 已损坏')
    }

    return { manifest: emptyManifest(), rawText: null }
  }

  public async getManifest(gameId: string): Promise<CloudManifestV1> {
    return (await this.readManifestWithFallback(gameId)).manifest
  }

  public async commitManifestAtomic(
    gameId: string,
    mutator: (draft: CloudManifestV1) => void
  ): Promise<CloudManifestV1> {
    return MANIFEST_MUTEX.runExclusive(manifestLockKey(this.options, gameId), async () => {
      const { manifest: remote, rawText: prevRaw } = await this.readManifestWithFallback(gameId)
      const localNext = structuredClone(remote)
      mutator(localNext)

      const merged: CloudManifestV1 = {
        schemaVersion: 1,
        gameId,
        revision: Math.max(remote.revision || 0, localNext.revision || 0) + 1,
        updatedAt: new Date().toISOString(),
        writerDeviceId: this.options.deviceId,
        entries: this.mergeEntries(remote.entries || {}, localNext.entries || {})
      }
      const payload = JSON.stringify(merged, null, 2)

      if (this.supportsMove) {
        const tmpPath = `${gameId}/manifest.tmp.${randomUUID().slice(0, 8)}.json`
        await this.putText(tmpPath, payload, 'application/json; charset=utf-8')
        await this.move(tmpPath, `${gameId}/manifest.json`, true)
        if (prevRaw) {
          void this.putText(`${gameId}/manifest.prev.json`, prevRaw, 'application/json; charset=utf-8').catch(() => {})
        }
      } else {
        // T7：先确认备份清单 2xx，再写主清单，避免中途失败后两边都不可读
        if (prevRaw) {
          await this.putText(`${gameId}/manifest.prev.json`, prevRaw, 'application/json; charset=utf-8')
        }
        await this.putText(`${gameId}/manifest.json`, payload, 'application/json; charset=utf-8')
      }

      await this.writeManifestCache(gameId, merged)
      return merged
    })
  }

  private mergeEntries(
    remote: Record<string, CloudManifestEntry>,
    incoming: Record<string, CloudManifestEntry>
  ): Record<string, CloudManifestEntry> {
    const result: Record<string, CloudManifestEntry> = { ...remote }
    for (const [modKey, next] of Object.entries(incoming)) {
      const prev = result[modKey]
      if (!prev) {
        result[modKey] = next
        continue
      }
      const prevTs = Math.max(
        Date.parse(prev.metaUpdatedAt || '0'),
        Date.parse(prev.archivedAt || '0'),
        Date.parse(prev.deletedAt || '0')
      )
      const nextTs = Math.max(
        Date.parse(next.metaUpdatedAt || '0'),
        Date.parse(next.archivedAt || '0'),
        Date.parse(next.deletedAt || '0')
      )
      result[modKey] = nextTs >= prevTs ? next : prev
    }
    return result
  }

  private async writeManifestCache(gameId: string, manifest: CloudManifestV1): Promise<void> {
    const cachePath = getCloudManifestCachePath(gameId)
    await fs.promises.mkdir(path.dirname(cachePath), { recursive: true })
    const tmpPath = `${cachePath}.tmp`
    await fs.promises.writeFile(tmpPath, JSON.stringify(manifest, null, 2), 'utf8')
    await fs.promises.rename(tmpPath, cachePath)
  }

  // -------------------------------------------------------------------------
  // 孤儿 blobs 差集清理（§4.1.5 / T23）
  // -------------------------------------------------------------------------

  public async cleanupOrphanBlobs(options: CleanupOrphanBlobsOptions): Promise<CleanupOrphanBlobsResult> {
    return MANIFEST_MUTEX.runExclusive(manifestLockKey(this.options, options.gameId), async () => {
      // 读取失败（损坏/网络）必须中止，绝不能把空清单当成"全部未引用"
      const { manifest } = await this.readManifestWithFallback(options.gameId)
      const activeIds = new Set<string>()
      for (const entry of Object.values(manifest.entries || {})) {
        if (entry && entry.deleted !== true && entry.archiveId) activeIds.add(entry.archiveId)
      }
      const walIds = new Set<string>(options.walArchiveIds || [])
      const now = options.now ?? Date.now()
      const blobs = await this.propfind(`${options.gameId}/blobs`, '1')

      let orphanCount = 0
      let deletedCount = 0
      let skippedRecentCount = 0
      let freedBytes = 0
      const errors: string[] = []

      for (const blob of blobs) {
        if (blob.isCollection) continue
        const match = /^(.+)\.7z$/.exec(blob.name)
        if (!match) continue
        const archiveId = match[1]
        if (activeIds.has(archiveId) || walIds.has(archiveId)) continue

        const lastModified = blob.lastModified ?? 0
        // 没有可解析的修改时间时无法证明它已超过保护期，按“最近”处理，宁可少删
        if (!options.ignoreGraceWindow && (!lastModified || now - lastModified < 24 * 3600 * 1000)) {
          skippedRecentCount += 1
          continue
        }

        orphanCount += 1
        if (options.dryRun) {
          freedBytes += blob.contentLength || 0
          continue
        }
        try {
          const deleted = await this.delete(`${options.gameId}/blobs/${archiveId}.7z`)
          if (deleted) {
            deletedCount += 1
            freedBytes += blob.contentLength || 0
          }
        } catch (err: any) {
          errors.push(`删除 ${archiveId}.7z 失败：${err?.code || 'CLOUD_WEBDAV_HTTP_ERROR'}`)
        }
      }

      return {
        scannedCount: blobs.filter((blob) => !blob.isCollection).length,
        orphanCount,
        deletedCount,
        skippedRecentCount,
        freedBytes,
        errors
      }
    })
  }

  // -------------------------------------------------------------------------
  // 传输底座
  // -------------------------------------------------------------------------

  private async sendWithRedirects(url: string, spec: RequestSpec): Promise<WebDavResponse> {
    let currentUrl = url
    let headers = { ...spec.headers }
    let stripAuth = spec.stripAuth === true
    let hops = 0
    const limit = this.options.redirectLimit ?? DEFAULT_REDIRECT_LIMIT

    while (true) {
      const res = await this.sendOnce(currentUrl, { ...spec, headers, stripAuth })
      const location = res.headers.location
      if (!isRedirectStatus(res.statusCode) || !location) return res

      const method = spec.method.toUpperCase()
      if (method !== 'GET' && method !== 'HEAD' && method !== 'PUT') {
        // 原样交回调用方：MKCOL 301 表示"目录已存在"，MOVE/DELETE 等由各自 ensureSuccess 映射
        return res
      }

      let nextUrl: URL
      try {
        nextUrl = new URL(location, currentUrl)
      } catch {
        throw new CloudWebDavError('CLOUD_WEBDAV_HTTP_ERROR', '重定向 Location 无效')
      }
      const crossOrigin = nextUrl.origin !== new URL(currentUrl).origin
      if (crossOrigin && this.options.backendProfile === 'openlist_115') {
        throw new CloudWebDavError(
          'CLOUD_CROSS_ORIGIN_REDIRECT',
          'OpenList/115 链路禁止跨源重定向，请在 OpenList 开启代理/中转'
        )
      }
      if (hops >= limit) {
        throw new CloudWebDavError('CLOUD_WEBDAV_HTTP_ERROR', `重定向超过 ${limit} 跳`)
      }
      if (crossOrigin) {
        stripAuth = true
        headers = { ...headers }
        delete headers.Authorization
        delete headers.authorization
        delete headers.Cookie
        delete headers.cookie
      }
      currentUrl = nextUrl.toString()
      hops += 1
    }
  }

  private async sendOnce(url: string, spec: RequestSpec): Promise<WebDavResponse> {
    const authHeaders = spec.stripAuth ? {} : await this.getAuthHeaders()
    const headers = { ...authHeaders, ...spec.headers }
    const stallTimeoutMs = this.options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS
    const responseStallTimeoutMs = this.options.responseStallTimeoutMs ?? DEFAULT_RESPONSE_STALL_TIMEOUT_MS
    const finalizeTimeoutMs = computeFinalizeTimeoutMs(
      this.options.backendProfile,
      spec.fileSize ?? spec.body?.length ?? 0,
      this.options.standardFinalizeTimeoutMs ?? DEFAULT_STANDARD_FINALIZE_TIMEOUT_MS
    )

    const req = await this.createRequest(url, spec, headers)

    return new Promise<WebDavResponse>((resolve, reject) => {
      let settled = false
      let stallTimer: NodeJS.Timeout | null = null
      let responseStallTimer: NodeJS.Timeout | null = null
      let source: fs.ReadStream | null = null
      let throttle: ThrottleTransform | null = null
      let abortListener: (() => void) | null = null
      /** 下载分支专用的取消清理（销毁响应流、写流并删除临时文件） */
      let downloadAbort: (() => void) | null = null

      const clearTimers = () => {
        if (stallTimer) clearTimeout(stallTimer)
        if (responseStallTimer) clearTimeout(responseStallTimer)
        stallTimer = null
        responseStallTimer = null
      }

      const finish = (err: Error | null, res?: WebDavResponse) => {
        if (settled) return
        settled = true
        clearTimers()
        if (spec.signal && abortListener) spec.signal.removeEventListener('abort', abortListener)
        source?.destroy()
        throttle?.destroy()
        if (err) {
          req.destroy()
          // 主动取消由映射函数原样保留 AbortError，其余统一映射为带安全原因的传输错误
          reject(mapWebDavTransportError(err, spec.method))
        } else {
          resolve(res!)
        }
      }

      const armFinalize = () => {
        if (stallTimer) clearTimeout(stallTimer)
        stallTimer = null
        req.setTimeout(finalizeTimeoutMs, () => {
          finish(createTimeoutError('ERR_LZ_FINALIZE_TIMEOUT', 'finalize timeout'))
        })
      }

      const armStall = () => {
        if (stallTimer) clearTimeout(stallTimer)
        stallTimer = setTimeout(() => {
          finish(createTimeoutError('ERR_LZ_STALL_TIMEOUT', 'stall timeout'))
        }, stallTimeoutMs)
      }

      req.on('response', (res) => {
        req.setTimeout(0)
        clearTimers()

        if (spec.downloadPath) {
          const status = res.statusCode || 0
          if (status < 200 || status >= 300) {
            // 非 2xx（含重定向）不落盘；排空响应体后把状态交回统一错误映射
            res.on('end', () => {
              finish(null, { statusCode: status, headers: res.headers, body: Buffer.alloc(0) })
            })
            res.on('error', (err) => finish(err))
            res.resume()
            return
          }

          const targetPath = spec.downloadPath
          const tempPath = `${targetPath}.part-${randomUUID().slice(0, 8)}`
          const rawLength = res.headers['content-length']
          const parsedLength = Number(rawLength)
          const total = Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : 0
          let fileStream: fs.WriteStream | null = null
          let writtenBytes = 0
          let failed = false

          const failDownload = (err: Error) => {
            if (failed || settled) return
            failed = true
            if (responseStallTimer) {
              clearTimeout(responseStallTimer)
              responseStallTimer = null
            }
            res.destroy()
            // Windows 上 destroy 后文件描述符未必已释放，立刻 unlink 可能 EPERM 并留下孤儿
            // 临时文件；必须等写流 close（macOS 上几乎立即触发，本机测不出这个竞态）
            const streamClosed = new Promise<void>((resolve) => {
              if (!fileStream || fileStream.closed) {
                resolve()
                return
              }
              fileStream.once('close', () => resolve())
              fileStream.destroy()
            })
            // 必须等临时文件删完再 reject，否则调用方 catch 后仍能看到残留半包
            streamClosed
              .then(() => fs.promises.unlink(toWinLongPath(tempPath)))
              .catch(() => undefined)
              .then(() => finish(err))
          }

          // 阈值与缓冲分支同源：responseStallTimeoutMs 构造参数，默认 60s；
          // 逐 data 事件续期，服务器静默超过阈值即按既有 stall 语义失败
          const armDownloadStall = () => {
            if (responseStallTimer) clearTimeout(responseStallTimer)
            responseStallTimer = setTimeout(() => {
              failDownload(createTimeoutError('ERR_LZ_RESPONSE_STALL_TIMEOUT', 'response stall timeout'))
            }, responseStallTimeoutMs)
          }
          downloadAbort = () => failDownload(createAbortError('下载已取消'))
          armDownloadStall()

          fs.promises
            .mkdir(path.dirname(toWinLongPath(targetPath)), { recursive: true })
            .then(() => {
              if (failed || settled) return
              fileStream = fs.createWriteStream(toWinLongPath(tempPath))
              fileStream.on('error', (err) => failDownload(err))
              res.on('data', (chunk: Buffer) => {
                if (failed || settled) return
                writtenBytes += chunk.length
                armDownloadStall()
                if (!spec.onProgress) return
                try {
                  spec.onProgress(writtenBytes, total)
                } catch {
                  // 进度回调异常不得中断下载
                }
              })
              res.on('error', (err) => failDownload(err))
              res.on('aborted', () => failDownload(new Error('下载连接提前中断')))
              fileStream.on('finish', () => {
                if (failed || settled) return
                if (responseStallTimer) {
                  clearTimeout(responseStallTimer)
                  responseStallTimer = null
                }
                // 连接中途断开时 res.complete 为 false；长度与 Content-Length 不符同样不能算成功
                if (!res.complete || (total > 0 && writtenBytes !== total)) {
                  failDownload(new Error('下载未完整接收'))
                  return
                }
                const stream = fileStream as fs.WriteStream
                // rename 同样要等 fd 关闭：Windows 上重命名打开中的文件会 EPERM
                const streamClosed = stream.closed
                  ? Promise.resolve()
                  : new Promise<void>((resolve) => stream.once('close', () => resolve()))
                streamClosed
                  .then(() => fs.promises.rename(toWinLongPath(tempPath), toWinLongPath(targetPath)))
                  .then(() => {
                    finish(null, { statusCode: status, headers: res.headers, body: Buffer.alloc(0) })
                  })
                  .catch((err: Error) => failDownload(err))
              })
              res.pipe(fileStream)
            })
            .catch((err: Error) => failDownload(err))
          return
        }

        const chunks: Buffer[] = []
        let receivedBytes = 0
        const maxResponseBytes = this.options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
        const armResponseStall = () => {
          if (responseStallTimer) clearTimeout(responseStallTimer)
          responseStallTimer = setTimeout(() => finish(createTimeoutError('ERR_LZ_RESPONSE_STALL_TIMEOUT', 'response stall timeout')), responseStallTimeoutMs)
        }
        armResponseStall()
        res.on('data', (chunk: Buffer) => {
          if (settled) return
          receivedBytes += chunk.length
          if (receivedBytes > maxResponseBytes) {
            finish(new CloudWebDavError('CLOUD_WEBDAV_HTTP_ERROR', `响应体超过 ${maxResponseBytes} 字节上限`))
            return
          }
          chunks.push(Buffer.from(chunk))
          armResponseStall()
        })
        res.on('end', () => {
          finish(null, {
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks)
          })
        })
        res.on('error', (err) => finish(err))
      })

      req.on('error', (err) => finish(err))

      if (spec.signal) {
        if (spec.signal.aborted) {
          finish(createAbortError())
          return
        }
        abortListener = () => {
          if (downloadAbort) downloadAbort()
          else finish(createAbortError())
        }
        spec.signal.addEventListener('abort', abortListener, { once: true })
      }

      if (spec.filePath) {
        armStall()
        let readBytes = 0
        const reportProgress = (chunk: Buffer | string) => {
          if (!spec.onProgress) return
          readBytes += Buffer.byteLength(chunk as any)
          try {
            spec.onProgress(readBytes, spec.fileSize ?? 0)
          } catch {
            // 进度回调异常不得中断上传
          }
        }
        source = fs.createReadStream(toWinLongPath(spec.filePath))
        source.on('error', (err) => finish(err))
        if (spec.byteRate && spec.byteRate > 0) {
          throttle = new ThrottleTransform(spec.byteRate)
          throttle.on('error', (err) => finish(err))
          source.pipe(throttle).pipe(req)
          // 限速时源文件可能早已读空，真正的发送进展只有令牌桶放行到 socket 的块
          throttle.on('data', armStall)
        } else {
          source.on('data', (chunk: Buffer) => {
            reportProgress(chunk)
            armStall()
          })
          source.pipe(req)
        }
        if (spec.byteRate && spec.byteRate > 0) source.on('data', reportProgress)
        req.on('drain', armStall)
        req.on('finish', armFinalize)
      } else {
        req.end(spec.body || undefined)
        req.on('finish', armFinalize)
      }
    })
  }

  private async getAuthHeaders(): Promise<Record<string, string>> {
    if (!this.options.username) return {}
    let password: string | null
    try {
      password = await this.options.getPassword()
    } catch {
      throw new CloudWebDavError('CLOUD_WEBDAV_AUTH_FAILED', '读取 WebDAV 密码失败')
    }
    if (password === null || password === undefined) return {}
    return {
      Authorization: `Basic ${Buffer.from(`${this.options.username}:${password}`, 'utf8').toString('base64')}`
    }
  }

  private async createRequest(
    url: string,
    spec: RequestSpec,
    headers: Record<string, string>
  ): Promise<http.ClientRequest> {
    const target = new URL(url)
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      throw new CloudWebDavError('CLOUD_WEBDAV_HTTP_ERROR', '仅支持 http/https WebDAV')
    }
    const directive = await this.resolveProxyDirective(url)
    const isHttps = target.protocol === 'https:'
    const targetPort = target.port ? Number(target.port) : (isHttps ? 443 : 80)

    if (directive.type === 'DIRECT') {
      const requestOptions: https.RequestOptions = {
        protocol: target.protocol,
        hostname: target.hostname,
        port: targetPort,
        method: spec.method,
        path: `${target.pathname}${target.search}`,
        headers,
        agent: isHttps ? this.transport.httpsAgent : this.transport.httpAgent
      }
      return (isHttps ? https : http).request(requestOptions)
    }

    if (directive.type === 'PROXY') {
      if (!isHttps) {
        return http.request({
          hostname: directive.host,
          port: directive.port,
          method: spec.method,
          path: url,
          headers: { ...headers, Host: target.host },
          agent: this.transport.httpAgent
        })
      }
      const tunnel = await this.openConnectTunnel(directive, target, targetPort)
      return https.request({
        hostname: target.hostname,
        port: targetPort,
        method: spec.method,
        path: `${target.pathname}${target.search}`,
        headers,
        servername: target.hostname,
        createConnection: () => tunnel,
        agent: false
      })
    }

    // HTTPS 代理对 http 目标同样按普通 HTTP 代理转发
    if (!isHttps) {
      return http.request({
        hostname: directive.host,
        port: directive.port,
        method: spec.method,
        path: url,
        headers: { ...headers, Host: target.host },
        agent: this.transport.httpAgent
      })
    }
    const tunnel = await this.openConnectTunnel(directive, target, targetPort)
    return https.request({
      hostname: target.hostname,
      port: targetPort,
      method: spec.method,
      path: `${target.pathname}${target.search}`,
      headers,
      servername: target.hostname,
      createConnection: () => tunnel,
      agent: false
    })
  }

  private async resolveProxyDirective(targetUrl: string): Promise<ProxyDirective> {
    const target = new URL(targetUrl)
    if (isLoopbackHost(target.hostname)) return { type: 'DIRECT' }
    const resolve = this.transport.resolveProxy
    if (!resolve) return { type: 'DIRECT' }
    let raw: string
    try {
      raw = await resolve(targetUrl)
    } catch {
      throw new CloudWebDavError('CLOUD_PROXY_UNSUPPORTED', '系统代理解析失败，请改用直连或 OpenList')
    }
    const first = String(raw || 'DIRECT').split(';')[0].trim()
    if (!first || /^DIRECT$/i.test(first)) return { type: 'DIRECT' }
    if (/^SOCKS/i.test(first)) {
      throw new CloudWebDavError('CLOUD_PROXY_UNSUPPORTED', '当前不支持 SOCKS 代理，请切换 HTTP 系统代理或直连')
    }
    const match = /^(PROXY|HTTPS)\s+(\S+)$/i.exec(first)
    if (!match) {
      throw new CloudWebDavError('CLOUD_PROXY_UNSUPPORTED', '无法识别的系统代理指令')
    }
    const hostPort = match[2]
    const splitAt = hostPort.lastIndexOf(':')
    if (splitAt <= 0) {
      throw new CloudWebDavError('CLOUD_PROXY_UNSUPPORTED', '系统代理地址缺少端口')
    }
    return {
      type: match[1].toUpperCase() === 'HTTPS' ? 'HTTPS' : 'PROXY',
      host: hostPort.slice(0, splitAt),
      port: Number(hostPort.slice(splitAt + 1))
    }
  }

  private openConnectTunnel(
    directive: ProxyDirective,
    target: URL,
    targetPort: number
  ): Promise<tls.TLSSocket> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: directive.host,
        port: directive.port,
        method: 'CONNECT',
        path: `${target.hostname}:${targetPort}`,
        headers: { Host: `${target.hostname}:${targetPort}`, 'Content-Length': '0' }
      })
      req.on('connect', (res, socket) => {
        if (res.statusCode !== 200) {
          socket.destroy()
          reject(new CloudWebDavError('CLOUD_WEBDAV_HTTP_ERROR', `代理 CONNECT 失败（HTTP ${res.statusCode}）`))
          return
        }
        const tlsSocket = tls.connect({ socket, servername: target.hostname }, () => resolve(tlsSocket))
        tlsSocket.on('error', reject)
      })
      req.on('error', () => reject(new CloudWebDavError('CLOUD_PROXY_UNSUPPORTED', '代理连接失败')))
      req.end()
    })
  }

  private ensureSuccess(res: WebDavResponse, action: string): void {
    if (res.statusCode >= 200 && res.statusCode < 300) return
    if (res.statusCode === 401 || res.statusCode === 403) {
      throw new CloudWebDavError('CLOUD_WEBDAV_AUTH_FAILED', 'WebDAV 鉴权失败，请检查用户名与密码')
    }
    throw new CloudWebDavError('CLOUD_WEBDAV_HTTP_ERROR', `${action} 失败（HTTP ${res.statusCode}）`)
  }

  private parsePropfind(xml: string): WebDavPropfindEntry[] {
    const blocks = xml.match(/<(?:[\w-]+:)?response\b[\s\S]*?<\/(?:[\w-]+:)?response>/gi) || []
    const entries: WebDavPropfindEntry[] = []
    for (const block of blocks) {
      const hrefMatch = block.match(/<(?:[\w-]+:)?href[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?href>/i)
      if (!hrefMatch) continue
      try {
        const href = decodeXmlText(hrefMatch[1].trim())
        const normalized = normalizeHrefPath(href)
        const lengthMatch = block.match(/<(?:[\w-]+:)?getcontentlength[^>]*>\s*(\d+)/i)
        const modifiedMatch = block.match(/<(?:[\w-]+:)?getlastmodified[^>]*>([^<]+)</i)
        const isCollection = /<(?:[\w-]+:)?collection\s*\/?>/i.test(block)
        const name = normalized.split('/').pop() || ''
        entries.push({
          href,
          path: normalized,
          name,
          isCollection,
          contentLength: lengthMatch ? Number(lengthMatch[1]) : undefined,
          lastModified: modifiedMatch ? Date.parse(modifiedMatch[1]) || undefined : undefined
        })
      } catch (err) {
        // 单个畸形 href（孤立 %、非法 XML 码点）跳过：列举失败会让孤儿清理看不见文件，
        // 而孤儿清理的失败方向必须是"少删"，不是"整次不可用"
        console.warn('[cloud-webdav] 跳过畸形 PROPFIND 条目', (err as Error)?.message || String(err))
      }
    }
    return entries
  }
}

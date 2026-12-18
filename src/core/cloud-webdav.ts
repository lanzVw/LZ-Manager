import http from 'http'
import https from 'https'
import tls from 'tls'
import fs from 'fs'
import path from 'path'
import { createHash, randomUUID } from 'crypto'
import { Transform } from 'stream'
import type { TransformCallback } from 'stream'
import type { Socket } from 'net'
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
  /** 仅测试注入自签 CA；生产走系统信任库，默认不传 */
  tlsCa?: tls.ConnectionOptions['ca']
}

export interface CloudWebDavRetryOptions {
  /** 一次逻辑请求（含整条重定向链）遇到 429/503 时最多再重试几次，默认 4（无重定向时共 5 次请求） */
  maxRetries?: number
  /** 响应没有可用 Retry-After 时的指数退避基数，默认 1000ms（1s→2s→4s→8s） */
  baseDelayMs?: number
  /** 单次等待上限，默认 60s；服务端要求的等待超过它直接失败，不空等 */
  maxDelayMs?: number
  /** 单次请求（含其重定向链每一跳）累计退避预算上限，默认 120s */
  maxTotalDelayMs?: number
  /** 只缩放实际 sleep 时长（测试加速用），策略上限仍按未缩放的毫秒数判断；默认 1 */
  delayScale?: number
  /** 时钟注入，仅用于把 HTTP-date 形式的 Retry-After 换算成等待时长；默认 Date.now */
  now?: () => number
  /** 无 Retry-After 时叠加的 0..jitterMs 随机抖动上限，默认 250ms；测试可设 0 */
  jitterMs?: number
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
  /** 建连阶段（代理解析、CONNECT 隧道、TLS 握手）总超时，默认 30s，不影响后续发送/响应计时 */
  connectTimeoutMs?: number
  standardFinalizeTimeoutMs?: number
  responseStallTimeoutMs?: number
  /** 响应体缓冲上限，默认 16MiB；仅为测试可注入更小值 */
  maxResponseBytes?: number
  redirectLimit?: number
  /** 上次探针结果，默认 false（安全降级为不支持 MOVE） */
  supportsMove?: boolean
  /** HTTP 429/503 的有界退避重试策略；不传用默认值，仅为测试注入更短/加速参数 */
  retry?: CloudWebDavRetryOptions
  /** 运行期实测 MOVE 不可用时通知调用方持久化能力，main 每次操作新建客户端，不能只改本实例 */
  onMoveUnsupported?: () => void
}

export interface WebDavResponse {
  statusCode: number
  headers: http.IncomingHttpHeaders
  body: Buffer
  /** 仅流式摘要分支填写；响应体不进入内存缓冲 */
  sha256?: string
  receivedBytes?: number
}

export interface RemoteFileDigest {
  sha256: string
  bytes: number
}

export interface HashFileOptions {
  signal?: AbortSignal
  /** 预期对象的最大字节数；分块响应也在首个越界块处立即终止，不承诺等待服务器发完 */
  maxBytes?: number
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
  /** 破坏性清理必填：用户确认的 dryRun planId；只允许删除该快照内的候选 */
  expectedPlanId?: string
  /** WAL 在途 archiveId 的初始快照；服务层另通过 getProtectedArchiveIds 提供实时保护集合 */
  walArchiveIds?: Iterable<string>
  /** 每次破坏性 DELETE 前重新读取；服务注入实时 WAL 与本机骨架引用，本模块不直接读写磁盘 */
  getProtectedArchiveIds?: () => Iterable<string> | Promise<Iterable<string>>
  now?: number
}

export interface CleanupOrphanBlobsResult {
  scannedCount: number
  orphanCount: number
  deletedCount: number
  skippedRecentCount: number
  freedBytes: number
  errors: string[]
  /** dryRun 得到的确认快照标识；破坏性清理必须原样带回 expectedPlanId */
  planId: string
}

export class CloudWebDavError extends Error {
  public readonly code: CloudErrorCode
  /** 仅用于结构化进度（如清理中途失效时已删除的数量），不得放入凭据或请求参数 */
  public readonly details?: Record<string, unknown>

  constructor(code: CloudErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'CloudWebDavError'
    this.code = code
    this.details = details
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
  /** GET 响应直接送入 SHA-256 与字节计数，既不落盘也不整包缓冲 */
  hashResponse?: boolean
  /** 哈希响应的字节上限；缺失长度或服务器谎报长度时按实际收到的字节计数判断 */
  hashMaxBytes?: number
}

export interface PutFileOptions {
  contentType?: string
  signal?: AbortSignal
  /** 429/503 重试时每次尝试都从 0 重新回调；需要单调进度的调用方自行取已上报最大值 */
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
  | 'ERR_LZ_CONNECT_TIMEOUT'

const TIMEOUT_CODE_REASONS: ReadonlyMap<string, string> = new Map([
  ['ERR_LZ_STALL_TIMEOUT', '发送停滞超时（stall timeout）'],
  ['ERR_LZ_FINALIZE_TIMEOUT', '收尾等待超时（finalize timeout）'],
  ['ERR_LZ_RESPONSE_STALL_TIMEOUT', '响应停滞超时（response stall timeout）'],
  ['ERR_LZ_CONNECT_TIMEOUT', '连接建立超时（connect timeout）']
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
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000
const DEFAULT_STANDARD_FINALIZE_TIMEOUT_MS = 120_000
const DEFAULT_RESPONSE_STALL_TIMEOUT_MS = 60_000
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024
const DEFAULT_REDIRECT_LIMIT = 3
// 只重试 429/503：504 不重试（OpenList+115 慢收尾时重传整包代价过高），其余状态是确定性失败
const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([429, 503])
const DEFAULT_RETRY_MAX_RETRIES = 4
const DEFAULT_RETRY_BASE_DELAY_MS = 1_000
const DEFAULT_RETRY_MAX_DELAY_MS = 60_000
const DEFAULT_RETRY_MAX_TOTAL_DELAY_MS = 120_000
const DEFAULT_RETRY_JITTER_MS = 250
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

interface RetryPolicy {
  maxRetries: number
  baseDelayMs: number
  maxDelayMs: number
  maxTotalDelayMs: number
  delayScale: number
  jitterMs: number
  now: () => number
}

/** 一次逻辑请求（含整条重定向链）共享的重试额度：重定向不能把已用掉的重试次数或等待预算重置 */
interface RetryState {
  retries: number
  waitedMs: number
}

function nonNegativeOption(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

function resolveRetryPolicy(raw?: CloudWebDavRetryOptions): RetryPolicy {
  return {
    maxRetries: Math.floor(nonNegativeOption(raw?.maxRetries, DEFAULT_RETRY_MAX_RETRIES)),
    baseDelayMs: nonNegativeOption(raw?.baseDelayMs, DEFAULT_RETRY_BASE_DELAY_MS),
    maxDelayMs: nonNegativeOption(raw?.maxDelayMs, DEFAULT_RETRY_MAX_DELAY_MS),
    maxTotalDelayMs: nonNegativeOption(raw?.maxTotalDelayMs, DEFAULT_RETRY_MAX_TOTAL_DELAY_MS),
    delayScale: nonNegativeOption(raw?.delayScale, 1),
    jitterMs: nonNegativeOption(raw?.jitterMs, DEFAULT_RETRY_JITTER_MS),
    now: typeof raw?.now === 'function' ? raw.now : Date.now
  }
}

const HTTP_MONTHS: Readonly<Record<string, number>> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11
}
const HTTP_WEEKDAYS: Readonly<Record<string, number>> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6
}
const HTTP_WEEKDAYS_LONG: Readonly<Record<string, number>> = {
  Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6
}
const IMF_FIXDATE_RE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/
const RFC850_DATE_RE = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/
const ASCTIME_DATE_RE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/

function utcDateMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  weekday: number
): number | null {
  // Date.UTC 会把 0..99 映射成 1900..1999，年份必须先显式卡在四位数范围
  if (!Number.isInteger(year) || year < 100 || year > 9999) return null
  if (!Number.isInteger(month) || month < 0 || month > 11) return null
  if (!Number.isInteger(day) || day < 1 || day > 31) return null
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null
  // RFC 9110 time-of-day 不接受闰秒（second == 60 不是合法 HTTP-date）
  if (!Number.isInteger(second) || second < 0 || second > 59) return null
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return null
  const ms = Date.UTC(year, month, day, hour, minute, second)
  if (!Number.isFinite(ms)) return null
  const check = new Date(ms)
  // Date.UTC 会把 2 月 31 日之类自动进位；必须回读确认年月日时分秒未被规范化改写
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) return null
  // weekday 是 HTTP-date 语法的一部分：与按 UTC 组装出的真实星期不一致即非法
  if (check.getUTCDay() !== weekday) return null
  return ms
}

/**
 * 只接受 RFC 9110 的三种 HTTP-date 语法并自行按 UTC 组装。
 * 为什么不用 Date.parse：V8 对它极其宽容，`2026-01-01`、`1 Jan 2027`、`1, 2` 都会被当成时间戳，
 * 非法 Retry-After 因此不会回退指数退避，甚至被误判成十几天后的等待。
 */
function parseHttpDateMs(value: string, nowMs: number): number | null {
  let m = IMF_FIXDATE_RE.exec(value)
  if (m) {
    return utcDateMs(
      Number(m[4]),
      HTTP_MONTHS[m[3]],
      Number(m[2]),
      Number(m[5]),
      Number(m[6]),
      Number(m[7]),
      HTTP_WEEKDAYS[m[1]]
    )
  }
  m = RFC850_DATE_RE.exec(value)
  if (m) {
    const currentYear = new Date(nowMs).getUTCFullYear()
    let year = Math.floor(currentYear / 100) * 100 + Number(m[4])
    // RFC 9110：两位年份若超过当前年份 50 年以上，按最近一个过去世纪解释
    if (year - currentYear > 50) year -= 100
    return utcDateMs(
      year,
      HTTP_MONTHS[m[3]],
      Number(m[2]),
      Number(m[5]),
      Number(m[6]),
      Number(m[7]),
      HTTP_WEEKDAYS_LONG[m[1]]
    )
  }
  m = ASCTIME_DATE_RE.exec(value)
  if (m) {
    return utcDateMs(
      Number(m[7]),
      HTTP_MONTHS[m[2]],
      Number(m[3].trim()),
      Number(m[4]),
      Number(m[5]),
      Number(m[6]),
      HTTP_WEEKDAYS[m[1]]
    )
  }
  return null
}

/**
 * 解析 Retry-After：非负整数秒数 → 毫秒；HTTP-date → 相对 nowMs 的剩余毫秒（已过期按 0）。
 * 缺失、负数、小数、非 HTTP-date 的日期写法返回 null，由调用方回退到指数退避。
 * 超出 double 范围的纯数字按 Infinity 返回：服务端明确要求了极长等待，不能退回退避继续打。
 */
export function parseRetryAfterMs(
  headerValue: string | string[] | undefined | null,
  nowMs: number = Date.now()
): number | null {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (!value) return null
  if (/^\d+$/.test(value)) {
    const seconds = Number(value)
    return Number.isFinite(seconds) ? seconds * 1000 : Infinity
  }
  // 负值、小数、带正负号的纯数字都不是合法 delay-seconds，也不交给日期解析猜成年份
  if (/^[+-]?\d+(\.\d+)?$/.test(value)) return null
  const base = Number.isFinite(nowMs) ? nowMs : Date.now()
  const parsed = parseHttpDateMs(value, base)
  if (parsed === null) return null
  return Math.max(0, parsed - base)
}

const MAX_TIMER_DELAY_MS = 2_147_483_647

/**
 * 可被 AbortSignal 立即打断的等待：退避期间取消不能等到定时器自然到期。
 * 超过 32 位有符号上限的时长必须分段 await，否则 Node 只发 TimeoutOverflowWarning 并按 1ms 触发。
 */
export function sleepWithSignal(ms: number, signal?: AbortSignal, abortMessage?: string): Promise<void> {
  // 已取消的 signal 优先级最高，即使时长非法也必须抛 AbortError
  if (signal?.aborted) return Promise.reject(createAbortError(abortMessage))
  // NaN 会被 `ms > 0` 判为 false 静默当 0；±Infinity 会让分段减去 chunk 永不收敛或溢出，必须显式拒绝
  if (!Number.isFinite(ms)) return Promise.reject(new RangeError('sleepWithSignal 时长必须为有限数字'))
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    let timer: NodeJS.Timeout | null = null
    let remaining = ms
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
      if (timer) clearTimeout(timer)
      timer = null
    }
    const onAbort = () => {
      cleanup()
      reject(createAbortError(abortMessage))
    }
    const schedule = () => {
      const chunk = Math.min(remaining, MAX_TIMER_DELAY_MS)
      timer = setTimeout(() => {
        remaining -= chunk
        if (remaining > 0) {
          schedule()
          return
        }
        cleanup()
        resolve()
      }, chunk)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    schedule()
  })
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}

const IGNORE_STREAM_ERROR = (): void => undefined
const CONNECT_GUARD_MARK = Symbol('lz-connect-guard')

function markConnectGuardError(err: Error): Error {
  Object.defineProperty(err, CONNECT_GUARD_MARK, { value: true })
  return err
}

function isConnectGuardError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  return (err as unknown as Record<symbol, unknown>)[CONNECT_GUARD_MARK] === true
}

/**
 * 建连阶段（代理解析、CONNECT、TLS 握手）共享一个总截止时间与请求取消信号。
 * 这些等待发生在 ClientRequest 与 stall/finalize 计时器存在之前，必须由独立守卫统一清理。
 */
class ConnectGuard {
  private readonly signal?: AbortSignal
  private timer: NodeJS.Timeout | null = null
  private remainingMs = 0
  private onAbort: (() => void) | null = null
  private readonly cancelHandlers = new Set<(err: Error) => void>()
  private canceledError: Error | null = null
  private disposed = false

  constructor(signal: AbortSignal | undefined, timeoutMs: number, abortMessage: string) {
    this.signal = signal
    if (signal?.aborted) {
      this.canceledError = markConnectGuardError(createAbortError(abortMessage))
      return
    }
    this.armTimeout(timeoutMs)
    if (signal) {
      this.onAbort = () => {
        this.cancel(markConnectGuardError(createAbortError(abortMessage)))
      }
      signal.addEventListener('abort', this.onAbort, { once: true })
    }
  }

  public check(): void {
    if (this.canceledError) throw this.canceledError
  }

  public onCancel(handler: (err: Error) => void): () => void {
    if (this.canceledError) {
      handler(this.canceledError)
      return () => undefined
    }
    this.cancelHandlers.add(handler)
    return () => {
      this.cancelHandlers.delete(handler)
    }
  }

  public dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearResources()
    this.cancelHandlers.clear()
  }

  private armTimeout(ms: number): void {
    this.remainingMs = ms
    this.scheduleTimer()
  }

  private scheduleTimer(): void {
    const chunk = Math.min(this.remainingMs, MAX_TIMER_DELAY_MS)
    this.timer = setTimeout(() => {
      this.timer = null
      this.remainingMs -= chunk
      if (this.remainingMs > 0) {
        this.scheduleTimer()
        return
      }
      this.cancel(markConnectGuardError(createTimeoutError('ERR_LZ_CONNECT_TIMEOUT', 'connect timeout')))
    }, chunk)
  }

  private cancel(err: Error): void {
    if (this.canceledError || this.disposed) return
    this.canceledError = err
    this.clearResources()
    const handlers = [...this.cancelHandlers]
    this.cancelHandlers.clear()
    for (const handler of handlers) {
      try {
        handler(err)
      } catch {
        // 单个清理回调异常不能阻断其他 socket/req 的释放
      }
    }
  }

  private clearResources(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.signal && this.onAbort) {
      this.signal.removeEventListener('abort', this.onAbort)
      this.onAbort = null
    }
  }
}

function raceWithConnectGuard<T>(guard: ConnectGuard, work: Promise<T> | T): Promise<T> {
  const promise = Promise.resolve(work)
  return new Promise<T>((resolve, reject) => {
    let settled = false
    let unsubscribe: () => void = () => undefined
    const finishResolve = (value: T) => {
      if (settled) return
      settled = true
      unsubscribe()
      resolve(value)
    }
    const finishReject = (err: unknown) => {
      if (settled) return
      settled = true
      unsubscribe()
      reject(err)
    }
    unsubscribe = guard.onCancel(finishReject)
    promise.then(finishResolve, finishReject)
  })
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

// 容量按 50ms 窗口计算，而 Windows 计时粒度约 15.6ms：setInterval(50) 实测约 62.5ms
// 才触发。若每次 tick 先把令牌封顶到 50ms 容量，多出的 12.5ms 额度会被静默丢弃，
// 稳态吞吐就掉到约 80%；有等待发送的数据时允许本次按实际流逝时间补充并先消费、
// 再把剩余令牌封顶回容量，单次最大补额限制在 100ms 内以避免事件循环长时间停顿后
// 产生无界突发。
const THROTTLE_WINDOW_MS = 50
const THROTTLE_TICK_MS = 50
const THROTTLE_MAX_CATCHUP_MS = 100

/**
 * 令牌桶容量：至少保留 64KB 最小突发；高限速时容量必须覆盖一个 50ms 窗口的补充量，
 * 否则 tick 末封顶会把稳态吞吐压到 capacity/tick，设定 2048KB/s 也跑不满。
 */
export function computeThrottleCapacity(bytesPerSecond: number): number {
  return Math.max(64 * 1024, Math.ceil((bytesPerSecond * THROTTLE_WINDOW_MS) / 1000))
}

/** 按动态容量（下限 64KB，高限速时抬升到覆盖 50ms 窗口补充量）切片的令牌桶；uploadLimitKBps <= 0 时调用方不接此流 */
export class ThrottleTransform extends Transform {
  private readonly bytesPerSecond: number
  private readonly timer: NodeJS.Timeout
  private readonly now: () => number
  private tokens = 0
  private readonly capacity: number
  private lastRefillAt: number
  private pending: Buffer | null = null
  private pendingCallback: TransformCallback | null = null
  private blocked = false

  constructor(bytesPerSecond: number, now: () => number = () => performance.now()) {
    super()
    this.bytesPerSecond = bytesPerSecond
    this.capacity = computeThrottleCapacity(bytesPerSecond)
    this.tokens = this.capacity
    this.now = now
    this.lastRefillAt = this.now()
    this.timer = setInterval(() => {
      // 有待发数据且未被背压拦住时，令牌会在本次 tick 被立刻消费：按单调时钟实际
      // 流逝时间补充，允许临时超过容量后再把未消费余量封回容量。没有等待数据或
      // 被背压拦住时桶本来就该在容量处封顶，不能凭空多攒信用。
      const waiting = this.pending !== null && !this.blocked
      const maxCatchup = (this.bytesPerSecond * THROTTLE_MAX_CATCHUP_MS) / 1000
      this.refill(waiting ? this.capacity + maxCatchup : this.capacity)
      this.flush()
      if (this.tokens > this.capacity) this.tokens = this.capacity
    }, THROTTLE_TICK_MS)
    this.timer.unref?.()
  }

  private refill(maxTokens: number): void {
    const current = this.now()
    const elapsedMs = Math.min(THROTTLE_MAX_CATCHUP_MS, Math.max(0, current - this.lastRefillAt))
    this.lastRefillAt = current
    const credit = (this.bytesPerSecond * elapsedMs) / 1000
    this.tokens = Math.min(maxTokens, this.tokens + credit)
  }

  public _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    // 新数据到达前先按实际流逝时间补齐空闲期间应得的令牌（仍以容量为突发上限）
    this.refill(this.capacity)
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
  private async ensureParentCollections(relPath: string, signal?: AbortSignal): Promise<void> {
    const baseSegments = this.options.remoteBasePath.split('/').filter(Boolean)
    const relSegments = relPath.split('/').filter(Boolean)
    // 最后一段是文件本身，只创建父集合
    const segments = [...baseSegments, ...relSegments.slice(0, -1)]
    let prefix = ''
    for (const segment of segments) {
      prefix = prefix ? `${prefix}/${segment}` : segment
      if (this.ensuredCollections.has(prefix)) continue
      // MKCOL 发生在 PUT 建连之前，取消必须在这里就生效，不能继续解析代理或创建目录
      if (signal?.aborted) throw createAbortError('上传已取消')
      await this.mkcolFromRoot(prefix, signal)
      if (signal?.aborted) throw createAbortError('上传已取消')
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
    if (options.signal?.aborted) throw createAbortError('上传已取消')
    await this.ensureParentCollections(relPath, options.signal)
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

  /**
   * 流式读取远端对象计算 SHA-256 与字节数，用于上传后/恢复收尾前核对归档内容。
   * 与下载共用重定向、代理、重试、响应停滞与取消语义；不把大归档读入内存或重复落盘。
   */
  public async getFileSha256(relPath: string, options: HashFileOptions = {}): Promise<RemoteFileDigest> {
    if (options.maxBytes !== undefined && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0)) {
      throw new CloudWebDavError('CLOUD_SHA256_MISMATCH', '远端归档字节数上限无效')
    }
    const res = await this.sendWithRedirects(this.buildUrl(relPath), {
      method: 'GET',
      headers: {},
      hashResponse: true,
      hashMaxBytes: options.maxBytes,
      signal: options.signal
    })
    this.ensureSuccess(res, 'GET')
    if (typeof res.sha256 !== 'string' || typeof res.receivedBytes !== 'number') {
      throw new CloudWebDavError('CLOUD_WEBDAV_HTTP_ERROR', '远端摘要响应不完整')
    }
    return { sha256: res.sha256, bytes: res.receivedBytes }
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
  private async mkcolFromRoot(rootRelPath: string, signal?: AbortSignal): Promise<boolean> {
    return this.sendMkcol(this.buildRootUrl(rootRelPath), signal)
  }

  private async sendMkcol(url: string, signal?: AbortSignal): Promise<boolean> {
    const res = await this.sendWithRedirects(url, {
      method: 'MKCOL',
      headers: { 'Content-Length': '0' },
      signal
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
        const connectGuard = new ConnectGuard(
          undefined,
          nonNegativeOption(this.options.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS),
          '上传已取消'
        )
        try {
          await raceWithConnectGuard(connectGuard, this.transport.resolveProxy(this.options.webdavUrl))
        } finally {
          connectGuard.dispose()
        }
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

      // 上一版备份必须在替换主清单之前确认落盘：MOVE 后再 fire-and-forget 会让提交先宣告成功，
      // 随后的断网/崩溃留下旧 prev，下一笔提交还可能反超前一笔的备份写；备份失败时主清单应保持原样。
      if (prevRaw) {
        await this.putText(`${gameId}/manifest.prev.json`, prevRaw, 'application/json; charset=utf-8')
      }
      if (this.supportsMove) {
        const tmpPath = `${gameId}/manifest.tmp.${randomUUID().slice(0, 8)}.json`
        await this.putText(tmpPath, payload, 'application/json; charset=utf-8')
        await this.moveManifestWithFallback(tmpPath, `${gameId}/manifest.json`, payload)
      } else {
        // T7：无 MOVE 时直接覆盖主清单；prev 已在上方先确认 2xx，避免中途失败后两边都不可读
        await this.putText(`${gameId}/manifest.json`, payload, 'application/json; charset=utf-8')
      }

      await this.writeManifestCache(gameId, merged)
      return merged
    })
  }

  /**
   * MOVE 可能“服务端已执行、响应丢失”：503 后的自动重试会因源文件已消失得到 404，
   * 此时不能把已生效的提交报成失败让上层重复重建。以主清单原文为准：与本次 payload 完全一致才算成功。
   * 运行时才暴露的 405/501 降级为直写主清单（主清单替换不再原子，与探针阶段不支持 MOVE 的回退等价）。
   */
  private async moveManifestWithFallback(tmpPath: string, mainPath: string, payload: string): Promise<void> {
    try {
      await this.move(tmpPath, mainPath, true)
      return
    } catch (err: any) {
      const status = err instanceof CloudWebDavError ? err.details?.httpStatus : undefined
      if (status === 405 || status === 501) {
        const wasSupported = this.supportsMove
        this.supportsMove = false
        if (wasSupported) {
          try {
            this.options.onMoveUnsupported?.()
          } catch {
            // 能力缓存写失败只影响后续性能，不把已成功降级写入的本次提交误报为失败
          }
        }
        try {
          await this.putText(mainPath, payload, 'application/json; charset=utf-8')
        } finally {
          await this.delete(tmpPath).catch((cleanupErr: any) => {
            console.warn(`[cloud-webdav] MOVE 降级提交后清理临时清单失败（主清单不受影响）: ${cleanupErr?.code || 'HTTP'}`)
          })
        }
        return
      }
      let observed: string | null
      try {
        observed = await this.getTextOrNull(mainPath)
      } catch {
        // 无法读取主清单时保留原始 MOVE 错误；宁可让上层稍后重试，也不盲目再写一份
        throw err
      }
      if (observed === payload) return
      throw err
    }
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
    const staleMessage = '孤儿包清理清单已变化或确认已失效，已取消本次清理且未删除任何归档包，请重新扫描并核对后确认'
    // 破坏性清理必须先有用户看过的 dryRun 快照；缺失 token 时连只读探测都不必做
    if (!options.dryRun && (typeof options.expectedPlanId !== 'string' || options.expectedPlanId.length === 0)) {
      throw new CloudWebDavError('CLOUD_CLEANUP_PLAN_STALE', staleMessage)
    }
    const digestManifest = (rawText: string | null): string =>
      createHash('sha256').update(rawText ?? '').digest('hex')
    const readProtectedIds = async (): Promise<Set<string>> => {
      const ids = new Set<string>(options.walArchiveIds || [])
      if (typeof options.getProtectedArchiveIds === 'function') {
        // 读取失败必须上抛并停止删除，不能把未知的保护状态当成空集合
        for (const id of await options.getProtectedArchiveIds()) {
          if (typeof id === 'string' && id.length > 0) ids.add(id)
        }
      }
      return ids
    }
    const isReferenced = (manifest: CloudManifestV1, archiveId: string): boolean => {
      for (const entry of Object.values(manifest.entries || {})) {
        if (entry && entry.deleted !== true && entry.archiveId === archiveId) return true
      }
      return false
    }

    return MANIFEST_MUTEX.runExclusive(manifestLockKey(this.options, options.gameId), async () => {
      // 读取失败（损坏/网络）必须中止，绝不能把空清单当成"全部未引用"
      const { manifest, rawText } = await this.readManifestWithFallback(options.gameId)
      const manifestDigest = digestManifest(rawText)
      const protectedIds = await readProtectedIds()
      const now = options.now ?? Date.now()
      const blobs = await this.propfind(`${options.gameId}/blobs`, '1')

      let skippedRecentCount = 0
      const candidates: Array<{ archiveId: string; contentLength: number }> = []

      for (const blob of blobs) {
        if (blob.isCollection) continue
        const match = /^(.+)\.7z$/.exec(blob.name)
        if (!match) continue
        const archiveId = match[1]
        if (isReferenced(manifest, archiveId) || protectedIds.has(archiveId)) continue

        const lastModified = blob.lastModified ?? 0
        // 没有可解析的修改时间时无法证明它已超过保护期，按“最近”处理，宁可少删
        if (!options.ignoreGraceWindow && (!lastModified || now - lastModified < 24 * 3600 * 1000)) {
          skippedRecentCount += 1
          continue
        }
        candidates.push({ archiveId, contentLength: blob.contentLength || 0 })
      }
      candidates.sort((a, b) => (a.archiveId < b.archiveId ? -1 : a.archiveId > b.archiveId ? 1 : 0))

      // 计划标识绑定游戏、完整清单内容、候选 ID 与展示的字节数。清单变化会改变候选集合或摘要，
      // 旧确认即作废；后续只遍历这份内存快照，确认后新到的上传不会进入删除列表。
      const planId = createHash('sha256')
        .update('lz-orphan-cleanup-plan-v2\0')
        .update(options.gameId)
        .update('\0')
        .update(manifestDigest)
      for (const candidate of candidates) {
        planId.update('\0').update(candidate.archiveId).update('\0').update(String(candidate.contentLength))
      }
      const digest = planId.digest('hex')
      if (!options.dryRun && options.expectedPlanId !== digest) {
        throw new CloudWebDavError('CLOUD_CLEANUP_PLAN_STALE', staleMessage)
      }

      let deletedCount = 0
      let freedBytes = 0
      const errors: string[] = []
      const failStale = (): never => {
        // 一旦已有 DELETE 成功，不能再向用户声称“未删除任何归档包”；只透出计数，不携带远端内容
        if (deletedCount === 0) throw new CloudWebDavError('CLOUD_CLEANUP_PLAN_STALE', staleMessage)
        throw new CloudWebDavError(
          'CLOUD_CLEANUP_PLAN_STALE',
          `孤儿清理期间清单或保护状态发生变化，已停止后续删除：本次已删除 ${deletedCount} 个归档包（释放 ${freedBytes} 字节），请重新扫描并核对剩余项`,
          { deletedCount, freedBytes }
        )
      }
      for (const candidate of candidates) {
        if (options.dryRun) {
          freedBytes += candidate.contentLength
          continue
        }
        // 本机云任务由服务层独占守卫阻止入队，本机清单提交共用 MANIFEST_MUTEX；
        // 但 WebDAV 没有“读清单 + 删 blob”的原子事务，其它设备仍可能在两次请求之间提交。
        // 每次 DELETE 前重读清单并刷新保护集，把跨设备竞态限制在单次请求窗口内，而不是整轮清理。
        let current: { manifest: CloudManifestV1; rawText: string | null }
        let currentProtectedIds: Set<string>
        try {
          current = await this.readManifestWithFallback(options.gameId)
          currentProtectedIds = await readProtectedIds()
        } catch (err: any) {
          if (deletedCount === 0) throw err
          // 已经删掉一部分后，任何复核异常都必须保留进度：通用失败若被用户重试，
          // 新计划已不含被删的包，届时再说“未删除任何归档包”就是错误陈述
          const code: CloudErrorCode = err instanceof CloudWebDavError ? err.code : 'CLOUD_WEBDAV_HTTP_ERROR'
          const reason = err instanceof CloudWebDavError ? err.message : '无法读取远端清单或本机保护状态'
          throw new CloudWebDavError(
            code,
            `孤儿清理已删除 ${deletedCount} 个归档包（释放 ${freedBytes} 字节），但后续复核失败，已停止删除剩余项：${reason}`,
            { deletedCount, freedBytes }
          )
        }
        if (
          digestManifest(current.rawText) !== manifestDigest ||
          isReferenced(current.manifest, candidate.archiveId) ||
          currentProtectedIds.has(candidate.archiveId)
        ) {
          failStale()
        }
        try {
          const deleted = await this.delete(`${options.gameId}/blobs/${candidate.archiveId}.7z`)
          if (deleted) {
            deletedCount += 1
            freedBytes += candidate.contentLength
          }
        } catch (err: any) {
          errors.push(`删除 ${candidate.archiveId}.7z 失败：${err?.code || 'CLOUD_WEBDAV_HTTP_ERROR'}`)
        }
      }

      return {
        scannedCount: blobs.filter((blob) => !blob.isCollection).length,
        orphanCount: candidates.length,
        deletedCount,
        skippedRecentCount,
        freedBytes,
        errors,
        planId: digest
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
    const retryState: RetryState = { retries: 0, waitedMs: 0 }

    while (true) {
      const res = await this.sendWithRetry(currentUrl, { ...spec, headers, stripAuth }, retryState)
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

  /**
   * 429/503 的有界重试包在单跳发送外层：每次重试重新走 sendOnce（重新鉴权、重新开文件流、
   * 重新计时 stall/finalize），退避等待不计入任何超时。
   * 重试次数与累计等待预算由 retryState 在同一次逻辑请求的整条重定向链上共享：重定向跳数
   * 单独受 hops 限制、不消耗重试次数，但目标地址的 429/503 只能用剩余额度原地重试，
   * 不能借一次重定向把「最多 5 次请求 / 总等待 120s」重新补满；跨源 302 仍按原规则处理。
   */
  private async sendWithRetry(url: string, spec: RequestSpec, state: RetryState): Promise<WebDavResponse> {
    const policy = resolveRetryPolicy(this.options.retry)
    while (true) {
      const res = await this.sendOnce(url, spec)
      const status = res.statusCode
      if (!RETRYABLE_HTTP_STATUSES.has(status)) return res
      if (state.retries >= policy.maxRetries) {
        throw this.retryError(spec.method, status, `已重试 ${state.retries} 次仍未恢复`)
      }
      const retryAfterMs = parseRetryAfterMs(res.headers['retry-after'], policy.now())
      let delayMs: number
      if (retryAfterMs !== null) {
        // 服务端要求的等待超过单次上限或总预算时直接失败：不截短后继续打，也不空等
        if (retryAfterMs > policy.maxDelayMs) {
          throw this.retryError(spec.method, status, `服务端要求的等待超过单次上限 ${policy.maxDelayMs}ms，未继续重试`)
        }
        delayMs = retryAfterMs
      } else {
        // 指数退避按全局已重试次数递增：跨重定向后仍从 1s→2s→4s→8s 继续，而不是回到 1s
        const backoff = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** state.retries)
        const jitter = policy.jitterMs > 0 ? Math.floor(Math.random() * (policy.jitterMs + 1)) : 0
        delayMs = Math.min(policy.maxDelayMs, backoff + jitter)
      }
      if (state.waitedMs + delayMs > policy.maxTotalDelayMs) {
        throw this.retryError(spec.method, status, `重试等待将超过总预算 ${policy.maxTotalDelayMs}ms，未继续重试`)
      }
      // 预算按未缩放 delayMs 判断，但真正 sleep 的是缩放后的值：溢出成 Infinity/NaN 或负值时
      // 不能交给定时器（可能永久挂起），按同一条安全错误路径立即失败且不回显任何原始输入
      const scaledDelayMs = delayMs * policy.delayScale
      if (!Number.isFinite(scaledDelayMs) || scaledDelayMs < 0) {
        throw this.retryError(spec.method, status, '重试等待时长无效，未继续重试')
      }
      await sleepWithSignal(
        scaledDelayMs,
        spec.signal,
        spec.downloadPath || spec.hashResponse ? '下载已取消' : '上传已取消'
      )
      state.waitedMs += delayMs
      state.retries += 1
    }
  }

  /** 文案只由固定原因与数字组成：不拼接 Retry-After 原文、URL 或任何请求头 */
  private retryError(method: string, status: number, detail: string): CloudWebDavError {
    const reason = status === 429 ? '服务端限流' : '服务暂不可用'
    return new CloudWebDavError('CLOUD_WEBDAV_HTTP_ERROR', `${method} 失败（HTTP ${status}：${reason}，${detail}）`)
  }

  private async sendOnce(url: string, spec: RequestSpec): Promise<WebDavResponse> {
    const abortMessage = spec.downloadPath || spec.hashResponse ? '下载已取消' : '上传已取消'
    const abortError = () => createAbortError(abortMessage)
    // 预取消的请求不应再读取密码、解析代理或建立任何连接
    if (spec.signal?.aborted) throw abortError()
    const authHeaders = spec.stripAuth ? {} : await this.getAuthHeaders()
    if (spec.signal?.aborted) throw abortError()
    const headers = { ...authHeaders, ...spec.headers }
    const stallTimeoutMs = this.options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS
    const responseStallTimeoutMs = this.options.responseStallTimeoutMs ?? DEFAULT_RESPONSE_STALL_TIMEOUT_MS
    const finalizeTimeoutMs = computeFinalizeTimeoutMs(
      this.options.backendProfile,
      spec.fileSize ?? spec.body?.length ?? 0,
      this.options.standardFinalizeTimeoutMs ?? DEFAULT_STANDARD_FINALIZE_TIMEOUT_MS
    )
    const connectGuard = new ConnectGuard(
      spec.signal,
      nonNegativeOption(this.options.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS),
      abortMessage
    )
    let created: http.ClientRequest | null = null
    try {
      created = await this.createRequest(url, spec, headers, connectGuard)
      connectGuard.check()
    } catch (err) {
      if (created) {
        created.on('error', IGNORE_STREAM_ERROR)
        created.destroy()
      }
      throw mapWebDavTransportError(err instanceof Error ? err : new Error('connect failed'), spec.method)
    } finally {
      connectGuard.dispose()
    }
    const req = created

    return new Promise<WebDavResponse>((resolve, reject) => {
      let settled = false
      let stallTimer: NodeJS.Timeout | null = null
      let finalizeTimer: NodeJS.Timeout | null = null
      let responseStallTimer: NodeJS.Timeout | null = null
      let source: fs.ReadStream | null = null
      let throttle: ThrottleTransform | null = null
      let abortListener: (() => void) | null = null
      /** 下载分支专用的取消清理（销毁响应流、写流并删除临时文件） */
      let downloadAbort: (() => void) | null = null

      const clearTimers = () => {
        if (stallTimer) clearTimeout(stallTimer)
        if (finalizeTimer) clearTimeout(finalizeTimer)
        if (responseStallTimer) clearTimeout(responseStallTimer)
        stallTimer = null
        finalizeTimer = null
        responseStallTimer = null
      }

      const finish = (err: Error | null, res?: WebDavResponse) => {
        if (settled) return
        settled = true
        clearTimers()
        if (spec.signal && abortListener) spec.signal.removeEventListener('abort', abortListener)
        source?.destroy()
        throttle?.destroy()
        // 服务端提前回 429/503 时请求体尚未写完，必须销毁半截请求释放 socket 与流，否则重试会泄漏句柄
        if (err || !req.writableFinished) req.destroy()
        if (err) {
          // 主动取消由映射函数原样保留 AbortError，其余统一映射为带安全原因的传输错误
          reject(mapWebDavTransportError(err, spec.method))
        } else {
          resolve(res!)
        }
      }

      const armFinalize = () => {
        if (stallTimer) clearTimeout(stallTimer)
        stallTimer = null
        // 不能用 req.setTimeout：Node 24 的全局 agent 自带 5s socket timeout，上传背压时若已触发过
        // 那次一次性超时，收尾阶段再设 req.setTimeout 不会重新挂上 'timeout' 监听，静默服务端会让任务永久挂起。
        // 独立墙钟定时器只覆盖「请求体已写完 → 收到响应」区间；upload 末段的 drain 也不能把它续成 stall。
        if (finalizeTimer) clearTimeout(finalizeTimer)
        finalizeTimer = setTimeout(() => {
          finish(createTimeoutError('ERR_LZ_FINALIZE_TIMEOUT', 'finalize timeout'))
        }, finalizeTimeoutMs)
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
            // 非 2xx（含重定向/限流/错误页）只需要状态与响应头；错误页可能无限流或长期不结束，
            // 排空会把上层重定向/重试/错误映射永久卡住，与摘要分支同口径立即销毁连接。
            res.on('error', () => { /* 主动销毁的传输错误不再参与结算 */ })
            res.destroy()
            finish(null, { statusCode: status, headers: res.headers, body: Buffer.alloc(0) })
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

        if (spec.hashResponse) {
          const status = res.statusCode || 0
          if (status < 200 || status >= 300) {
            // 重定向/重试只需要状态和响应头。错误页可能无限流或长期不结束，排空会把恢复独占段永久卡住；
            // 立即销毁该响应的连接后交回统一重定向/重试/错误映射，绝不把错误页当对象内容计算摘要。
            res.on('error', () => { /* 主动销毁的传输错误不再参与结算 */ })
            res.destroy()
            finish(null, { statusCode: status, headers: res.headers, body: Buffer.alloc(0) })
            return
          }

          const hash = createHash('sha256')
          const rawLength = res.headers['content-length']
          const parsedLength = Number(rawLength)
          // 缺失长度时只能依赖 res.complete + 正常 end；声明了长度（含 0）就必须逐字节相符
          const declaredLength = rawLength !== undefined && Number.isFinite(parsedLength) && parsedLength >= 0
            ? parsedLength
            : null
          const maxBytes = spec.hashMaxBytes
          const oversizeError = () => new CloudWebDavError(
            'CLOUD_SHA256_MISMATCH',
            `远端归档超过预期字节数上限（${maxBytes} 字节）`
          )
          let receivedBytes = 0
          let failed = false
          const failHash = (err: Error) => {
            if (failed || settled) return
            failed = true
            if (responseStallTimer) {
              clearTimeout(responseStallTimer)
              responseStallTimer = null
            }
            res.destroy()
            finish(err)
          }
          if (maxBytes !== undefined && declaredLength !== null && declaredLength > maxBytes) {
            // 已声明的超长对象无需下载任何正文；分块或谎报长度由下面的实际计数兜底
            failHash(oversizeError())
            return
          }
          const armHashStall = () => {
            if (responseStallTimer) clearTimeout(responseStallTimer)
            responseStallTimer = setTimeout(() => {
              failHash(createTimeoutError('ERR_LZ_RESPONSE_STALL_TIMEOUT', 'response stall timeout'))
            }, responseStallTimeoutMs)
          }
          armHashStall()
          res.on('data', (chunk: Buffer) => {
            if (failed || settled) return
            receivedBytes += chunk.length
            if (maxBytes !== undefined && receivedBytes > maxBytes) {
              failHash(oversizeError())
              return
            }
            hash.update(chunk)
            armHashStall()
          })
          res.on('end', () => {
            if (failed || settled) return
            if (responseStallTimer) {
              clearTimeout(responseStallTimer)
              responseStallTimer = null
            }
            if (!res.complete || (declaredLength !== null && receivedBytes !== declaredLength)) {
              failHash(new Error('远端归档校验未完整接收'))
              return
            }
            finish(null, {
              statusCode: status,
              headers: res.headers,
              body: Buffer.alloc(0),
              sha256: hash.digest('hex'),
              receivedBytes
            })
          })
          res.on('aborted', () => failHash(new Error('远端归档校验连接提前中断')))
          res.on('error', (err) => failHash(err))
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
          finish(abortError())
          return
        }
        abortListener = () => {
          if (downloadAbort) downloadAbort()
          else finish(abortError())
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
    headers: Record<string, string>,
    guard: ConnectGuard
  ): Promise<http.ClientRequest> {
    guard.check()
    const target = new URL(url)
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      throw new CloudWebDavError('CLOUD_WEBDAV_HTTP_ERROR', '仅支持 http/https WebDAV')
    }
    const directive = await this.resolveProxyDirective(url, guard)
    guard.check()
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
      return this.createTunnelRequest(directive, target, targetPort, spec, headers, guard)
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
    return this.createTunnelRequest(directive, target, targetPort, spec, headers, guard)
  }

  private async createTunnelRequest(
    directive: ProxyDirective,
    target: URL,
    targetPort: number,
    spec: RequestSpec,
    headers: Record<string, string>,
    guard: ConnectGuard
  ): Promise<http.ClientRequest> {
    const tunnel = await this.openConnectTunnel(directive, target, targetPort, guard)
    try {
      guard.check()
      return this.requestOverTunnel(tunnel, target, targetPort, spec, headers)
    } catch (err) {
      // TLS 握手完成到交给请求对象之间若恰好取消或构造失败，必须销毁已建好的隧道
      tunnel.on('error', IGNORE_STREAM_ERROR)
      tunnel.destroy()
      throw err
    }
  }

  private requestOverTunnel(
    tunnel: tls.TLSSocket,
    target: URL,
    targetPort: number,
    spec: RequestSpec,
    headers: Record<string, string>
  ): http.ClientRequest {
    // TLS 已在 openConnectTunnel 完成；若再交给 https.request（或其 Agent），Node 会把已加密的
    // TLSSocket 二次 TLS 包裹，服务端只看到外层握手后即 ECONNRESET。用普通 http.Agent 只负责
    // 复用这条已建立的加密隧道，HTTP 明文直接写入 TLSSocket 由其加密。
    const tunnelAgent = new http.Agent({ keepAlive: false })
    tunnelAgent.createConnection = () => tunnel
    return http.request({
      hostname: target.hostname,
      port: targetPort,
      method: spec.method,
      path: `${target.pathname}${target.search}`,
      // 此处用 http.Agent，默认端口按 80 计；不显式覆写 Host 时 Node 会对 443 自动追加 :443，
      // 与直连 https / 普通 HTTP 代理分支的 host（默认端口省略）不一致。Host 必须取 URL host。
      headers: { ...headers, Host: target.host },
      agent: tunnelAgent
    })
  }

  private async resolveProxyDirective(targetUrl: string, guard: ConnectGuard): Promise<ProxyDirective> {
    const target = new URL(targetUrl)
    if (isLoopbackHost(target.hostname)) return { type: 'DIRECT' }
    const resolve = this.transport.resolveProxy
    if (!resolve) return { type: 'DIRECT' }
    guard.check()
    let raw: string
    try {
      raw = await raceWithConnectGuard(guard, resolve(targetUrl))
    } catch (err) {
      // 取消/建连超时必须原样上抛，不能被当成“系统代理解析失败”掩盖真正的取消或超时阶段
      if (isConnectGuardError(err)) throw err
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
    targetPort: number,
    guard: ConnectGuard
  ): Promise<tls.TLSSocket> {
    guard.check()
    return new Promise<tls.TLSSocket>((resolve, reject) => {
      let settled = false
      let req: http.ClientRequest | null = null
      let socket: Socket | null = null
      let tlsSocket: tls.TLSSocket | null = null
      let unsubscribeGuard: () => void = () => undefined

      const detach = () => {
        unsubscribeGuard()
        if (req) {
          req.removeListener('connect', onConnect)
          req.removeListener('error', onReqError)
        }
        if (tlsSocket) tlsSocket.removeListener('error', onTlsError)
      }

      const fail = (err: Error) => {
        if (settled) return
        settled = true
        detach()
        // destroy 会触发 error 事件；业务监听移除后保留空监听，避免未捕获异常
        if (req) {
          req.on('error', IGNORE_STREAM_ERROR)
          req.destroy()
        }
        if (tlsSocket) {
          tlsSocket.on('error', IGNORE_STREAM_ERROR)
          tlsSocket.destroy()
        }
        if (socket) {
          socket.on('error', IGNORE_STREAM_ERROR)
          socket.destroy()
        }
        reject(err)
      }

      const succeed = (secureSocket: tls.TLSSocket) => {
        if (settled) {
          secureSocket.on('error', IGNORE_STREAM_ERROR)
          secureSocket.destroy()
          return
        }
        settled = true
        detach()
        // 后续生命周期归 requestOverTunnel 的 ClientRequest 管理，这里只吸收建连阶段可能迟到的 error
        if (req) req.on('error', IGNORE_STREAM_ERROR)
        secureSocket.on('error', IGNORE_STREAM_ERROR)
        resolve(secureSocket)
      }

      const onReqError = () => {
        if (settled) return
        fail(new CloudWebDavError('CLOUD_PROXY_UNSUPPORTED', '代理连接失败'))
      }

      const onTlsError = (err: Error) => {
        if (settled) return
        fail(err)
      }

      const onConnect = (res: http.IncomingMessage, proxySocket: Socket) => {
        if (settled) {
          proxySocket.on('error', IGNORE_STREAM_ERROR)
          proxySocket.destroy()
          return
        }
        socket = proxySocket
        proxySocket.on('error', IGNORE_STREAM_ERROR)
        if (res.statusCode !== 200) {
          fail(new CloudWebDavError('CLOUD_WEBDAV_HTTP_ERROR', `代理 CONNECT 失败（HTTP ${res.statusCode}）`))
          return
        }
        let secureSocket: tls.TLSSocket
        try {
          secureSocket = tls.connect(
            { socket: proxySocket, servername: target.hostname, ...(this.transport.tlsCa !== undefined ? { ca: this.transport.tlsCa } : {}) },
            () => succeed(secureSocket)
          )
        } catch (err) {
          fail(err instanceof Error ? err : new Error('TLS connect failed'))
          return
        }
        tlsSocket = secureSocket
        tlsSocket.on('error', onTlsError)
      }

      try {
        req = http.request({
          hostname: directive.host,
          port: directive.port,
          method: 'CONNECT',
          path: `${target.hostname}:${targetPort}`,
          headers: { Host: `${target.hostname}:${targetPort}`, 'Content-Length': '0' }
        })
      } catch (err) {
        fail(err instanceof Error ? err : new Error('proxy connect failed'))
        return
      }
      unsubscribeGuard = guard.onCancel((err) => fail(err))
      req.on('connect', onConnect)
      req.on('error', onReqError)
      req.end()
    })
  }

  private ensureSuccess(res: WebDavResponse, action: string): void {
    if (res.statusCode >= 200 && res.statusCode < 300) return
    if (res.statusCode === 401 || res.statusCode === 403) {
      throw new CloudWebDavError('CLOUD_WEBDAV_AUTH_FAILED', 'WebDAV 鉴权失败，请检查用户名与密码')
    }
    // httpStatus 只供内部判断运行时能力降级，不包含地址或响应原文
    throw new CloudWebDavError('CLOUD_WEBDAV_HTTP_ERROR', `${action} 失败（HTTP ${res.statusCode}）`, { httpStatus: res.statusCode })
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

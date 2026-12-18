import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import http from 'http'
import https from 'https'
import net from 'net'
import os from 'os'
import path from 'path'
import tls from 'tls'
import type { AddressInfo } from 'net'
import { getEventListeners } from 'events'
import { CloudWebDavClient, CloudWebDavError } from '../src/core/cloud-webdav'
import type { CloudWebDavClientOptions } from '../src/core/cloud-webdav'

/**
 * §6.4 的本地回环等价验证：真实 TLS 握手 + 真实 HTTP CONNECT 隧道，全在 127.0.0.1。
 * 自签证书/私钥只用于测试夹具（tests/fixtures/cloud-webdav-test-only-*），不是任何真实服务凭据。
 * 不覆盖真实系统代理设置、真实 HTTPS WebDAV 服务或上游 115 行为。
 */
const FIXTURE_DIR = path.join(process.cwd(), 'tests', 'fixtures')
const TEST_CA = fs.readFileSync(path.join(FIXTURE_DIR, 'cloud-webdav-test-only-cert.pem'))
const TEST_KEY = fs.readFileSync(path.join(FIXTURE_DIR, 'cloud-webdav-test-only-key.pem'))
const TEST_USER = 'loopback-connect-user'
const TEST_PASSWORD = 'synthetic-loopback-connect-password'

interface TlsUpstreamRecord {
  method: string
  url: string
  authorization?: string
  host?: string
  headers: http.IncomingHttpHeaders
  body: Buffer
}

interface TlsUpstream {
  port: number
  records: TlsUpstreamRecord[]
  sni: string[]
  tlsConnections: number
  activeConnections(): number
  waitForNoConnections(timeoutMs?: number): Promise<number>
}

async function waitForSocketsToClose(sockets: Set<net.Socket>, timeoutMs = 2000): Promise<number> {
  const deadline = Date.now() + timeoutMs
  while (sockets.size > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return sockets.size
}

async function withinDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`waiting for ${label} exceeded ${ms}ms`)), ms)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function rejectionOf<T>(promise: Promise<T>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected operation to reject')
    },
    (err) => err
  )
}

async function waitForCondition(check: () => boolean, timeoutMs = 2000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  if (!check()) throw new Error(`waiting for ${label} timed out`)
}

interface HangingProxy {
  port: number
  connections: number
  connectRequests: number
  tlsBytes: number
  activeConnections(): number
  waitForNoConnections(timeoutMs?: number): Promise<number>
}

/** 只接受 TCP/记录首包的最小假代理：silent-connect 不回 CONNECT，silent-tls 回 200 后不回 TLS */
async function startHangingConnectProxy(mode: 'silent-connect' | 'silent-tls'): Promise<HangingProxy> {
  const sockets = new Set<net.Socket>()
  let connections = 0
  let connectRequests = 0
  let tlsBytes = 0
  const server = net.createServer((socket) => {
    connections += 1
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => undefined)
    let phase: 'headers' | 'tls' | 'done' = 'headers'
    let headerText = ''
    socket.on('data', (chunk: Buffer) => {
      if (phase === 'headers') {
        headerText += chunk.toString('latin1')
        const headerEnd = headerText.indexOf('\r\n\r\n')
        if (headerEnd === -1) return
        if (headerText.startsWith('CONNECT ')) connectRequests += 1
        if (mode === 'silent-tls') {
          phase = 'tls'
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          const extra = Buffer.from(headerText.slice(headerEnd + 4), 'latin1')
          if (extra.length > 0) tlsBytes += extra.length
        } else {
          phase = 'done'
        }
        return
      }
      if (phase === 'tls') tlsBytes += chunk.length
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return {
    port,
    get connections() {
      return connections
    },
    get connectRequests() {
      return connectRequests
    },
    get tlsBytes() {
      return tlsBytes
    },
    activeConnections: () => sockets.size,
    waitForNoConnections: (timeoutMs?: number) => waitForSocketsToClose(sockets, timeoutMs)
  }
}

function makeTempPayloadFile(prefix: string, payload = Buffer.from('abort-payload')) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const file = path.join(dir, 'payload.bin')
  fs.writeFileSync(file, payload)
  cleanups.push(async () => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return file
}

const cleanups: Array<() => Promise<void>> = []
const originalAppData = process.env.APPDATA

beforeEach(() => {
  // 客户端提交清单会写本地缓存；隔离到临时 AppData，避免污染真实用户目录
  process.env.APPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-cloud-connect-appdata-'))
})

afterEach(async () => {
  while (cleanups.length) {
    const close = cleanups.pop()!
    try {
      await close()
    } catch {
      /* ignore */
    }
  }
  const tempAppData = process.env.APPDATA
  if (tempAppData && tempAppData !== originalAppData && tempAppData.startsWith(os.tmpdir())) {
    try {
      fs.rmSync(tempAppData, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  if (originalAppData === undefined) delete process.env.APPDATA
  else process.env.APPDATA = originalAppData
})

async function startHttpsUpstream(): Promise<TlsUpstream> {
  const records: TlsUpstream['records'] = []
  const sni: string[] = []
  let tlsConnections = 0
  const sockets = new Set<net.Socket>()
  const server = https.createServer(
    {
      cert: TEST_CA,
      key: TEST_KEY,
      SNICallback: (servername, cb) => {
        cb(null, tls.createSecureContext({ cert: TEST_CA, key: TEST_KEY }))
      }
    },
    (req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        records.push({
          method: req.method || '',
          url: req.url || '',
          authorization: req.headers.authorization,
          host: req.headers.host,
          headers: { ...req.headers },
          body: Buffer.concat(chunks)
        })
        if (req.method === 'PUT') {
          res.statusCode = 201
          res.end()
        } else if (req.url === '/dav/LZManagerArchive/file.txt') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/plain')
          res.end('hello-over-connect')
        } else {
          res.statusCode = 404
          res.end('not-found')
        }
      })
    }
  )
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('secureConnection', (socket) => {
    tlsConnections += 1
    if (socket.servername) sni.push(socket.servername)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return {
    port,
    records,
    sni,
    get tlsConnections() {
      return tlsConnections
    },
    activeConnections: () => sockets.size,
    waitForNoConnections: (timeoutMs?: number) => waitForSocketsToClose(sockets, timeoutMs)
  }
}

interface ConnectRecord {
  method: string
  url: string
  host?: string
  authorization?: string
  proxyAuthorization?: string
  forwarded: boolean
}

async function startConnectProxy(upstreamPort: number, mode: 'tunnel' | 'reject407' = 'tunnel') {
  const connects: ConnectRecord[] = []
  const plainRequests: string[] = []
  const sockets = new Set<net.Socket>()
  const server = http.createServer((req, res) => {
    plainRequests.push(`${req.method} ${req.url}`)
    res.statusCode = 405
    res.end('CONNECT only')
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('connect', (req, clientSocket, head) => {
    const record: ConnectRecord = {
      method: req.method || '',
      url: req.url || '',
      host: req.headers.host,
      authorization: req.headers.authorization,
      proxyAuthorization: req.headers['proxy-authorization'],
      forwarded: false
    }
    connects.push(record)
    clientSocket.on('error', () => undefined)
    if (mode === 'reject407') {
      clientSocket.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="loopback-test"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
      )
      return
    }
    const upstream = net.connect(upstreamPort, '127.0.0.1', () => {
      record.forwarded = true
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    sockets.add(upstream)
    upstream.on('close', () => {
      sockets.delete(upstream)
      if (clientSocket.destroyed) return
      // 等响应数据刷完再关客户端侧，模拟代理在隧道上游关闭时回收整条连接
      if (clientSocket.writableFinished) clientSocket.destroy()
      else clientSocket.once('finish', () => clientSocket.destroy())
    })
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('close', () => {
      if (!upstream.destroyed) upstream.destroy()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return {
    port,
    connects,
    plainRequests,
    activeConnections: () => sockets.size,
    waitForNoConnections: (timeoutMs?: number) => waitForSocketsToClose(sockets, timeoutMs)
  }
}

function makeTlsClient(
  baseUrl: string,
  resolveProxy: (url: string) => Promise<string>,
  httpsAgent?: https.Agent,
  remoteBasePath = '/LZManagerArchive',
  extraOptions: Partial<CloudWebDavClientOptions> = {}
) {
  return new CloudWebDavClient({
    webdavUrl: baseUrl,
    backendProfile: 'standard_webdav',
    remoteBasePath,
    username: TEST_USER,
    deviceId: 'loopback-connect-test-device',
    getPassword: () => TEST_PASSWORD,
    transport: { resolveProxy, tlsCa: TEST_CA, ...(httpsAgent ? { httpsAgent } : {}) },
    ...extraOptions
  })
}

describe('HTTPS WebDAV 经 HTTP 代理 CONNECT（§6.4 本地回环等价）', () => {
  it('CONNECT 目标/SNI 正确，隧道内 HTTPS 请求与 Basic 鉴权完整，明文 CONNECT 不带目标凭据', async () => {
    const upstream = await startHttpsUpstream()
    const proxy = await startConnectProxy(upstream.port)
    const target = `https://webdav.test.invalid:${upstream.port}`
    const resolver = vi.fn(async () => `PROXY 127.0.0.1:${proxy.port}`)
    const client = makeTlsClient(`${target}/dav`, resolver)

    expect(await client.getTextOrNull('file.txt')).toBe('hello-over-connect')

    const expectedUrl = `${target}/dav/LZManagerArchive/file.txt`
    expect(resolver).toHaveBeenCalledTimes(1)
    expect(resolver).toHaveBeenCalledWith(expectedUrl)
    expect(proxy.plainRequests).toEqual([])
    expect(proxy.connects).toHaveLength(1)
    expect(proxy.connects[0]).toMatchObject({
      method: 'CONNECT',
      url: `webdav.test.invalid:${upstream.port}`,
      host: `webdav.test.invalid:${upstream.port}`,
      forwarded: true
    })
    expect(proxy.connects[0].authorization).toBeUndefined()
    expect(proxy.connects[0].proxyAuthorization).toBeUndefined()
    // 修复前 https.request 二次 TLS 包裹：上游只建立外层 TLS，收不到 HTTP 请求并 ECONNRESET
    expect(upstream.tlsConnections).toBe(1)
    expect(upstream.sni).toContain('webdav.test.invalid')
    expect(upstream.records).toHaveLength(1)
    expect(upstream.records[0].method).toBe('GET')
    expect(upstream.records[0].url).toBe('/dav/LZManagerArchive/file.txt')
    expect(upstream.records[0].host).toBe(`webdav.test.invalid:${upstream.port}`)
    expect(upstream.records[0].authorization).toBe(
      'Basic ' + Buffer.from(`${TEST_USER}:${TEST_PASSWORD}`, 'utf8').toString('base64')
    )
    // 回归护栏（非泄漏证伪）：服务端会因 Connection: close 主动关闭，这里只确认请求完成后两端都不残留活动 socket
    expect(await upstream.waitForNoConnections()).toBe(0)
    expect(await proxy.waitForNoConnections()).toBe(0)
  })

  it.each(['PROXY', 'HTTPS'])('%s 指令对 https 目标都走 CONNECT 且只经历一次 TLS 握手', async (kind) => {
    const upstream = await startHttpsUpstream()
    const proxy = await startConnectProxy(upstream.port)
    const target = `https://webdav.test.invalid:${upstream.port}`
    const resolver = vi.fn(async () => `${kind} 127.0.0.1:${proxy.port}`)
    const client = makeTlsClient(`${target}/dav`, resolver)

    expect(await client.getTextOrNull('file.txt')).toBe('hello-over-connect')
    expect(proxy.connects.length).toBeGreaterThanOrEqual(1)
    expect(proxy.connects.every((c) => c.method === 'CONNECT' && c.forwarded)).toBe(true)
    expect(proxy.connects[0].url).toBe(`webdav.test.invalid:${upstream.port}`)
    expect(proxy.connects[0].host).toBe(`webdav.test.invalid:${upstream.port}`)
    expect(upstream.tlsConnections).toBe(1)
    expect(upstream.records).toHaveLength(1)
    expect(upstream.records[0].host).toBe(`webdav.test.invalid:${upstream.port}`)
    expect(upstream.records[0].authorization).toBe(
      'Basic ' + Buffer.from(`${TEST_USER}:${TEST_PASSWORD}`, 'utf8').toString('base64')
    )
  })

  it.each(['PROXY', 'HTTPS'])('%s 代理：默认 443 经隧道时 CONNECT 目标保留 :443，上游 HTTP Host 省略默认端口', async (kind) => {
    const upstream = await startHttpsUpstream()
    const proxy = await startConnectProxy(upstream.port)
    const resolver = vi.fn(async () => `${kind} 127.0.0.1:${proxy.port}`)
    const client = makeTlsClient('https://webdav.test.invalid/dav', resolver)

    expect(await client.getTextOrNull('file.txt')).toBe('hello-over-connect')

    expect(proxy.connects).toHaveLength(1)
    expect(proxy.connects[0]).toMatchObject({
      method: 'CONNECT',
      url: 'webdav.test.invalid:443',
      host: 'webdav.test.invalid:443',
      forwarded: true
    })
    expect(upstream.records).toHaveLength(1)
    expect(upstream.records[0].method).toBe('GET')
    expect(upstream.records[0].url).toBe('/dav/LZManagerArchive/file.txt')
    expect(upstream.records[0].host).toBe('webdav.test.invalid')
    expect(upstream.records[0].authorization).toBe(
      'Basic ' + Buffer.from(`${TEST_USER}:${TEST_PASSWORD}`, 'utf8').toString('base64')
    )
    expect(await upstream.waitForNoConnections()).toBe(0)
    expect(await proxy.waitForNoConnections()).toBe(0)
  })

  it.each(['PROXY', 'HTTPS'])('%s 代理：经隧道 putFile 显式 Content-Length 且包体字节一致', async (kind) => {
    const payload = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251))
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-cloud-connect-put-'))
    const localFile = path.join(tempDir, 'payload.bin')
    fs.writeFileSync(localFile, payload)
    cleanups.push(async () => {
      fs.rmSync(tempDir, { recursive: true, force: true })
    })

    const upstream = await startHttpsUpstream()
    const proxy = await startConnectProxy(upstream.port)
    const target = `https://webdav.test.invalid:${upstream.port}`
    const resolver = vi.fn(async () => `${kind} 127.0.0.1:${proxy.port}`)
    // 空 remoteBasePath 避免 MKCOL，集中验证流式 PUT 分支
    const client = makeTlsClient(`${target}/dav`, resolver, undefined, '')

    await client.putFile('file.txt', localFile, { contentType: 'application/octet-stream' })

    expect(proxy.connects).toHaveLength(1)
    expect(proxy.connects[0].url).toBe(`webdav.test.invalid:${upstream.port}`)
    expect(upstream.records).toHaveLength(1)
    const record = upstream.records[0]
    expect(record.method).toBe('PUT')
    expect(record.url).toBe('/dav/file.txt')
    expect(record.host).toBe(`webdav.test.invalid:${upstream.port}`)
    expect(record.authorization).toBe(
      'Basic ' + Buffer.from(`${TEST_USER}:${TEST_PASSWORD}`, 'utf8').toString('base64')
    )
    expect(record.headers['content-length']).toBe(String(payload.length))
    expect(record.headers['transfer-encoding']).toBeUndefined()
    expect(record.headers['content-type']).toBe('application/octet-stream')
    expect(record.body.equals(payload)).toBe(true)
    expect(await upstream.waitForNoConnections()).toBe(0)
    expect(await proxy.waitForNoConnections()).toBe(0)
  })

  it('CONNECT 非 200（407）固定文案失败，不回显凭据、目标或代理地址，且不进入内层 TLS', async () => {
    const upstream = await startHttpsUpstream()
    const proxy = await startConnectProxy(upstream.port, 'reject407')
    const target = `https://webdav.test.invalid:${upstream.port}`
    const resolver = vi.fn(async () => `PROXY 127.0.0.1:${proxy.port}`)
    const client = makeTlsClient(`${target}/dav`, resolver)

    let caught: unknown
    try {
      await client.getTextOrNull('file.txt')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(CloudWebDavError)
    const err = caught as CloudWebDavError
    expect(err.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(err.message).toBe('代理 CONNECT 失败（HTTP 407）')
    for (const sensitive of [TEST_USER, TEST_PASSWORD, 'webdav.test.invalid', '127.0.0.1', 'loopback-test']) {
      expect(err.message).not.toContain(sensitive)
    }
    expect(proxy.connects).toHaveLength(1)
    expect(proxy.connects[0].authorization).toBeUndefined()
    expect(proxy.connects[0].proxyAuthorization).toBeUndefined()
    expect(upstream.tlsConnections).toBe(0)
    expect(upstream.records).toHaveLength(0)
  })

  it('回环 HTTPS（127.0.0.1）绕过代理解析直连，不建立 CONNECT', async () => {
    const upstream = await startHttpsUpstream()
    const proxy = await startConnectProxy(upstream.port)
    const resolver = vi.fn(async () => {
      throw new Error('loopback must not call resolver')
    })
    const agent = new https.Agent({ ca: TEST_CA })
    cleanups.push(async () => {
      agent.destroy()
    })
    const client = makeTlsClient(`https://127.0.0.1:${upstream.port}/dav`, resolver, agent)

    expect(await client.getTextOrNull('file.txt')).toBe('hello-over-connect')
    expect(resolver).not.toHaveBeenCalled()
    expect(proxy.connects).toHaveLength(0)
    expect(proxy.plainRequests).toHaveLength(0)
    expect(upstream.tlsConnections).toBe(1)
    expect(upstream.records).toHaveLength(1)
    expect(upstream.records[0].url).toBe('/dav/LZManagerArchive/file.txt')
    expect(upstream.records[0].host).toBe(`127.0.0.1:${upstream.port}`)
    expect(await upstream.waitForNoConnections()).toBe(0)
  })
})

describe('建连阶段取消与超时（代理解析 / CONNECT / TLS 握手）', () => {
  function hangingResolver() {
    let resolveValue!: (value: string) => void
    let rejectValue!: (err: Error) => void
    const promise = new Promise<string>((resolve, reject) => {
      resolveValue = resolve
      rejectValue = reject
    })
    return {
      resolver: vi.fn(() => promise),
      resolveValue,
      rejectValue
    }
  }

  it('代理解析挂起时请求 AbortSignal 立即取消并清理 abort 监听', async () => {
    const { resolver } = hangingResolver()
    const client = makeTlsClient('https://webdav.test.invalid:8443/dav', resolver, undefined, '')
    const controller = new AbortController()
    const pending = rejectionOf(client.getFileSha256('zzz/blob.7z', { signal: controller.signal }))
    await waitForCondition(() => resolver.mock.calls.length === 1, 2000, 'proxy resolver call')

    controller.abort()
    const caught = await withinDeadline(pending, 1200, 'resolver abort')
    expect(caught).toMatchObject({ name: 'AbortError', message: '下载已取消' })
    expect(caught).not.toBeInstanceOf(CloudWebDavError)
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })

  it('预取消的 AbortSignal 不触发代理解析也不建立代理连接', async () => {
    const proxy = await startHangingConnectProxy('silent-connect')
    const payload = makeTempPayloadFile('lz-cloud-connect-preabort-')
    const resolver = vi.fn(async () => `PROXY 127.0.0.1:${proxy.port}`)
    const client = makeTlsClient('https://webdav.test.invalid:8443/dav', resolver, undefined, '')
    const controller = new AbortController()
    controller.abort()

    const caught = await withinDeadline(
      rejectionOf(client.putFile('blob.bin', payload, { signal: controller.signal })),
      1200,
      'pre-aborted upload'
    )
    expect(caught).toMatchObject({ name: 'AbortError', message: '上传已取消' })
    expect(resolver).not.toHaveBeenCalled()
    expect(proxy.connections).toBe(0)
  })

  it('代理解析在 connectTimeoutMs 内超时并映射为安全的连接建立超时错误', async () => {
    const { resolver } = hangingResolver()
    const client = makeTlsClient('https://webdav.test.invalid:8443/dav', resolver, undefined, '', {
      connectTimeoutMs: 80
    })
    const controller = new AbortController()

    const caught = await withinDeadline(
      rejectionOf(client.getFileSha256('zzz/blob.7z', { signal: controller.signal })),
      1200,
      'resolver timeout'
    )
    expect(caught).toBeInstanceOf(CloudWebDavError)
    const err = caught as CloudWebDavError
    expect(err.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(err.message).toBe('GET 请求失败（网络错误或超时：连接建立超时（connect timeout））')
    for (const sensitive of [TEST_USER, TEST_PASSWORD, 'webdav.test.invalid', '127.0.0.1']) {
      expect(err.message).not.toContain(sensitive)
    }
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })

  it('代理接受 TCP 但不回 CONNECT 时 AbortSignal 立即取消且关闭代理连接', async () => {
    const proxy = await startHangingConnectProxy('silent-connect')
    const payload = makeTempPayloadFile('lz-cloud-connect-abort-')
    const resolver = vi.fn(async () => `PROXY 127.0.0.1:${proxy.port}`)
    const client = makeTlsClient('https://webdav.test.invalid:8443/dav', resolver, undefined, '')
    const controller = new AbortController()
    const pending = rejectionOf(client.putFile('blob.bin', payload, { signal: controller.signal }))
    await waitForCondition(() => proxy.connectRequests === 1, 2000, 'CONNECT request')

    controller.abort()
    const caught = await withinDeadline(pending, 1200, 'abort during CONNECT')
    expect(caught).toMatchObject({ name: 'AbortError', message: '上传已取消' })
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    expect(await proxy.waitForNoConnections()).toBe(0)
    expect(proxy.connections).toBe(1)
  })

  it('CONNECT 长时间无响应时 connectTimeoutMs 触发安全超时并关闭代理连接', async () => {
    const proxy = await startHangingConnectProxy('silent-connect')
    const resolver = vi.fn(async () => `PROXY 127.0.0.1:${proxy.port}`)
    const client = makeTlsClient('https://webdav.test.invalid:8443/dav', resolver, undefined, '', {
      connectTimeoutMs: 80
    })
    const controller = new AbortController()

    const caught = await withinDeadline(
      rejectionOf(client.getFileSha256('zzz/blob.7z', { signal: controller.signal })),
      1200,
      'CONNECT timeout'
    )
    expect(caught).toBeInstanceOf(CloudWebDavError)
    const err = caught as CloudWebDavError
    expect(err.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(err.message).toBe('GET 请求失败（网络错误或超时：连接建立超时（connect timeout））')
    for (const sensitive of [TEST_USER, TEST_PASSWORD, 'webdav.test.invalid', '127.0.0.1']) {
      expect(err.message).not.toContain(sensitive)
    }
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    await waitForCondition(() => proxy.connectRequests === 1, 2000, 'CONNECT request')
    expect(await proxy.waitForNoConnections()).toBe(0)
    expect(proxy.connections).toBe(1)
  })

  it('TLS 握手无响应时 AbortSignal 立即取消下载且不落盘、关闭代理连接', async () => {
    const proxy = await startHangingConnectProxy('silent-tls')
    const resolver = vi.fn(async () => `PROXY 127.0.0.1:${proxy.port}`)
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-cloud-tls-abort-'))
    const target = path.join(outDir, 'blob.7z')
    cleanups.push(async () => {
      fs.rmSync(outDir, { recursive: true, force: true })
    })
    const client = makeTlsClient('https://webdav.test.invalid:8443/dav', resolver, undefined, '')
    const controller = new AbortController()
    const pending = rejectionOf(client.downloadFile('zzz/blob.7z', target, undefined, controller.signal))
    await waitForCondition(() => proxy.tlsBytes > 0, 2000, 'TLS ClientHello')

    controller.abort()
    const caught = await withinDeadline(pending, 1200, 'abort during TLS handshake')
    expect(caught).toMatchObject({ name: 'AbortError', message: '下载已取消' })
    expect(fs.existsSync(target)).toBe(false)
    expect(fs.readdirSync(outDir)).toEqual([])
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    expect(await proxy.waitForNoConnections()).toBe(0)
    expect(proxy.connections).toBe(1)
  })

  it('TLS 握手无响应时 connectTimeoutMs 触发安全超时且不留下下载文件', async () => {
    const proxy = await startHangingConnectProxy('silent-tls')
    const resolver = vi.fn(async () => `PROXY 127.0.0.1:${proxy.port}`)
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-cloud-tls-timeout-'))
    const target = path.join(outDir, 'blob.7z')
    cleanups.push(async () => {
      fs.rmSync(outDir, { recursive: true, force: true })
    })
    const client = makeTlsClient('https://webdav.test.invalid:8443/dav', resolver, undefined, '', {
      connectTimeoutMs: 80
    })
    const controller = new AbortController()

    const caught = await withinDeadline(
      rejectionOf(client.downloadFile('zzz/blob.7z', target, undefined, controller.signal)),
      1200,
      'TLS timeout'
    )
    expect(caught).toBeInstanceOf(CloudWebDavError)
    const err = caught as CloudWebDavError
    expect(err.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(err.message).toBe('GET 请求失败（网络错误或超时：连接建立超时（connect timeout））')
    for (const sensitive of [TEST_USER, TEST_PASSWORD, 'webdav.test.invalid', '127.0.0.1']) {
      expect(err.message).not.toContain(sensitive)
    }
    expect(fs.existsSync(target)).toBe(false)
    expect(fs.readdirSync(outDir)).toEqual([])
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    expect(await proxy.waitForNoConnections()).toBe(0)
    expect(proxy.connections).toBe(1)
  })

  it('testConnection 的代理解析挂起受 connectTimeoutMs 约束，不永久卡住', async () => {
    const { resolver } = hangingResolver()
    const client = makeTlsClient('https://webdav.test.invalid:8443/dav', resolver, undefined, '/LZManagerArchive', {
      connectTimeoutMs: 80
    })

    const result = await withinDeadline(client.testConnection(), 1200, 'testConnection resolver')
    expect(result.ok).toBe(false)
    const failed = result.steps.find((step) => step.name === 'failed')
    expect(failed).toBeDefined()
    expect(failed?.detail).toMatch(/connect timeout|连接建立超时/i)
    for (const sensitive of [TEST_USER, TEST_PASSWORD, 'webdav.test.invalid', '127.0.0.1']) {
      expect(failed?.detail || '').not.toContain(sensitive)
    }
    expect(resolver).toHaveBeenCalledTimes(1)
  })
})

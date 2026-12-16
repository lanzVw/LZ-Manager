import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import http from 'http'
import https from 'https'
import net from 'net'
import os from 'os'
import path from 'path'
import tls from 'tls'
import type { AddressInfo } from 'net'
import { CloudWebDavClient, CloudWebDavError } from '../src/core/cloud-webdav'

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

interface TlsUpstream {
  port: number
  records: Array<{ method: string; url: string; authorization?: string; host?: string }>
  sni: string[]
  tlsConnections: number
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
      records.push({
        method: req.method || '',
        url: req.url || '',
        authorization: req.headers.authorization,
        host: req.headers.host
      })
      const last = records[records.length - 1]
      if (req.url === '/dav/LZManagerArchive/file.txt') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/plain')
        res.end('hello-over-connect')
      } else {
        res.statusCode = 404
        res.end('not-found')
      }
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
  return { port, records, sni, get tlsConnections() { return tlsConnections } }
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
    upstream.on('close', () => sockets.delete(upstream))
    upstream.on('error', () => clientSocket.destroy())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return { port, connects, plainRequests }
}

function makeTlsClient(baseUrl: string, resolveProxy: (url: string) => Promise<string>, httpsAgent?: https.Agent) {
  return new CloudWebDavClient({
    webdavUrl: baseUrl,
    backendProfile: 'standard_webdav',
    remoteBasePath: '/LZManagerArchive',
    username: TEST_USER,
    deviceId: 'loopback-connect-test-device',
    getPassword: () => TEST_PASSWORD,
    transport: { resolveProxy, tlsCa: TEST_CA, ...(httpsAgent ? { httpsAgent } : {}) }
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
    expect(upstream.tlsConnections).toBe(1)
    expect(upstream.records).toHaveLength(1)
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
  })
})

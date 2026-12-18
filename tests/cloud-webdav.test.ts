import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'http'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createHash, randomBytes } from 'crypto'
import { Readable, Writable } from 'stream'
import type { AddressInfo } from 'net'
import {
  CloudWebDavClient,
  CloudWebDavError,
  ThrottleTransform,
  buildWebDavUrl,
  computeFinalizeTimeoutMs,
  computeThrottleCapacity,
  encodeWebDavSegment,
  mapWebDavTransportError,
  normalizeHrefPath,
  parseRetryAfterMs,
  sleepWithSignal
} from '../src/core/cloud-webdav'
import type { CloudManifestV1 } from '../src/core/types'

const createdDirs: string[] = []
const servers: TestServer[] = []
const rawServers: RawTestServer[] = []
const originalAppData = process.env.APPDATA

interface RecordedRequest {
  method: string
  url: string
  headers: http.IncomingHttpHeaders
  body: Buffer
}

interface TestServer {
  url: string
  records: RecordedRequest[]
  close(): Promise<void>
}

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  createdDirs.push(dir)
  return dir
}

function startServer(handler: (req: RecordedRequest, res: http.ServerResponse) => void | Promise<void>): Promise<TestServer> {
  const records: RecordedRequest[] = []
  const sockets = new Set<import('net').Socket>()
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const record: RecordedRequest = {
      method: req.method || '',
      url: req.url || '',
      headers: req.headers,
      body: Buffer.concat(chunks)
    }
    records.push(record)
    try {
      await handler(record, res)
    } catch {
      res.statusCode = 500
      res.end()
    }
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo
      servers.push({
        url: `http://127.0.0.1:${address.port}`,
        records,
        close: () => new Promise((done) => {
          for (const socket of sockets) socket.destroy()
          server.close(() => done())
        })
      })
      resolve(servers[servers.length - 1])
    })
  })
}

interface RawRecordedRequest {
  method: string
  url: string
  headers: http.IncomingHttpHeaders
}

interface RawTestServer {
  url: string
  records: RawRecordedRequest[]
  close(): Promise<void>
}

/**
 * 不预读请求体的原始服务器：429/503 注入用例需要在请求体仍在传输时就提前响应，
 * 预读整包的 startServer 会把“半截请求被中断”的竞态掩盖掉。
 */
function startRawServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<RawTestServer> {
  const records: RawRecordedRequest[] = []
  const sockets = new Set<import('net').Socket>()
  const server = http.createServer((req, res) => {
    records.push({ method: req.method || '', url: req.url || '', headers: req.headers })
    try {
      handler(req, res)
    } catch {
      res.statusCode = 500
      res.end()
    }
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo
      const entry: RawTestServer = {
        url: `http://127.0.0.1:${address.port}`,
        records,
        close: () => new Promise((done) => {
          for (const socket of sockets) socket.destroy()
          server.close(() => done())
        })
      }
      rawServers.push(entry)
      resolve(entry)
    })
  })
}

function makeClient(baseUrl: string, overrides: Partial<ConstructorParameters<typeof CloudWebDavClient>[0]> = {}) {
  return new CloudWebDavClient({
    webdavUrl: baseUrl,
    backendProfile: 'standard_webdav',
    remoteBasePath: '/LZManagerArchive',
    username: '',
    deviceId: 'device-A',
    getPassword: () => null,
    ...overrides
  })
}

function expectCloudError(fn: () => unknown, code: string): void {
  let caught: any
  try {
    fn()
  } catch (err) {
    caught = err
  }
  expect(caught).toBeInstanceOf(CloudWebDavError)
  expect(caught.code).toBe(code)
}

async function expectCloudErrorAsync(fn: () => Promise<unknown>, code: string): Promise<void> {
  let caught: any
  try {
    await fn()
  } catch (err) {
    caught = err
  }
  expect(caught).toBeInstanceOf(CloudWebDavError)
  expect(caught.code).toBe(code)
}

function seedManifest(entries: Record<string, any> = {}, revision = 1): CloudManifestV1 {
  return {
    schemaVersion: 1,
    gameId: 'zzz',
    revision,
    updatedAt: '2026-01-01T00:00:00.000Z',
    writerDeviceId: 'seed-device',
    entries
  }
}

function entry(modKey: string, archiveId: string, overrides: Record<string, any> = {}) {
  return {
    modKey,
    characterName: '安比',
    folderName: modKey.split('::')[1] || modKey,
    displayName: modKey,
    archiveId,
    archiveSha256: 'a'.repeat(64),
    archiveSize: 10,
    unpackedSize: 20,
    unpackedFileCount: 1,
    contentFingerprint: 'fp',
    archivedAt: '2026-01-01T00:00:00.000Z',
    metaUpdatedAt: '2026-01-01T00:00:00.000Z',
    metaSnapshot: {},
    ...overrides
  }
}

function xmlEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function propfindXml(entries: Array<{ href: string; length?: number; mtime?: number; collection?: boolean }>): string {
  const body = entries.map((item) => {
    const collection = item.collection ? '<d:collection/>' : ''
    const length = item.length === undefined ? '' : `<d:getcontentlength>${item.length}</d:getcontentlength>`
    const mtime = item.mtime === undefined ? '' : `<d:getlastmodified>${new Date(item.mtime).toUTCString()}</d:getlastmodified>`
    return `<d:response><d:href>${xmlEscape(item.href)}</d:href>` +
      `<d:propstat><d:prop><d:resourcetype>${collection}</d:resourcetype>${length}${mtime}</d:prop>` +
      '<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>'
  }).join('')
  return `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${body}</d:multistatus>`
}

/** 简易可变 WebDAV 文件存储，供 manifest 测试复用 */
function createMemoryStore() {
  const files = new Map<string, string>()
  return {
    files,
    handler: (req: RecordedRequest, res: http.ServerResponse) => {
      if (req.method === 'GET') {
        const value = files.get(req.url)
        if (value === undefined) {
          res.statusCode = 404
          res.end()
        } else {
          res.statusCode = 200
          res.end(value)
        }
        return
      }
      if (req.method === 'PUT') {
        files.set(req.url, req.body.toString('utf8'))
        res.statusCode = 201
        res.end()
        return
      }
      if (req.method === 'MOVE') {
        const source = files.get(req.url)
        const destination = req.headers.destination
        if (source === undefined) {
          res.statusCode = 404
          res.end()
          return
        }
        if (!destination) {
          res.statusCode = 400
          res.end()
          return
        }
        const target = new URL(destination).pathname
        if (req.headers.overwrite === 'F' && files.has(target)) {
          res.statusCode = 412
          res.end()
          return
        }
        files.set(target, source)
        files.delete(req.url)
        res.statusCode = 201
        res.end()
        return
      }
      if (req.method === 'DELETE') {
        res.statusCode = files.delete(req.url) ? 204 : 404
        res.end()
        return
      }
      res.statusCode = 405
      res.end()
    }
  }
}

beforeEach(() => {
  // commitManifestAtomic 会写本地清单缓存，重定向到临时 AppData 避免污染真实用户目录
  process.env.APPDATA = tempDir('lz-cloud-appdata-')
})

afterEach(async () => {
  for (const server of rawServers.splice(0)) {
    await server.close()
  }
  for (const server of servers.splice(0)) {
    await server.close()
  }
  for (const dir of createdDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  if (originalAppData === undefined) delete process.env.APPDATA
  else process.env.APPDATA = originalAppData
})

describe('RFC 3986 编码与 XML 归一化 (T3)', () => {
  it('encodes every path segment and round-trips decoded hrefs', () => {
    const encoded = encodeWebDavSegment('角色 (A)#1%.png')
    expect(encoded).toBe('%E8%A7%92%E8%89%B2%20%28A%29%231%25.png')

    const built = buildWebDavUrl('https://dav.example.com/dav', '/LZ Archive', '角色 (A)', 'x#1.7z')
    expect(decodeURIComponent(new URL(built).pathname)).toBe('/dav/LZ Archive/角色 (A)/x#1.7z')

    expect(normalizeHrefPath('/dav/%E8%A7%92%E8%89%B2%20(A)/')).toBe('/dav/角色 (A)')
    expect(normalizeHrefPath('https://host/dav/%E8%A7%92%E8%89%B2/')).toBe('/dav/角色')
  })

  it('rejects dot segments instead of silently filtering them', () => {
    expectCloudError(() => buildWebDavUrl('https://dav.example.com/dav', '..'), 'CLOUD_INVALID_PATH')
    expectCloudError(() => buildWebDavUrl('https://dav.example.com/dav', 'a/../b'), 'CLOUD_INVALID_PATH')
    expectCloudError(() => buildWebDavUrl('https://dav.example.com/dav', '.'), 'CLOUD_INVALID_PATH')

    // 普通段（含点号的文件名）不受影响
    expect(new URL(buildWebDavUrl('https://dav.example.com/dav', 'a.b', '.hidden')).pathname)
      .toBe('/dav/a.b/.hidden')
  })

  it('空串与带首尾/重复斜杠的 remoteBasePath 归一后不出现双斜杠或丢段', () => {
    const cases: Array<[string, string]> = [
      ['', '/dav/zzz/blobs/a.7z'],
      ['/', '/dav/zzz/blobs/a.7z'],
      ['LZManagerArchive', '/dav/LZManagerArchive/zzz/blobs/a.7z'],
      ['/LZManagerArchive', '/dav/LZManagerArchive/zzz/blobs/a.7z'],
      ['LZManagerArchive/', '/dav/LZManagerArchive/zzz/blobs/a.7z'],
      ['/LZManagerArchive/', '/dav/LZManagerArchive/zzz/blobs/a.7z'],
      ['/a/b/', '/dav/a/b/zzz/blobs/a.7z'],
      ['//a//b//', '/dav/a/b/zzz/blobs/a.7z']
    ]

    for (const [remoteBasePath, expectedPath] of cases) {
      const viaFunction = buildWebDavUrl('https://dav.example.com/dav/', remoteBasePath, 'zzz', 'blobs', 'a.7z')
      expect(new URL(viaFunction).pathname).toBe(expectedPath)
      expect(new URL(viaFunction).pathname).not.toContain('//')

      const viaClient = makeClient('https://dav.example.com/dav', { remoteBasePath }).buildUrl('zzz/blobs/a.7z')
      expect(new URL(viaClient).pathname).toBe(expectedPath)
      expect(new URL(viaClient).pathname).not.toContain('//')
      expect(viaClient).toBe(`https://dav.example.com${expectedPath}`)
    }

    // 单段 relPath 在空 remoteBasePath 下直接落在 webdavUrl 子路径里
    const single = makeClient('https://dav.example.com/dav/', { remoteBasePath: '' }).buildUrl('blob.7z')
    expect(new URL(single).pathname).toBe('/dav/blob.7z')
    expect(new URL(single).pathname).not.toContain('//')
  })

  it('skips malformed hrefs without throwing a bare URIError', async () => {
    const server = await startServer((req, res) => {
      if (req.method === 'PROPFIND') {
        res.statusCode = 207
        res.setHeader('Content-Type', 'application/xml; charset=utf-8')
        res.end(
          '<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">' +
          '<d:response><d:href>/dav/bad%zz/file.7z</d:href><d:propstat><d:prop>' +
          '<d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>' +
          '<d:response><d:href>/dav/ok/file.7z</d:href><d:propstat><d:prop>' +
          '<d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>' +
          '</d:multistatus>'
        )
        return
      }
      res.statusCode = 405
      res.end()
    })

    const entries = await makeClient(server.url).propfind('zzz/blobs', '1')

    expect(entries).toHaveLength(1)
    expect(entries[0].name).toBe('file.7z')
    expect(entries[0].path).toBe('/dav/ok/file.7z')
  })

  it('parses PROPFIND hrefs and matches encoded names', async () => {
    const encodedChild = ['LZManagerArchive', 'zzz', 'blobs', '角色 (A)#1%.7z'].map(encodeWebDavSegment).join('/')
    let serverUrl = ''
    const server = await startServer((req, res) => {
      if (req.method === 'PROPFIND') {
        res.statusCode = 207
        res.setHeader('Content-Type', 'application/xml; charset=utf-8')
        res.end(propfindXml([
          { href: `${serverUrl}/${encodedChild}`, length: 1234, mtime: Date.parse('2026-01-02T03:04:05.000Z') }
        ]))
        return
      }
      res.statusCode = 405
      res.end()
    })
    serverUrl = server.url

    const entries = await makeClient(server.url).propfind('zzz/blobs', '1')

    expect(entries).toHaveLength(1)
    expect(entries[0].path).toBe('/LZManagerArchive/zzz/blobs/角色 (A)#1%.7z')
    expect(entries[0].name).toBe('角色 (A)#1%.7z')
    expect(entries[0].contentLength).toBe(1234)
    expect(entries[0].lastModified).toBe(Date.parse('2026-01-02T03:04:05.000Z'))
  })
})

describe('重定向鉴权策略 (T4)', () => {
  it('strips Authorization on cross-origin redirect for standard_webdav', async () => {
    const target = await startServer((req, res) => {
      res.statusCode = 200
      res.end('target-ok')
    })
    const source = await startServer((req, res) => {
      res.statusCode = 302
      res.setHeader('Location', `${target.url}/moved`)
      res.end()
    })
    const client = makeClient(source.url, {
      username: 'alice',
      getPassword: () => 'web-pass-123'
    })

    const text = await client.getTextOrNull('x')

    expect(text).toBe('target-ok')
    expect(source.records[0].headers.authorization).toBe(
      `Basic ${Buffer.from('alice:web-pass-123').toString('base64')}`
    )
    const redirected = target.records.find((record) => record.url === '/moved')!
    expect(redirected.headers.authorization).toBeUndefined()
  })

  it('hands MKCOL 301 back to the caller as "already exists"', async () => {
    const server = await startServer((req, res) => {
      if (req.method === 'MKCOL') {
        res.statusCode = 301
        res.setHeader('Location', '/elsewhere')
        res.end()
        return
      }
      res.statusCode = 405
      res.end()
    })

    await expect(makeClient(server.url).mkcol('LZManagerArchive/zzz')).resolves.toBe(false)
    expect(server.records).toHaveLength(1)
  })

  it('rejects cross-origin redirects for openlist_115', async () => {
    const target = await startServer((req, res) => {
      res.statusCode = 200
      res.end('nope')
    })
    const source = await startServer((req, res) => {
      res.statusCode = 302
      res.setHeader('Location', `${target.url}/moved`)
      res.end()
    })
    const client = makeClient(source.url, { backendProfile: 'openlist_115' })

    await expectCloudErrorAsync(() => client.getTextOrNull('x'), 'CLOUD_CROSS_ORIGIN_REDIRECT')
    expect(target.records).toHaveLength(0)
  })
})

describe('传输底座 (T5)', () => {
  it('uploads with explicit Content-Length and no chunked encoding', async () => {
    const server = await startServer((req, res) => {
      res.statusCode = 201
      res.end()
    })
    const dir = tempDir('lz-cloud-upload-')
    const localFile = path.join(dir, 'blob.bin')
    const payload = Buffer.from('hello-webdav-upload')
    fs.writeFileSync(localFile, payload)

    await makeClient(server.url).putFile('zzz/blobs/a.7z', localFile)

    const upload = server.records.find((record) => record.method === 'PUT')!
    expect(upload.headers['content-length']).toBe(String(payload.length))
    expect(upload.headers['transfer-encoding']).toBeUndefined()
    expect(upload.body.equals(payload)).toBe(true)
  })

  it('skips the proxy resolver for loopback hosts', async () => {
    const server = await startServer((req, res) => {
      res.statusCode = 200
      res.end('loopback')
    })
    const resolveProxy = vi.fn(() => { throw new Error('must not be called') })
    const client = makeClient(server.url, { transport: { resolveProxy } })

    expect(await client.getTextOrNull('x')).toBe('loopback')
    expect(resolveProxy).not.toHaveBeenCalled()
  })

  it('clamps openlist finalize timeouts to [600s, 3600s]', () => {
    const oneHundredMb = 100 * 1024 * 1024
    const twoGb = 2 * 1024 * 1024 * 1024
    const tenGb = 10 * 1024 * 1024 * 1024

    expect(computeFinalizeTimeoutMs('openlist_115', oneHundredMb)).toBe(600_000)
    expect(computeFinalizeTimeoutMs('openlist_115', twoGb)).toBeGreaterThan(600_000)
    expect(computeFinalizeTimeoutMs('openlist_115', twoGb)).toBeLessThan(3_600_000)
    expect(computeFinalizeTimeoutMs('openlist_115', tenGb)).toBe(3_600_000)
  })

  it('standard_webdav 小包保持固定收尾时间，大包按包体放宽', () => {
    const fourMb = 4 * 1024 * 1024
    const threeHundredTwentyMb = 320 * 1024 * 1024
    const tenGb = 10 * 1024 * 1024 * 1024

    // 小包：估算低于固定值，不应被 FINALIZE_TIMEOUT_MIN_MS 抬到 10 分钟
    expect(computeFinalizeTimeoutMs('standard_webdav', fourMb)).toBe(120_000)
    expect(computeFinalizeTimeoutMs('standard_webdav', 0, 80)).toBe(80)

    // 大包：等于按 1.5MiB/s 估算并夹取到上限的结果
    const estimated = Math.ceil(threeHundredTwentyMb / (1.5 * 1024 * 1024)) * 1000
    expect(computeFinalizeTimeoutMs('standard_webdav', threeHundredTwentyMb)).toBe(estimated)
    expect(computeFinalizeTimeoutMs('standard_webdav', threeHundredTwentyMb)).toBeGreaterThan(120_000)
    expect(computeFinalizeTimeoutMs('standard_webdav', tenGb)).toBe(3_600_000)
  })

  it('standard_webdav 自定义固定值大于估算时以固定值为准，估算更大时按包体放宽', () => {
    const fourMb = 4 * 1024 * 1024
    const threeHundredTwentyMb = 320 * 1024 * 1024
    const twoGb = 2 * 1024 * 1024 * 1024
    const fixed = 600_000

    // 小包估算仅数秒，自定义固定值大于估算：返回固定值本身，不被 FINALIZE_TIMEOUT_MIN_MS/MAX_MS 改写
    expect(Math.ceil(fourMb / (1.5 * 1024 * 1024)) * 1000).toBeLessThan(fixed)
    expect(computeFinalizeTimeoutMs('standard_webdav', fourMb, fixed)).toBe(fixed)
    expect(computeFinalizeTimeoutMs('standard_webdav', 0, fixed)).toBe(fixed)

    // 估算仍小于固定值的较大包：继续取固定值
    expect(Math.ceil(threeHundredTwentyMb / (1.5 * 1024 * 1024)) * 1000).toBeLessThan(fixed)
    expect(computeFinalizeTimeoutMs('standard_webdav', threeHundredTwentyMb, fixed)).toBe(fixed)

    // 估算超过固定值时按估算放宽，并夹取在 FINALIZE_TIMEOUT_MAX_MS 内
    const twoGbEstimate = Math.ceil(twoGb / (1.5 * 1024 * 1024)) * 1000
    expect(twoGbEstimate).toBeGreaterThan(fixed)
    expect(twoGbEstimate).toBeLessThan(3_600_000)
    expect(computeFinalizeTimeoutMs('standard_webdav', twoGb, fixed)).toBe(twoGbEstimate)
  })

  it('clears the send stall timer before waiting for the finalize response', async () => {
    // 服务端读完请求体后延迟响应：延迟 > stallTimeoutMs 且 < finalizeTimeoutMs
    const server = await startServer((req, res) => {
      setTimeout(() => {
        res.statusCode = 201
        res.end()
      }, 150)
    })
    const dir = tempDir('lz-cloud-finalize-')
    const localFile = path.join(dir, 'blob.bin')
    const payload = Buffer.from('finalize-separation')
    fs.writeFileSync(localFile, payload)
    const client = makeClient(server.url, {
      stallTimeoutMs: 60,
      standardFinalizeTimeoutMs: 2_000,
      responseStallTimeoutMs: 2_000
    })

    await client.putFile('zzz/blobs/a.7z', localFile)

    const puts = server.records.filter((record) => record.method === 'PUT')
    expect(puts).toHaveLength(1)
    expect(puts[0].body.equals(payload)).toBe(true)
  })

  it('does not mistake a throttled upload for a send stall', async () => {
    const server = await startServer((req, res) => {
      res.statusCode = 201
      res.end()
    })
    const dir = tempDir('lz-cloud-throttle-')
    const localFile = path.join(dir, 'blob.bin')
    // 80KiB @ 40KB/s：首个 64KiB 桶容量立即放行，剩余 16KiB 需 ~400ms，
    // 期间源文件早已读完，只有令牌桶输出能重置停滞计时器
    const payload = Buffer.alloc(80 * 1024, 0x61)
    fs.writeFileSync(localFile, payload)
    const client = makeClient(server.url, {
      uploadLimitKBps: 40,
      stallTimeoutMs: 150,
      standardFinalizeTimeoutMs: 5_000,
      responseStallTimeoutMs: 5_000
    })

    await client.putFile('zzz/blobs/a.7z', localFile)

    const puts = server.records.filter((record) => record.method === 'PUT')
    expect(puts).toHaveLength(1)
    expect(puts[0].body.equals(payload)).toBe(true)
  })

  it('reports upload progress monotonically and includes the final byte count', async () => {
    const server = await startServer((req, res) => {
      res.statusCode = 201
      res.end()
    })
    const dir = tempDir('lz-cloud-progress-')
    const localFile = path.join(dir, 'blob.bin')
    const payload = Buffer.alloc(256 * 1024, 0x62)
    fs.writeFileSync(localFile, payload)
    const samples: Array<{ bytes: number; total: number }> = []

    await makeClient(server.url).putFile('zzz/blobs/p.7z', localFile, {
      onProgress: (bytes, total) => samples.push({ bytes, total })
    })

    expect(samples.length).toBeGreaterThan(0)
    expect(samples.every((sample) => sample.total === payload.length)).toBe(true)
    for (let i = 1; i < samples.length; i += 1) {
      expect(samples[i].bytes).toBeGreaterThanOrEqual(samples[i - 1].bytes)
    }
    expect(samples.at(-1)!.bytes).toBe(payload.length)
    expect(server.records.find((record) => record.method === 'PUT')!.body.length).toBe(payload.length)
  })

  it('aborts an in-flight upload with AbortError semantics and no credentials in the message', async () => {
    let markBodyRead!: () => void
    const bodyRead = new Promise<void>((resolve) => { markBodyRead = resolve })
    const server = await startServer((req, res) => {
      // 父集合预创建要正常返回，才能真正停在 PUT 上等待取消
      if (req.method === 'MKCOL') {
        res.statusCode = 201
        res.end()
        return
      }
      markBodyRead()
      // 故意不响应，等待客户端取消
    })
    const dir = tempDir('lz-cloud-abort-')
    const localFile = path.join(dir, 'blob.bin')
    fs.writeFileSync(localFile, Buffer.alloc(1024 * 1024, 0x63))
    const client = makeClient(server.url, {
      username: 'user',
      getPassword: () => 'secret-password'
    })
    const controller = new AbortController()
    const promise = client.putFile('zzz/blobs/a.7z', localFile, { signal: controller.signal })

    await bodyRead
    controller.abort()
    let caught: any
    try {
      await promise
    } catch (err) {
      caught = err
    }
    expect(caught).toBeTruthy()
    expect(caught.name).toBe('AbortError')
    expect(String(caught.message)).not.toContain('secret-password')
  })

  it('aborts when the response body exceeds the injected cap', async () => {
    const server = await startServer((req, res) => {
      res.statusCode = 200
      res.end('x'.repeat(64))
    })
    const client = makeClient(server.url, {
      maxResponseBytes: 32,
      stallTimeoutMs: 5_000,
      responseStallTimeoutMs: 5_000
    })

    await expectCloudErrorAsync(() => client.getTextOrNull('x'), 'CLOUD_WEBDAV_HTTP_ERROR')
  })

  it('aborts when the finalize response never arrives', async () => {
    const server = await startServer(() => {
      // 故意不响应，等待客户端 finalize 超时
    })
    const client = makeClient(server.url, {
      stallTimeoutMs: 5_000,
      standardFinalizeTimeoutMs: 80,
      responseStallTimeoutMs: 5_000
    })

    await expectCloudErrorAsync(() => client.getTextOrNull('x'), 'CLOUD_WEBDAV_HTTP_ERROR')
  })

  it('probes Range against the still-existing .tmp file when MOVE fails', async () => {
    let probePath = ''
    const server = await startServer((req, res) => {
      if (req.method === 'PROPFIND') {
        res.statusCode = 207
        res.setHeader('Content-Type', 'application/xml; charset=utf-8')
        res.end(propfindXml([{ href: `${server.url}/LZManagerArchive`, collection: true }]))
        return
      }
      if (req.method === 'PUT' && /\.lz_probe_.*\.tmp$/.test(req.url || '')) {
        probePath = req.url || ''
        res.statusCode = 201
        res.end()
        return
      }
      if (req.method === 'MOVE') {
        res.statusCode = 405
        res.end()
        return
      }
      if (req.method === 'GET' && req.headers.range) {
        if (req.url === probePath) {
          res.statusCode = 206
          res.end('LZ_P')
          return
        }
        res.statusCode = 404
        res.end()
        return
      }
      if (req.method === 'DELETE') {
        res.statusCode = 204
        res.end()
        return
      }
      res.statusCode = 404
      res.end()
    })

    const result = await makeClient(server.url).testConnection()

    expect(result.supportsMove).toBe(false)
    expect(result.supportsRange).toBe(true)
    const rangeGet = server.records.find((record) => record.method === 'GET' && record.headers.range)
    expect(rangeGet?.url).toBe(probePath)
    expect(rangeGet?.url.endsWith('.tmp')).toBe(true)
  })

  it('creates remoteBasePath levels relative to the WebDAV root', async () => {
    const server = await startServer((req, res) => {
      if (req.method === 'PROPFIND') {
        res.statusCode = req.url === '/LZManagerArchive' ? 404 : 207
        res.end(propfindXml([]))
        return
      }
      if (req.method === 'MKCOL' || (req.method === 'PUT' && /\.lz_probe_/.test(req.url || ''))) {
        res.statusCode = 201
        res.end()
        return
      }
      if (req.method === 'MOVE') {
        res.statusCode = 405
        res.end()
        return
      }
      if (req.method === 'DELETE') {
        res.statusCode = 204
        res.end()
        return
      }
      res.statusCode = 404
      res.end()
    })

    const result = await makeClient(server.url).testConnection()

    expect(result.ok).toBe(true)
    expect(server.records.filter((record) => record.method === 'MKCOL').map((record) => record.url))
      .toEqual(['/LZManagerArchive'])
  })
})

/** 严格父集合校验：未建集合内的 PUT/MKCOL 一律 409，复现 OpenList+115 的真实行为 */
function createStrictParentDav(initialCollections: string[] = ['/LZManagerArchive']) {
  const collections = new Set<string>(initialCollections)
  const files = new Map<string, Buffer>()
  const parentOf = (url: string) => url.slice(0, url.lastIndexOf('/')) || '/'
  return {
    collections,
    files,
    handler: (req: RecordedRequest, res: http.ServerResponse) => {
      const url = req.url || ''
      if (req.method === 'MKCOL') {
        if (collections.has(url)) {
          res.statusCode = 405
          res.end()
          return
        }
        if (!collections.has(parentOf(url))) {
          res.statusCode = 409
          res.end()
          return
        }
        collections.add(url)
        res.statusCode = 201
        res.end()
        return
      }
      if (req.method === 'PUT') {
        if (!collections.has(parentOf(url))) {
          res.statusCode = 409
          res.end()
          return
        }
        files.set(url, req.body)
        res.statusCode = 201
        res.end()
        return
      }
      res.statusCode = 404
      res.end()
    }
  }
}

describe('上传错误原因保留与令牌桶吞吐 (U1)', () => {
  it('maps socket errors with an error code and keeps the legacy message shape', () => {
    const mapped = mapWebDavTransportError(
      Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      'PUT'
    )
    expect(mapped).toBeInstanceOf(CloudWebDavError)
    expect(mapped.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(mapped.message).toContain('PUT')
    expect(mapped.message).toContain('网络错误或超时')
    expect(mapped.message).toContain('ECONNRESET')
  })

  it('includes common Node network error codes or a brief socket reason', () => {
    for (const code of ['ETIMEDOUT', 'EPIPE', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_SOCKET_CLOSED']) {
      const mapped = mapWebDavTransportError(Object.assign(new Error('transport failed'), { code }), 'PUT')
      expect(mapped.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
      expect(mapped.message).toContain(code)
    }
    const reason = mapWebDavTransportError(new Error('socket hang up'), 'PUT')
    expect(reason.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(reason.message).toContain('网络错误或超时')
    expect(reason.message).toContain('socket hang up')
  })

  it('keeps TLS mapping and does not leak credentials from error text', () => {
    const tlsMapped = mapWebDavTransportError(
      Object.assign(new Error('cert expired'), { code: 'CERT_HAS_EXPIRED' }),
      'GET'
    )
    expect(tlsMapped.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(tlsMapped.message).toBe('WebDAV TLS 证书校验失败')

    const scrubbed = mapWebDavTransportError(
      new Error('connect failed: https://alice:dummy-pass@example.com/path\nAuthorization: Basic dGVzdDp0ZXN0'),
      'PUT'
    )
    expect(scrubbed.message).not.toContain('alice')
    expect(scrubbed.message).not.toContain('dummy-pass')
    expect(scrubbed.message).not.toContain('dGVzdDp0ZXN0')
    expect(scrubbed.message).toContain('网络错误或超时')
  })

  it('maps send stall, finalize and response stall timeouts to distinct messages', () => {
    const stall = mapWebDavTransportError(
      Object.assign(new Error('stall timeout'), { code: 'ERR_LZ_STALL_TIMEOUT' }),
      'PUT'
    )
    const finalize = mapWebDavTransportError(
      Object.assign(new Error('finalize timeout'), { code: 'ERR_LZ_FINALIZE_TIMEOUT' }),
      'PUT'
    )
    const responseStall = mapWebDavTransportError(
      Object.assign(new Error('response stall timeout'), { code: 'ERR_LZ_RESPONSE_STALL_TIMEOUT' }),
      'GET'
    )
    for (const mapped of [stall, finalize, responseStall]) {
      expect(mapped).toBeInstanceOf(CloudWebDavError)
      expect(mapped.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
      expect(mapped.message).toContain('网络错误或超时')
      expect(mapped.message).toContain('超时')
    }
    expect(stall.message).toContain('发送停滞超时')
    expect(stall.message).toContain('stall timeout')
    expect(finalize.message).toContain('收尾等待超时')
    expect(finalize.message).toContain('finalize timeout')
    expect(responseStall.message).toContain('响应停滞超时')
    expect(responseStall.message).toContain('response stall timeout')
    expect(new Set([stall.message, finalize.message, responseStall.message]).size).toBe(3)
  })

  it('maps connect timeout to a distinct safe reason', () => {
    const connect = mapWebDavTransportError(
      Object.assign(new Error('connect timeout'), { code: 'ERR_LZ_CONNECT_TIMEOUT' }),
      'GET'
    )
    expect(connect).toBeInstanceOf(CloudWebDavError)
    expect(connect.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(connect.message).toBe('GET 请求失败（网络错误或超时：连接建立超时（connect timeout））')
    expect(connect.message).not.toContain('stall timeout')
  })

  it('rejects a silent finalize even after an inherited agent timeout already fired during a throttled upload', async () => {
    const server = await startRawServer((req, res) => {
      if (req.method === 'MKCOL') {
        res.statusCode = 201
        res.end()
        return
      }
      // 读完请求体但不响应收尾；限速上传让 socket 先空闲，足以触发继承自 agent 的一次性超时
      req.on('data', () => undefined)
      req.on('end', () => undefined)
    })
    const dir = tempDir('lz-cloud-finalize-after-idle-')
    const localFile = path.join(dir, 'blob.bin')
    fs.writeFileSync(localFile, Buffer.alloc(256 * 1024, 0x61))
    const idleAgent = new http.Agent({ timeout: 50, keepAlive: false })
    const client = makeClient(server.url, {
      transport: { httpAgent: idleAgent },
      uploadLimitKBps: 256,
      stallTimeoutMs: 5_000,
      standardFinalizeTimeoutMs: 100,
      responseStallTimeoutMs: 5_000
    })
    const outcome = await Promise.race([
      client.putFile('zzz/blobs/a.7z', localFile).then(
        () => 'resolved',
        (err: any) => `${err?.code || ''}:${err?.message || ''}`
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 4_000))
    ])
    idleAgent.destroy()
    expect(outcome).toContain('finalize timeout')
    expect(outcome).not.toBe('hung')
  })

  it('surfaces the finalize timeout reason from a real silent finalize response', async () => {
    const server = await startServer(() => {
      // 故意不响应，等待客户端 finalize 超时
    })
    let caught: any
    try {
      await makeClient(server.url, {
        stallTimeoutMs: 5_000,
        standardFinalizeTimeoutMs: 60,
        responseStallTimeoutMs: 5_000
      }).getTextOrNull('x')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(CloudWebDavError)
    expect(caught.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(caught.message).toContain('收尾等待超时')
    expect(caught.message).toContain('finalize timeout')
  })

  it('surfaces the response stall reason from a real stalled download', async () => {
    const server = await startServer((_req, res) => {
      res.statusCode = 200
      res.setHeader('Content-Length', '1000')
      res.write(Buffer.alloc(10, 1))
    })
    const dir = tempDir('lz-webdav-stall-msg-')
    const target = path.join(dir, 'stall.7z')
    let caught: any
    try {
      await makeClient(server.url, { responseStallTimeoutMs: 60 }).downloadFile('zzz/blobs/stall.7z', target)
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(CloudWebDavError)
    expect(caught.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(caught.message).toContain('网络错误或超时')
    expect(caught.message).toContain('响应停滞超时')
    expect(caught.message).toContain('response stall timeout')
  })

  it('sizes the token bucket to cover a full 50ms refill above 64KB burst', () => {
    expect(computeThrottleCapacity(40 * 1024)).toBe(64 * 1024)
    expect(computeThrottleCapacity(2 * 1024 * 1024)).toBe(Math.ceil((2 * 1024 * 1024 * 50) / 1000))
    expect(computeThrottleCapacity(2 * 1024 * 1024)).toBe(104858)
  })

  it('releases a full 50ms refill at 2048KB/s instead of capping at 64KB', async () => {
    vi.useFakeTimers()
    try {
      const bytesPerSecond = 2048 * 1024
      const throttle = new ThrottleTransform(bytesPerSecond)
      let delivered = 0
      throttle.on('data', (chunk: Buffer) => { delivered += chunk.length })
      throttle.write(Buffer.alloc(1024 * 1024, 0x5a))
      await vi.advanceTimersByTimeAsync(0)
      expect(delivered).toBe(computeThrottleCapacity(bytesPerSecond))

      const perStep: number[] = []
      for (let i = 0; i < 5; i += 1) {
        const before = delivered
        await vi.advanceTimersByTimeAsync(50)
        perStep.push(delivered - before)
      }
      for (const step of perStep) {
        // 旧实现容量固定 64KB，每 tick 最多放行 65536B，必然在此失败
        expect(step).toBeGreaterThan(65536)
        expect(step).toBeGreaterThanOrEqual(104857)
        expect(step).toBeLessThanOrEqual(104858)
      }
      const steady = perStep.reduce((total, step) => total + step, 0)
      const expected = (bytesPerSecond / 20) * perStep.length
      expect(Math.abs(steady - expected)).toBeLessThanOrEqual(2)
      throttle.destroy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the 64KB initial burst and 2048B per tick at 40KB/s', async () => {
    vi.useFakeTimers()
    try {
      const throttle = new ThrottleTransform(40 * 1024)
      let delivered = 0
      throttle.on('data', (chunk: Buffer) => { delivered += chunk.length })
      throttle.write(Buffer.alloc(80 * 1024, 0x33))
      await vi.advanceTimersByTimeAsync(0)
      expect(delivered).toBe(64 * 1024)

      const perStep: number[] = []
      for (let i = 0; i < 8; i += 1) {
        const before = delivered
        await vi.advanceTimersByTimeAsync(50)
        perStep.push(delivered - before)
      }
      expect(perStep).toEqual([2048, 2048, 2048, 2048, 2048, 2048, 2048, 2048])
      expect(delivered).toBe(80 * 1024)

      const beforeIdle = delivered
      await vi.advanceTimersByTimeAsync(500)
      expect(delivered).toBe(beforeIdle)
      throttle.destroy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('delivers all bytes through a backpressured slow sink without deadlocking', async () => {
    const bytesPerSecond = 2048 * 1024
    const total = 384 * 1024
    const chunkSize = 64 * 1024
    const payload = Buffer.alloc(total, 0x7a)
    const throttle = new ThrottleTransform(bytesPerSecond)
    let produced = 0
    const source = new Readable({
      highWaterMark: chunkSize,
      read() {
        if (produced >= total) {
          this.push(null)
          return
        }
        const end = Math.min(total, produced + chunkSize)
        const chunk = payload.subarray(produced, end)
        produced = end
        this.push(chunk)
      }
    })
    let received = 0
    // 高水位很小且异步完成：readable 缓冲触达水位后暂停上游，漏调 super._read 的实现在此永久卡住
    const sink = new Writable({
      highWaterMark: 4096,
      write(chunk: Buffer, _encoding, callback) {
        received += chunk.length
        setTimeout(callback, 1)
      }
    })
    // 与 putFile 一致挂 data 监听（发送停滞计时器），保持 flowing 与背压路径真实
    throttle.on('data', () => {})
    const startedAt = Date.now()
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        new Promise<void>((resolve, reject) => {
          source.on('error', reject)
          throttle.on('error', reject)
          sink.on('error', reject)
          sink.on('finish', resolve)
          source.pipe(throttle).pipe(sink)
        }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`背压死锁：仅送达 ${received}/${total} 字节`)),
            2_500
          )
        })
      ])
      const elapsed = Date.now() - startedAt
      expect(received).toBe(total)
      expect(produced).toBe(total)
      expect(sink.writableFinished).toBe(true)
      // 限速语义仍生效：未限速时 384KiB 在下游 1ms 写入下远快于 100ms
      expect(elapsed).toBeGreaterThanOrEqual(100)
    } finally {
      if (timer) clearTimeout(timer)
      source.destroy()
      throttle.destroy()
      sink.destroy()
    }
  })

  it('refills by elapsed monotonic time when timer callbacks arrive late', async () => {
    vi.useFakeTimers()
    try {
      const bytesPerSecond = 2048 * 1024
      // 模拟 Windows 约 15.6ms 计时粒度：原 50ms setInterval 实测约 62.5ms 才触发，
      // 即每 1ms 假时钟定时器时间对应 1.25ms 真实流逝时间。
      const monotonicNow = () => performance.now() * 1.25
      const throttle = new ThrottleTransform(bytesPerSecond, monotonicNow)
      let delivered = 0
      throttle.on('data', (chunk: Buffer) => { delivered += chunk.length })
      throttle.write(Buffer.alloc(4 * 1024 * 1024, 0x5a))
      await vi.advanceTimersByTimeAsync(0)
      const initialBurst = delivered
      expect(initialBurst).toBe(computeThrottleCapacity(bytesPerSecond))

      const startedAt = monotonicNow()
      await vi.advanceTimersByTimeAsync(1000)
      const elapsedMs = monotonicNow() - startedAt
      const steadyDelivered = delivered - initialBurst
      const expected = (bytesPerSecond * elapsedMs) / 1000
      // 旧实现每次 50ms tick 固定补 bps/20（不按真实流逝时间），在约 62.5ms 实际
      // 间隔下只能送到约 80%；新实现按单调时钟实测间隔补充，贴近设定且不超速。
      expect(steadyDelivered / expected).toBeGreaterThan(0.98)
      expect(steadyDelivered / expected).toBeLessThanOrEqual(1.005)
      throttle.destroy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('bounds catch-up credit after a long event-loop stall', async () => {
    vi.useFakeTimers()
    try {
      const bytesPerSecond = 2048 * 1024
      let clock = 0
      const throttle = new ThrottleTransform(bytesPerSecond, () => clock)
      let delivered = 0
      throttle.on('data', (chunk: Buffer) => { delivered += chunk.length })
      throttle.write(Buffer.alloc(4 * 1024 * 1024, 0x5b))
      await vi.advanceTimersByTimeAsync(0)
      const initialBurst = delivered
      expect(initialBurst).toBe(computeThrottleCapacity(bytesPerSecond))

      // 模拟事件循环停顿 10s 后定时器才恢复执行：只允许补发 100ms 上限，不能把
      // 整段停顿的令牌一次性灌给下游（无界突发）
      clock = 10_000
      await vi.advanceTimersByTimeAsync(50)
      const catchUp = delivered - initialBurst
      expect(catchUp).toBeGreaterThan(0)
      expect(catchUp).toBeLessThanOrEqual(Math.ceil((bytesPerSecond * 100) / 1000))
      throttle.destroy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps uploads without a positive limit unthrottled', async () => {
    const server = await startServer((_req, res) => {
      res.statusCode = 201
      res.end()
    })
    const dir = tempDir('lz-cloud-no-limit-')
    const localFile = path.join(dir, 'blob.bin')
    const payload = Buffer.alloc(256 * 1024, 0x44)
    fs.writeFileSync(localFile, payload)

    await makeClient(server.url, { uploadLimitKBps: 0 }).putFile('zzz/blobs/a.7z', localFile)

    const put = server.records.find((record) => record.method === 'PUT')!
    expect(put.headers['content-length']).toBe(String(payload.length))
    expect(put.body.equals(payload)).toBe(true)
  })

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'does not resolve prototype key %s as a timeout reason',
    (code) => {
      const mapped = mapWebDavTransportError(Object.assign(new Error(`boom ${code}`), { code }), 'PUT')
      expect(mapped).toBeInstanceOf(CloudWebDavError)
      expect(mapped.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
      expect(mapped.message).toBe('PUT 请求失败（网络错误或超时）')
      expect(mapped.message).not.toContain('function')
      expect(mapped.message).not.toContain('[object')
    }
  )

  it('does not echo unknown or credential-shaped error codes', () => {
    for (const code of ['SECRET_LIKE_CODE_123', 'alice:pa/ss@example.com', 'Basic BASIC_CODE_SECRET']) {
      const mapped = mapWebDavTransportError(Object.assign(new Error('transport failed'), { code }), 'PUT')
      expect(mapped).toBeInstanceOf(CloudWebDavError)
      expect(mapped.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
      expect(mapped.message).toBe('PUT 请求失败（网络错误或超时）')
    }
  })

  it('falls back to a whitelisted code on a wrapped cause with bounded depth', () => {
    const wrapped = Object.assign(new Error('connect failed: https://alice:pa/ss@example.com/path'), {
      cause: Object.assign(new Error('inner'), { code: 'ECONNRESET' })
    })
    const mapped = mapWebDavTransportError(wrapped, 'PUT')
    expect(mapped.message).toContain('ECONNRESET')
    expect(mapped.message).not.toContain('alice')
    expect(mapped.message).not.toContain('pa/ss')

    const cyclic: any = new Error('cycle')
    cyclic.cause = cyclic
    expect(mapWebDavTransportError(cyclic, 'PUT').message).toBe('PUT 请求失败（网络错误或超时）')

    const deep: any = new Error('deep')
    let current: any = deep
    for (let i = 0; i < 4; i += 1) {
      current.cause = new Error(`layer-${i}`)
      current = current.cause
    }
    current.code = 'EPIPE'
    expect(mapWebDavTransportError(deep, 'PUT').message).toBe('PUT 请求失败（网络错误或超时）')
  })

  const credentialMessages: Array<[string, string, string[]]> = [
    ['slash in userinfo password', 'connect failed: https://alice:pa/ss@example.com/path', ['alice', 'pa/ss', 'example.com']],
    ['at sign in userinfo password', 'connect failed: https://alice:pa@ss@example.com/path', ['alice', 'pa@ss', 'ss@example.com']],
    ['userinfo without slashes', 'connect failed: user:pass@host/path', ['user:pass', 'pass@host']],
    ['whitespace in userinfo password', 'connect failed: https://alice:pa ss@example.com/path', ['alice', 'pa ss']],
    ['query token parameter', 'request failed: https://example.com/dav?token=QUERY_SECRET_9f2c', ['QUERY_SECRET_9f2c', 'token=']],
    ['Basic authorization header', 'Authorization: Basic BASIC_SECRET_abc%2Fdef==', ['BASIC_SECRET_abc', '%2Fdef', 'Authorization']],
    ['Bearer authorization header', 'Authorization: Bearer BEARER_SECRET_7d1e', ['BEARER_SECRET_7d1e', 'Authorization', 'Bearer']],
    ['Digest authorization header', 'Authorization: Digest username="alice", response="DIGEST_SECRET_44aa"', ['DIGEST_SECRET_44aa', 'alice', 'Digest']],
    ['custom scheme authorization header', 'Authorization: CustomScheme CUSTOM_SECRET_88ff', ['CUSTOM_SECRET_88ff', 'CustomScheme']]
  ]

  it.each(credentialMessages)(
    'never echoes arbitrary transport text or credentials (%s)',
    (_name, rawMessage, secrets) => {
      const mapped = mapWebDavTransportError(new Error(rawMessage), 'PUT')
      expect(mapped).toBeInstanceOf(CloudWebDavError)
      expect(mapped.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
      expect(mapped.message).toBe('PUT 请求失败（网络错误或超时）')
      for (const secret of secrets) {
        expect(mapped.message).not.toContain(secret)
      }
    }
  )

  it('preserves AbortError (including code ABORT_ERR) inside the mapping function', () => {
    const cases = [
      Object.assign(new Error('aborted'), { name: 'AbortError' }),
      Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
    ]
    for (const abortErr of cases) {
      const mapped = mapWebDavTransportError(abortErr, 'PUT')
      expect(mapped).toBe(abortErr)
      expect(mapped.name).toBe('AbortError')
      expect(mapped).not.toBeInstanceOf(CloudWebDavError)
      expect(mapped.message).not.toContain('网络错误或超时')
    }
    // 只有 ABORT_ERR code 的取消错误同样不得被映射成网络错误
    const codeOnly = Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })
    const mappedCodeOnly = mapWebDavTransportError(codeOnly, 'PUT')
    expect(mappedCodeOnly).toBe(codeOnly)
    expect(mappedCodeOnly).not.toBeInstanceOf(CloudWebDavError)
  })

  it('keeps AbortError with code ABORT_ERR from the client request error path', async () => {
    const abortErr = Object.assign(new Error('aborted during request'), {
      name: 'AbortError',
      code: 'ABORT_ERR'
    })
    class AbortAgent extends http.Agent {
      public addRequest(req: http.ClientRequest, _options: http.ClientRequestArgs): void {
        // 模拟底层请求在取消时经 error 事件抛出带 code 的 AbortError
        process.nextTick(() => req.emit('error', abortErr))
      }
    }
    const server = await startServer((_req, res) => {
      res.statusCode = 200
      res.end('unused')
    })
    let caught: any
    try {
      await makeClient(server.url, {
        transport: { httpAgent: new AbortAgent() },
        stallTimeoutMs: 5_000,
        standardFinalizeTimeoutMs: 5_000,
        responseStallTimeoutMs: 5_000
      }).getTextOrNull('x')
    } catch (err) {
      caught = err
    }
    expect(caught).toBe(abortErr)
    expect(caught.name).toBe('AbortError')
    expect(caught).not.toBeInstanceOf(CloudWebDavError)
  })

  it('surfaces the send stall reason from a real upload that stops making progress', async () => {
    const sockets = new Set<import('net').Socket>()
    const rawServer = http.createServer((req, res) => {
      if (req.method === 'PUT') {
        // 不消费也不响应请求体，模拟发送端长期没有进展
        req.on('error', () => undefined)
        res.on('error', () => undefined)
        req.pause()
        return
      }
      res.statusCode = 201
      res.end()
    })
    rawServer.on('clientError', () => undefined)
    rawServer.on('connection', (socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
    await new Promise<void>((resolve) => rawServer.listen(0, '127.0.0.1', resolve))
    const dir = tempDir('lz-webdav-send-stall-')
    const localFile = path.join(dir, 'blob.bin')
    // 128KiB @ 1KB/s：首桶放行 64KiB 后，下一个令牌要等 50ms，大于 30ms 停滞阈值
    fs.writeFileSync(localFile, Buffer.alloc(128 * 1024, 0x45))
    let caught: any
    try {
      const port = (rawServer.address() as AddressInfo).port
      await makeClient(`http://127.0.0.1:${port}`, {
        uploadLimitKBps: 1,
        stallTimeoutMs: 30,
        standardFinalizeTimeoutMs: 5_000,
        responseStallTimeoutMs: 5_000
      }).putFile('zzz/blobs/stall.7z', localFile)
    } catch (err) {
      caught = err
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => rawServer.close(() => resolve()))
    }
    expect(caught).toBeInstanceOf(CloudWebDavError)
    expect(caught.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(caught.message).toContain('网络错误或超时')
    expect(caught.message).toContain('发送停滞超时')
    expect(caught.message).toContain('stall timeout')
    expect(caught.message).not.toContain('响应停滞超时')
    expect(caught.message).not.toContain('收尾等待超时')
  })

  it('surfaces the response stall reason from a real stalled buffered response', async () => {
    const server = await startServer((_req, res) => {
      res.statusCode = 200
      res.setHeader('Content-Length', '1000')
      res.write(Buffer.alloc(10, 1))
      // 响应头与首块已到达后保持静默，覆盖非下载分支的 armResponseStall 计时器
    })
    let caught: any
    try {
      await makeClient(server.url, {
        stallTimeoutMs: 5_000,
        standardFinalizeTimeoutMs: 5_000,
        responseStallTimeoutMs: 60
      }).getTextOrNull('x')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(CloudWebDavError)
    expect(caught.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(caught.message).toContain('网络错误或超时')
    expect(caught.message).toContain('响应停滞超时')
    expect(caught.message).toContain('response stall timeout')
    expect(caught.message).not.toContain('发送停滞超时')
    expect(caught.message).not.toContain('收尾等待超时')
  })
})

describe('父集合预创建（409 修复）', () => {
  it('PUT 文件前逐段 MKCOL 父集合，同一实例不重复创建', async () => {
    const dav = createStrictParentDav()
    const server = await startServer(dav.handler)
    const dir = tempDir('lz-cloud-mkcol-')
    const localFile = path.join(dir, 'blob.7z')
    const payload = Buffer.from('blob-payload-409')
    fs.writeFileSync(localFile, payload)
    const client = makeClient(server.url)

    await client.putFile('zzz/blobs/a.7z', localFile)

    const mkcols = server.records.filter((record) => record.method === 'MKCOL').map((record) => record.url)
    // remoteBasePath 自身也逐段确认（已存在时服务端回 405）；全新远端根靠这一步才不会 409
    expect(mkcols).toEqual([
      '/LZManagerArchive',
      '/LZManagerArchive/zzz',
      '/LZManagerArchive/zzz/blobs'
    ])
    const putIndex = server.records.findIndex((record) => record.method === 'PUT')
    const lastMkcolIndex = server.records.map((record) => record.method).lastIndexOf('MKCOL')
    expect(putIndex).toBeGreaterThan(lastMkcolIndex)
    expect(server.records[putIndex].url).toBe('/LZManagerArchive/zzz/blobs/a.7z')
    expect(server.records[putIndex].body.equals(payload)).toBe(true)

    const secondFile = path.join(dir, 'b.7z')
    fs.writeFileSync(secondFile, Buffer.from('second-blob'))
    await client.putFile('zzz/blobs/b.7z', secondFile)
    // 集合已确认存在时不再重复请求
    expect(server.records.filter((record) => record.method === 'MKCOL')).toHaveLength(3)
  })

  it('putText 写清单前创建 <gameId> 集合', async () => {
    const dav = createStrictParentDav()
    const server = await startServer(dav.handler)
    const client = makeClient(server.url)

    await client.putText('zzz/manifest.json', '{"schemaVersion":1,"entries":{}}', 'application/json')

    expect(server.records.map((record) => `${record.method} ${record.url}`)).toEqual([
      'MKCOL /LZManagerArchive',
      'MKCOL /LZManagerArchive/zzz',
      'PUT /LZManagerArchive/zzz/manifest.json'
    ])
    expect(dav.files.get('/LZManagerArchive/zzz/manifest.json')!.toString('utf8'))
      .toBe('{"schemaVersion":1,"entries":{}}')
  })

  it('全新远端根：putFile 先建根自身再建 gameId/blobs，随后 PUT 成功', async () => {
    const dav = createStrictParentDav(['/'])
    const server = await startServer(dav.handler)
    const dir = tempDir('lz-cloud-fresh-root-')
    const localFile = path.join(dir, 'blob.7z')
    const payload = Buffer.from('fresh-root-payload')
    fs.writeFileSync(localFile, payload)
    const client = makeClient(server.url, { remoteBasePath: '/fresh-root' })

    await client.putFile('zzz/blobs/a.7z', localFile)

    expect(server.records.filter((record) => record.method === 'MKCOL').map((record) => record.url))
      .toEqual(['/fresh-root', '/fresh-root/zzz', '/fresh-root/zzz/blobs'])
    expect(dav.files.get('/fresh-root/zzz/blobs/a.7z')!.equals(payload)).toBe(true)
  })

  it('全新多段远端根：putText 先逐段建根再写清单', async () => {
    const dav = createStrictParentDav(['/'])
    const server = await startServer(dav.handler)
    const client = makeClient(server.url, { remoteBasePath: '/a/b' })

    await client.putText('zzz/manifest.json', '{"schemaVersion":1,"entries":{}}', 'application/json')

    expect(server.records.map((record) => `${record.method} ${record.url}`)).toEqual([
      'MKCOL /a',
      'MKCOL /a/b',
      'MKCOL /a/b/zzz',
      'PUT /a/b/zzz/manifest.json'
    ])
    expect(dav.files.get('/a/b/zzz/manifest.json')!.toString('utf8'))
      .toBe('{"schemaVersion":1,"entries":{}}')
  })

  it('全新远端根 + 单段 relPath：只建 remoteBasePath 各段，不把文件段当集合建', async () => {
    const dav = createStrictParentDav(['/'])
    const server = await startServer(dav.handler)
    const dir = tempDir('lz-cloud-mkcol-single-')
    const localFile = path.join(dir, 'blob.7z')
    const payload = Buffer.from('single-segment-payload')
    fs.writeFileSync(localFile, payload)
    const client = makeClient(server.url, { remoteBasePath: '/fresh-root' })

    await client.putFile('blob.7z', localFile)

    expect(server.records.map((record) => `${record.method} ${record.url}`)).toEqual([
      'MKCOL /fresh-root',
      'PUT /fresh-root/blob.7z'
    ])
    expect(dav.collections.has('/fresh-root')).toBe(true)
    // 文件段不能被当成集合 MKCOL，remoteBasePath 也不能被二次拼接
    expect(dav.collections.has('/fresh-root/blob.7z')).toBe(false)
    expect(dav.collections.has('/fresh-root/fresh-root')).toBe(false)
    expect(dav.files.get('/fresh-root/blob.7z')!.equals(payload)).toBe(true)
  })

  it('全新多段远端根 + 单段 relPath：从根逐段建 remoteBasePath 后 PUT 文件', async () => {
    const dav = createStrictParentDav(['/'])
    const server = await startServer(dav.handler)
    const dir = tempDir('lz-cloud-mkcol-single-multi-')
    const localFile = path.join(dir, 'blob.7z')
    const payload = Buffer.from('multi-segment-single-rel')
    fs.writeFileSync(localFile, payload)
    // 首尾/重复斜杠形态同样只应建出 /a、/a/b 两级，不出现空段或重复段
    const client = makeClient(server.url, { remoteBasePath: '//a//b//' })

    await client.putFile('blob.7z', localFile)

    expect(server.records.map((record) => `${record.method} ${record.url}`)).toEqual([
      'MKCOL /a',
      'MKCOL /a/b',
      'PUT /a/b/blob.7z'
    ])
    expect(dav.collections.has('/a/b')).toBe(true)
    expect(dav.collections.has('/a/b/blob.7z')).toBe(false)
    expect(dav.files.get('/a/b/blob.7z')!.equals(payload)).toBe(true)
  })

  it('MKCOL 真失败时抛错且不发起 PUT，不吞成上传成功', async () => {
    const server = await startServer((req, res) => {
      if (req.method === 'MKCOL') {
        res.statusCode = 403
        res.end()
        return
      }
      res.statusCode = 201
      res.end()
    })
    const dir = tempDir('lz-cloud-mkcol-fail-')
    const localFile = path.join(dir, 'blob.7z')
    fs.writeFileSync(localFile, Buffer.from('x'))

    await expectCloudErrorAsync(
      () => makeClient(server.url).putFile('zzz/blobs/a.7z', localFile),
      'CLOUD_WEBDAV_AUTH_FAILED'
    )
    expect(server.records.some((record) => record.method === 'PUT')).toBe(false)
  })

  it.each([
    { name: '非空 remoteBasePath', remoteBasePath: '/LZManagerArchive', relPath: 'blob.7z' },
    { name: '嵌套 relPath', remoteBasePath: '', relPath: 'zzz/blobs/a.7z' }
  ])('预取消的 putFile 不发起任何网络请求（$name）', async ({ remoteBasePath, relPath }) => {
    const server = await startServer((_req, res) => {
      res.statusCode = 201
      res.end()
    })
    const dir = tempDir('lz-cloud-mkcol-preabort-')
    const localFile = path.join(dir, 'blob.7z')
    fs.writeFileSync(localFile, Buffer.from('pre-aborted-upload'))
    const client = makeClient(server.url, { remoteBasePath })
    const controller = new AbortController()
    controller.abort()

    let caught: any
    try {
      await client.putFile(relPath, localFile, { signal: controller.signal })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeTruthy()
    expect(caught.name).toBe('AbortError')
    expect(caught.message).toBe('上传已取消')
    expect(caught).not.toBeInstanceOf(CloudWebDavError)
    expect(server.records).toEqual([])
  })

  it('MKCOL 等待期间取消上传立即返回 AbortError 且不继续后续父集合或 PUT', async () => {
    let markSecondMkcol!: () => void
    const secondMkcol = new Promise<void>((resolve) => { markSecondMkcol = resolve })
    const server = await startRawServer((req, res) => {
      if (req.method === 'MKCOL' && req.url === '/LZManagerArchive') {
        res.statusCode = 201
        res.end()
        return
      }
      if (req.method === 'MKCOL' && req.url === '/LZManagerArchive/zzz') {
        markSecondMkcol()
        // 故意不响应，等待客户端取消
      }
    })
    const dir = tempDir('lz-cloud-mkcol-abort-')
    const localFile = path.join(dir, 'blob.7z')
    fs.writeFileSync(localFile, Buffer.from('mkcol-abort-upload'))
    const controller = new AbortController()
    const pending = makeClient(server.url).putFile('zzz/blobs/a.7z', localFile, {
      signal: controller.signal
    })
    await secondMkcol

    controller.abort()
    let timer: NodeJS.Timeout | undefined
    let caught: any
    try {
      await Promise.race([
        pending.then(
          () => { throw new Error('upload unexpectedly resolved after abort') },
          (err) => { caught = err }
        ),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('upload hung after MKCOL abort')), 1_000)
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    expect(caught).toBeTruthy()
    expect(caught.name).toBe('AbortError')
    expect(caught.message).toBe('上传已取消')
    expect(caught).not.toBeInstanceOf(CloudWebDavError)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(server.records.map((record) => `${record.method} ${record.url}`)).toEqual([
      'MKCOL /LZManagerArchive',
      'MKCOL /LZManagerArchive/zzz'
    ])
  })
})

describe('流式下载', () => {
  it('按字节写入目标文件并由 Content-Length 驱动进度', async () => {
    const payload = Buffer.from('lz-download-'.repeat(20_000), 'utf8')
    const server = await startServer((_req, res) => {
      res.statusCode = 200
      res.setHeader('Content-Length', String(payload.length))
      // 分块写出，验证下载不会依赖一次性读完
      for (let offset = 0; offset < payload.length; offset += 7000) {
        res.write(payload.subarray(offset, offset + 7000))
      }
      res.end()
    })
    const dir = tempDir('lz-webdav-dl-')
    const target = path.join(dir, 'nested', 'blob.7z')
    const progress: Array<[number, number]> = []

    await makeClient(server.url).downloadFile('zzz/blobs/a.7z', target, (bytes, total) => {
      progress.push([bytes, total])
    })

    expect(fs.readFileSync(target)).toEqual(payload)
    expect(progress.length).toBeGreaterThan(0)
    const [lastBytes, lastTotal] = progress[progress.length - 1]
    expect(lastBytes).toBe(payload.length)
    expect(lastTotal).toBe(payload.length)
    // 不留临时半包
    expect(fs.readdirSync(path.dirname(target))).toEqual(['blob.7z'])
  })

  it('404 拒绝下载且不创建目标文件', async () => {
    const server = await startServer((_req, res) => {
      res.statusCode = 404
      res.end('not found')
    })
    const dir = tempDir('lz-webdav-dl404-')
    const target = path.join(dir, 'blob.7z')

    await expectCloudErrorAsync(
      () => makeClient(server.url).downloadFile('zzz/blobs/missing.7z', target),
      'CLOUD_WEBDAV_HTTP_ERROR'
    )
    expect(fs.existsSync(target)).toBe(false)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('预先取消与下载中途取消都抛 AbortError 且不残留文件', async () => {
    const server = await startServer(async (_req, res) => {
      res.statusCode = 200
      res.setHeader('Content-Length', '200000')
      res.write(Buffer.alloc(100000, 1))
      await new Promise((resolve) => setTimeout(resolve, 200))
      res.end(Buffer.alloc(100000, 2))
    })
    const dir = tempDir('lz-webdav-abort-')

    const preAbort = new AbortController()
    preAbort.abort()
    const preTarget = path.join(dir, 'pre.7z')
    let preError: any
    try {
      await makeClient(server.url).downloadFile('zzz/blobs/pre.7z', preTarget, undefined, preAbort.signal)
    } catch (err) {
      preError = err
    }
    expect(preError?.name).toBe('AbortError')
    expect(fs.existsSync(preTarget)).toBe(false)

    const midAbort = new AbortController()
    const midTarget = path.join(dir, 'mid.7z')
    let midError: any
    try {
      await makeClient(server.url).downloadFile(
        'zzz/blobs/mid.7z',
        midTarget,
        () => midAbort.abort(),
        midAbort.signal
      )
    } catch (err) {
      midError = err
    }
    expect(midError?.name).toBe('AbortError')
    expect(fs.existsSync(midTarget)).toBe(false)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('无 Content-Length（chunked）时 total 为 0 且内容完整', async () => {
    const payload = Buffer.from('chunked-download-payload', 'utf8')
    const server = await startServer(async (_req, res) => {
      res.statusCode = 200
      // 不设置 Content-Length，Node 自动使用 chunked transfer-encoding
      res.write(payload.subarray(0, 8))
      await new Promise((resolve) => setTimeout(resolve, 20))
      res.end(payload.subarray(8))
    })
    const dir = tempDir('lz-webdav-chunked-')
    const target = path.join(dir, 'chunked.bin')
    const totals = new Set<number>()

    await makeClient(server.url).downloadFile('zzz/blobs/chunked.7z', target, (_bytes, total) => {
      totals.add(total)
    })

    expect(fs.readFileSync(target)).toEqual(payload)
    expect([...totals]).toEqual([0])
  })

  it('响应中途静默超过阈值时拒绝下载并清理临时文件', async () => {
    const server = await startServer((_req, res) => {
      res.statusCode = 200
      res.setHeader('Content-Length', '1000')
      // 只发一小段后保持静默，模拟服务器卡死；阈值用既有 responseStallTimeoutMs 注入缩短
      res.write(Buffer.alloc(10, 1))
    })
    const dir = tempDir('lz-webdav-stall-')
    const target = path.join(dir, 'stall.7z')
    const started = Date.now()
    let caught: any
    try {
      await makeClient(server.url, { responseStallTimeoutMs: 100 }).downloadFile('zzz/blobs/stall.7z', target)
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(CloudWebDavError)
    expect(caught.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    // 与缓冲分支的超时映射同口径，不得新造错误文案
    expect(caught.message).toContain('网络错误或超时')
    expect(Date.now() - started).toBeLessThan(1_500)
    expect(fs.existsSync(target)).toBe(false)
    expect(fs.readdirSync(dir).filter((name) => name.includes('.part-'))).toEqual([])
  })

  it('Content-Length 未收满即断开时拒绝下载且不留半包', async () => {
    const server = await startServer((_req, res) => {
      res.statusCode = 200
      res.setHeader('Content-Length', '1000')
      res.write(Buffer.alloc(10, 1))
      // 直接断开连接，客户端不能把不足 Content-Length 的半包当成功
      setTimeout(() => res.destroy(), 20)
    })
    const dir = tempDir('lz-webdav-truncated-')
    const target = path.join(dir, 'truncated.7z')

    await expectCloudErrorAsync(
      () => makeClient(server.url, { responseStallTimeoutMs: 2_000 }).downloadFile('zzz/blobs/trunc.7z', target),
      'CLOUD_WEBDAV_HTTP_ERROR'
    )
    expect(fs.existsSync(target)).toBe(false)
    expect(fs.readdirSync(dir).filter((name) => name.includes('.part-'))).toEqual([])
  })

  async function withinDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(message)), ms)
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  it('302 重定向响应正文长期不结束时仍立即跟随 Location 完成下载', async () => {
    const payload = Buffer.from('download-after-hanging-redirect'.repeat(64), 'utf8')
    const server = await startRawServer((req, res) => {
      if (req.url?.endsWith('/redirect.7z')) {
        res.statusCode = 302
        res.setHeader('Location', '/final/blob.7z')
        res.setHeader('Content-Length', '1000000')
        res.write(Buffer.alloc(256, 7))
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Length', String(payload.length))
      res.end(payload)
    })
    const dir = tempDir('lz-webdav-dl-redirect-hang-')
    const target = path.join(dir, 'blob.7z')

    await withinDeadline(
      makeClient(server.url, { responseStallTimeoutMs: 5_000 }).downloadFile('zzz/blobs/redirect.7z', target),
      1_500,
      'download hung on non-2xx redirect body'
    )

    expect(server.records.map((record) => record.url)).toEqual([
      '/LZManagerArchive/zzz/blobs/redirect.7z',
      '/final/blob.7z'
    ])
    expect(fs.readFileSync(target)).toEqual(payload)
    expect(fs.readdirSync(dir)).toEqual(['blob.7z'])
  })

  it.each([429, 503])('HTTP %i 响应头已到但正文不结束时仍退避重试并完成下载', async (status) => {
    const payload = Buffer.from(`download-after-${status}-`.repeat(128), 'utf8')
    let attempts = 0
    const server = await startRawServer((_req, res) => {
      attempts += 1
      if (attempts === 1) {
        res.statusCode = status
        if (status === 429) res.setHeader('Retry-After', '0')
        res.setHeader('Content-Length', '1000000')
        res.write('still thinking')
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Length', String(payload.length))
      res.end(payload)
    })
    const dir = tempDir(`lz-webdav-dl-retry-hang-${status}-`)
    const target = path.join(dir, 'blob.7z')
    let completed: boolean | undefined

    await withinDeadline(
      makeClient(server.url, {
        responseStallTimeoutMs: 5_000,
        retry: { maxRetries: 2, baseDelayMs: 5, jitterMs: 0 }
      }).downloadFile('zzz/blobs/retry.7z', target).then(() => { completed = true }),
      1_500,
      'download hung on non-2xx retry body'
    )

    expect(completed).toBe(true)
    expect(attempts).toBe(2)
    expect(fs.readFileSync(target)).toEqual(payload)
    expect(fs.readdirSync(dir)).toEqual(['blob.7z'])
  })

  it.each([
    { status: 404, code: 'CLOUD_WEBDAV_HTTP_ERROR', message: 'GET 失败（HTTP 404）' },
    { status: 401, code: 'CLOUD_WEBDAV_AUTH_FAILED', message: 'WebDAV 鉴权失败，请检查用户名与密码' },
    { status: 302, code: 'CLOUD_WEBDAV_HTTP_ERROR', message: 'GET 失败（HTTP 302）' }
  ])('非 2xx（HTTP $status）正文长期不结束时立即失败且不落盘', async ({ status, code, message }) => {
    const server = await startRawServer((_req, res) => {
      res.statusCode = status
      res.setHeader('Content-Length', '1000000')
      res.write('error body that never ends')
    })
    const dir = tempDir(`lz-webdav-dl-error-hang-${status}-`)
    const target = path.join(dir, 'blob.7z')

    const caught = await withinDeadline(
      makeClient(server.url, { responseStallTimeoutMs: 5_000 })
        .downloadFile('zzz/blobs/error.7z', target)
        .then(() => null, (err) => err),
      1_500,
      'download hung on non-2xx error body'
    )

    expect(caught).toBeInstanceOf(CloudWebDavError)
    expect(caught.code).toBe(code)
    expect(caught.message).toBe(message)
    expect(server.records).toHaveLength(1)
    expect(fs.existsSync(target)).toBe(false)
    expect(fs.readdirSync(dir)).toEqual([])
  })
})

describe('远端归档流式 SHA-256 校验', () => {
  it('大响应按块计算摘要且不触发 JSON 缓冲上限，也不在磁盘落包', async () => {
    const payload = randomBytes(200_000)
    const server = await startServer((req, res) => {
      expect(req.method).toBe('GET')
      res.statusCode = 200
      res.setHeader('Content-Length', String(payload.length))
      for (let offset = 0; offset < payload.length; offset += 8192) {
        res.write(payload.subarray(offset, offset + 8192))
      }
      res.end()
    })

    const digest = await makeClient(server.url, { maxResponseBytes: 64 }).getFileSha256('zzz/blobs/a.7z')

    expect(digest).toEqual({
      sha256: createHash('sha256').update(payload).digest('hex'),
      bytes: payload.length
    })
  })

  it('无 Content-Length 的 chunked 响应在完整结束时同样给出摘要', async () => {
    const payload = randomBytes(65_537)
    const server = await startServer(async (_req, res) => {
      res.statusCode = 200
      res.write(payload.subarray(0, 1024))
      await new Promise((resolve) => setTimeout(resolve, 20))
      res.end(payload.subarray(1024))
    })

    const digest = await makeClient(server.url).getFileSha256('zzz/blobs/chunked.7z')

    expect(digest.sha256).toBe(createHash('sha256').update(payload).digest('hex'))
    expect(digest.bytes).toBe(payload.length)
  })

  it('404 与 401 沿用统一 HTTP/鉴权错误映射', async () => {
    const server = await startServer((req, res) => {
      res.statusCode = req.url?.includes('private') ? 401 : 404
      res.end('no body')
    })

    await expectCloudErrorAsync(
      () => makeClient(server.url).getFileSha256('zzz/blobs/missing.7z'),
      'CLOUD_WEBDAV_HTTP_ERROR'
    )
    await expectCloudErrorAsync(
      () => makeClient(server.url).getFileSha256('zzz/blobs/private.7z'),
      'CLOUD_WEBDAV_AUTH_FAILED'
    )
  })

  it('Content-Length 未收满即断开时拒绝给出摘要', async () => {
    const server = await startServer((_req, res) => {
      res.statusCode = 200
      res.setHeader('Content-Length', '1000')
      res.write(Buffer.alloc(10, 1))
      setTimeout(() => res.destroy(), 20)
    })

    await expectCloudErrorAsync(
      () => makeClient(server.url, { responseStallTimeoutMs: 2_000 }).getFileSha256('zzz/blobs/trunc.7z'),
      'CLOUD_WEBDAV_HTTP_ERROR'
    )
  })

  it('响应中途静默超时按响应停滞失败', async () => {
    const server = await startServer((_req, res) => {
      res.statusCode = 200
      res.setHeader('Content-Length', '1000')
      res.write(Buffer.alloc(10, 1))
    })
    const started = Date.now()
    let caught: any
    try {
      await makeClient(server.url, { responseStallTimeoutMs: 100 }).getFileSha256('zzz/blobs/stall.7z')
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(CloudWebDavError)
    expect(caught.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(caught.message).toContain('网络错误或超时')
    expect(Date.now() - started).toBeLessThan(1_500)
  })

  it('预先取消与读取中途取消均以 AbortError 结束', async () => {
    const server = await startServer(async (_req, res) => {
      res.statusCode = 200
      res.setHeader('Content-Length', '200000')
      res.write(Buffer.alloc(100000, 1))
      await new Promise((resolve) => setTimeout(resolve, 200))
      res.end(Buffer.alloc(100000, 2))
    })

    const preAbort = new AbortController()
    preAbort.abort()
    let preError: any
    try {
      await makeClient(server.url).getFileSha256('zzz/blobs/pre.7z', { signal: preAbort.signal })
    } catch (err) {
      preError = err
    }
    expect(preError?.name).toBe('AbortError')

    const midAbort = new AbortController()
    setTimeout(() => midAbort.abort(), 20)
    let midError: any
    try {
      await makeClient(server.url).getFileSha256('zzz/blobs/mid.7z', { signal: midAbort.signal })
    } catch (err) {
      midError = err
    }
    expect(midError?.name).toBe('AbortError')
  })

  it('503 后重试成功时只返回完整成功响应的摘要', async () => {
    const payload = randomBytes(32_768)
    let attempts = 0
    const server = await startServer((_req, res) => {
      attempts += 1
      if (attempts === 1) {
        res.statusCode = 503
        res.end('busy')
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Length', String(payload.length))
      res.end(payload)
    })

    const digest = await makeClient(server.url, { retry: { baseDelayMs: 5, jitterMs: 0 } })
      .getFileSha256('zzz/blobs/retry.7z')

    expect(attempts).toBe(2)
    expect(digest).toEqual({
      sha256: createHash('sha256').update(payload).digest('hex'),
      bytes: payload.length
    })
  })

  it('重定向响应的正文长期不结束时仍按 Location 继续，绝不等待或摘要错误页', async () => {
    const payload = randomBytes(4096)
    const server = await startServer((req, res) => {
      if (req.url?.endsWith('/redirect.7z')) {
        res.statusCode = 302
        res.setHeader('Location', '/final/blob.7z')
        res.write(Buffer.alloc(512, 7))
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Length', String(payload.length))
      res.end(payload)
    })
    let timer: NodeJS.Timeout | undefined
    try {
      const digest = await Promise.race([
        makeClient(server.url).getFileSha256('zzz/blobs/redirect.7z'),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('hash redirect hung on non-2xx body')), 1_500)
        })
      ])
      expect(digest).toEqual({
        sha256: createHash('sha256').update(payload).digest('hex'),
        bytes: payload.length
      })
    } finally {
      if (timer) clearTimeout(timer)
    }
    expect(server.records.map((record) => record.method)).toEqual(['GET', 'GET'])
  })

  it('503 响应头已到但正文不结束时仍能在退避后重试并得到完整摘要', async () => {
    const payload = randomBytes(16_384)
    let attempts = 0
    const server = await startServer((_req, res) => {
      attempts += 1
      if (attempts === 1) {
        res.statusCode = 503
        res.write('still thinking')
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Length', String(payload.length))
      res.end(payload)
    })
    let timer: NodeJS.Timeout | undefined
    try {
      const digest = await Promise.race([
        makeClient(server.url, { retry: { baseDelayMs: 5, jitterMs: 0 } }).getFileSha256('zzz/blobs/retry-body.7z'),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('hash retry hung on non-2xx body')), 1_500)
        })
      ])
      expect(attempts).toBe(2)
      expect(digest.sha256).toBe(createHash('sha256').update(payload).digest('hex'))
      expect(digest.bytes).toBe(payload.length)
    } finally {
      if (timer) clearTimeout(timer)
    }
  })

  it('分块 200 响应实际字节数超过上限时立即拒绝，不等到无限流结束', async () => {
    const server = await startServer((_req, res) => {
      res.statusCode = 200
      // 不声明 Content-Length（chunked）；正文一直不结束，只能靠收到的字节计数及时止损
      res.write(randomBytes(600))
      res.write(randomBytes(600))
    })
    let caught: any
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        makeClient(server.url, { responseStallTimeoutMs: 5_000 })
          .getFileSha256('zzz/blobs/oversize-chunked.7z', { maxBytes: 1000 })
          .catch((err) => { caught = err }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('oversize chunked hash was not cut off')), 1_500)
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    expect(caught).toBeInstanceOf(CloudWebDavError)
    expect(caught.code).toBe('CLOUD_SHA256_MISMATCH')
    expect(caught.message).toContain('字节数上限')
  })
})

describe('manifest 404 / 损坏 / 三路合并 (T6)', () => {
  it('returns an empty manifest on first 404', async () => {
    const server = await startServer((req, res) => {
      res.statusCode = 404
      res.end()
    })

    const result = await makeClient(server.url).readManifestWithFallback('zzz')

    expect(result.rawText).toBeNull()
    expect(result.manifest.revision).toBe(0)
    expect(result.manifest.entries).toEqual({})
  })

  it('falls back to manifest.prev.json when the main manifest is corrupt', async () => {
    const prev = seedManifest({ '安比::A': entry('安比::A', 'arch-a') }, 4)
    const server = await startServer((req, res) => {
      if (req.url?.endsWith('/manifest.prev.json')) {
        res.statusCode = 200
        res.end(JSON.stringify(prev))
        return
      }
      res.statusCode = 200
      res.end('{broken')
    })

    const result = await makeClient(server.url).readManifestWithFallback('zzz')

    expect(result.manifest.revision).toBe(4)
    expect(result.manifest.entries['安比::A'].archiveId).toBe('arch-a')
  })

  it('throws CLOUD_MANIFEST_CORRUPTED when main and prev are both corrupt', async () => {
    const server = await startServer((req, res) => {
      res.statusCode = 200
      res.end('{broken')
    })

    await expectCloudErrorAsync(
      () => makeClient(server.url).readManifestWithFallback('zzz'),
      'CLOUD_MANIFEST_CORRUPTED'
    )
  })

  it('merges a second device entry and increments revision monotonically', async () => {
    const store = createMemoryStore()
    store.files.set('/LZManagerArchive/zzz/manifest.json', JSON.stringify(
      seedManifest({ '安比::A': entry('安比::A', 'arch-a') }, 5)
    ))
    const server = await startServer(store.handler)

    const deviceB = makeClient(server.url, { deviceId: 'device-B' })
    const merged = await deviceB.commitManifestAtomic('zzz', (draft) => {
      draft.entries['妮可::B'] = entry('妮可::B', 'arch-b')
    })

    expect(merged.revision).toBe(6)
    expect(merged.writerDeviceId).toBe('device-B')
    expect(Object.keys(merged.entries).sort()).toEqual(['妮可::B', '安比::A'])
    expect(merged.entries['安比::A'].archiveId).toBe('arch-a')
  })

  it('serializes concurrent commits in-process and keeps both entries', async () => {
    const store = createMemoryStore()
    const server = await startServer(store.handler)
    const client = makeClient(server.url)

    await Promise.all([
      client.commitManifestAtomic('wuwa', (draft) => {
        draft.entries['安比::A'] = entry('安比::A', 'arch-a')
      }),
      client.commitManifestAtomic('wuwa', (draft) => {
        draft.entries['妮可::B'] = entry('妮可::B', 'arch-b')
      })
    ])

    const remote = await client.getManifest('wuwa')
    expect(remote.revision).toBe(2)
    expect(Object.keys(remote.entries).sort()).toEqual(['妮可::B', '安比::A'])
  })

  it('跨实例同清单提交仍串行：两个 client 不会用旧快照互相覆盖', async () => {
    const store = createMemoryStore()
    // GET 固定延迟，放大「无锁时两个提交都先读到旧清单」的交织窗口
    const server = await startServer(async (req, res) => {
      if (req.method === 'GET') await new Promise((resolve) => setTimeout(resolve, 20))
      store.handler(req, res)
    })
    const clientA = makeClient(server.url)
    const clientB = makeClient(server.url)

    await Promise.all([
      clientA.commitManifestAtomic('zzz', (draft) => {
        draft.entries['安比::A'] = entry('安比::A', 'arch-a')
      }),
      clientB.commitManifestAtomic('zzz', (draft) => {
        draft.entries['妮可::B'] = entry('妮可::B', 'arch-b')
      })
    ])

    const remote = await makeClient(server.url).getManifest('zzz')
    expect(remote.revision).toBe(2)
    expect(Object.keys(remote.entries).sort()).toEqual(['妮可::B', '安比::A'])

    // 序列化证据：第一次 PUT 之前的 GET 只能来自第一个提交（main+prev 各 2 次）；
    // 无锁时两个提交会先各自读完旧清单，出现 4 次
    const records = server.records.filter((r) => (r.url || '').startsWith('/LZManagerArchive/zzz/'))
    const firstPut = records.findIndex((r) => r.method === 'PUT')
    expect(firstPut).toBeGreaterThan(-1)
    expect(records.slice(0, firstPut).filter((r) => r.method === 'GET')).toHaveLength(2)
  })

  it('不同 gameId 独立加锁：两份清单的读取可以并行发出', async () => {
    const store = createMemoryStore()
    const server = await startServer(async (req, res) => {
      if (req.method === 'GET') await new Promise((resolve) => setTimeout(resolve, 20))
      store.handler(req, res)
    })
    const client = makeClient(server.url)

    await Promise.all([
      client.commitManifestAtomic('zzz', (draft) => {
        draft.entries['安比::A'] = entry('安比::A', 'arch-a')
      }),
      client.commitManifestAtomic('wuwa', (draft) => {
        draft.entries['安比::A'] = entry('安比::A', 'arch-b')
      })
    ])

    // 若不同 gameId 被同一把锁串行化，第一次 PUT 之前只有 2 次 GET；
    // 并行时两个提交各读 main+prev，共 4 次 GET 都排在第一次 PUT 之前
    const firstPut = server.records.findIndex((r) => r.method === 'PUT')
    expect(firstPut).toBeGreaterThan(-1)
    expect(server.records.slice(0, firstPut).filter((r) => r.method === 'GET')).toHaveLength(4)

    expect((await client.getManifest('zzz')).entries['安比::A'].archiveId).toBe('arch-a')
    expect((await client.getManifest('wuwa')).entries['安比::A'].archiveId).toBe('arch-b')
  })
})

describe('无 MOVE 后端降级 (T7)', () => {
  it('PUTs manifest.prev.json before manifest.json when MOVE is unsupported', async () => {
    const store = createMemoryStore()
    store.files.set('/LZManagerArchive/zzz/manifest.json', JSON.stringify(
      seedManifest({ '安比::A': entry('安比::A', 'arch-a') }, 2)
    ))
    const server = await startServer((req, res) => {
      if (req.method === 'PROPFIND') {
        res.statusCode = 207
        res.setHeader('Content-Type', 'application/xml; charset=utf-8')
        res.end(propfindXml([
          { href: `${server.url}/LZManagerArchive`, collection: true },
          { href: `${server.url}/LZManagerArchive/zzz`, collection: true }
        ]))
        return
      }
      if (req.method === 'MOVE') {
        res.statusCode = 405
        res.end()
        return
      }
      if (req.method === 'DELETE') {
        res.statusCode = 204
        res.end()
        return
      }
      if (req.method === 'GET' && req.headers.range) {
        res.statusCode = 404
        res.end()
        return
      }
      if (req.method === 'PUT' && /\.lz_probe_/.test(req.url || '')) {
        res.statusCode = 201
        res.end()
        return
      }
      store.handler(req, res)
    })
    const client = makeClient(server.url)

    const probe = await client.testConnection()
    expect(probe.supportsMove).toBe(false)

    const before = server.records.length
    await client.commitManifestAtomic('zzz', (draft) => {
      draft.entries['妮可::B'] = entry('妮可::B', 'arch-b')
    })

    const manifestPuts = server.records
      .slice(before)
      .filter((record) => record.method === 'PUT' && record.url.includes('/zzz/manifest'))
      .map((record) => record.url)

    expect(manifestPuts).toEqual([
      '/LZManagerArchive/zzz/manifest.prev.json',
      '/LZManagerArchive/zzz/manifest.json'
    ])
    expect(JSON.parse(store.files.get('/LZManagerArchive/zzz/manifest.json')!).revision).toBe(3)
  })
})

describe('MOVE 提交的清单备份耐久性 (§6.3)', () => {
  const mainPath = '/LZManagerArchive/zzz/manifest.json'
  const prevPath = '/LZManagerArchive/zzz/manifest.prev.json'

  it('只在上一版备份确认写入后才 MOVE 主清单并释放提交锁', async () => {
    const initial = seedManifest({ '安比::A': entry('安比::A', 'arch-a') }, 3)
    const initialRaw = JSON.stringify(initial, null, 2)
    const store = createMemoryStore()
    store.files.set(mainPath, initialRaw)
    let releasePrev!: () => void
    const prevGate = new Promise<void>((resolve) => { releasePrev = resolve })
    let prevReached!: () => void
    const sawPrev = new Promise<void>((resolve) => { prevReached = resolve })
    let holdPrev = true
    const server = await startServer(async (req, res) => {
      if (holdPrev && req.method === 'PUT' && req.url === prevPath) {
        holdPrev = false
        prevReached()
        await prevGate
      }
      store.handler(req, res)
    })
    const client = makeClient(server.url, { supportsMove: true })
    let settled = false
    const commit = client.commitManifestAtomic('zzz', (draft) => {
      draft.entries['妮可::B'] = entry('妮可::B', 'arch-b')
    }).then((value) => {
      settled = true
      return value
    })

    await sawPrev
    try {
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(settled, '备份 PUT 未完成时提交不得宣告成功').toBe(false)
    } finally {
      releasePrev()
    }
    const merged = await commit
    expect(merged.revision).toBe(4)
    expect(store.files.get(prevPath)).toBe(initialRaw)
    const active = JSON.parse(store.files.get(mainPath)!)
    expect(active.revision).toBe(4)
    expect(Object.keys(active.entries).sort()).toEqual(['妮可::B', '安比::A'])
    expect(server.records.some((r) => r.method === 'MOVE')).toBe(true)
  })

  it('上一版备份写入失败时不 MOVE 主清单，远端保持原版本', async () => {
    const initial = seedManifest({ '安比::A': entry('安比::A', 'arch-a') }, 3)
    const initialRaw = JSON.stringify(initial, null, 2)
    const store = createMemoryStore()
    store.files.set(mainPath, initialRaw)
    const server = await startServer((req, res) => {
      if (req.method === 'PUT' && req.url === prevPath) {
        res.statusCode = 500
        res.end()
        return
      }
      store.handler(req, res)
    })
    const client = makeClient(server.url, { supportsMove: true })

    await expectCloudErrorAsync(
      () => client.commitManifestAtomic('zzz', (draft) => {
        draft.entries['妮可::B'] = entry('妮可::B', 'arch-b')
      }),
      'CLOUD_WEBDAV_HTTP_ERROR'
    )
    expect(store.files.get(mainPath)).toBe(initialRaw)
    expect(server.records.some((r) => r.method === 'MOVE')).toBe(false)
  })

  it.each([405, 501])('运行时 MOVE 返回 %s 时降级为直写主清单、清理临时文件，新建客户端提交也不再尝试 MOVE', async (moveStatus) => {
    const initial = seedManifest({ '安比::A': entry('安比::A', 'arch-a') }, 3)
    const initialRaw = JSON.stringify(initial, null, 2)
    const store = createMemoryStore()
    store.files.set(mainPath, initialRaw)
    const server = await startServer((req, res) => {
      if (req.method === 'MOVE') {
        res.statusCode = moveStatus
        res.end()
        return
      }
      store.handler(req, res)
    })
    // 与 main 相同：每次操作新建客户端，只共享按端点缓存的能力；回调必须把运行期降级写回共享缓存。
    const supportsMoveCache = new Map<string, boolean>([['endpoint', true]])
    const makeCachedClient = () => makeClient(server.url, {
      supportsMove: supportsMoveCache.get('endpoint') === true,
      onMoveUnsupported: () => supportsMoveCache.set('endpoint', false)
    })

    const merged = await makeCachedClient().commitManifestAtomic('zzz', (draft) => {
      draft.entries['妮可::B'] = entry('妮可::B', 'arch-b')
    })

    expect(merged.revision).toBe(4)
    expect(supportsMoveCache.get('endpoint')).toBe(false)
    expect(store.files.get(prevPath)).toBe(initialRaw)
    expect(Object.keys(JSON.parse(store.files.get(mainPath)!).entries).sort()).toEqual(['妮可::B', '安比::A'])
    expect([...store.files.keys()].filter((key) => key.includes('manifest.tmp.'))).toEqual([])
    expect(server.records.filter((r) => r.method === 'MOVE')).toHaveLength(1)
    expect(server.records.some((r) => r.method === 'PUT' && r.url === mainPath)).toBe(true)

    await makeCachedClient().commitManifestAtomic('zzz', (draft) => {
      draft.entries['妮可::C'] = entry('妮可::C', 'arch-c')
    })
    // 这次提交直接走 PUT：既不重复撞 runtime 的 MOVE 失败，也不留下新临时文件
    expect(server.records.filter((r) => r.method === 'MOVE')).toHaveLength(1)
    expect([...store.files.keys()].filter((key) => key.includes('manifest.tmp.'))).toEqual([])
    expect(JSON.parse(store.files.get(mainPath)!).revision).toBe(5)
  })

  it('MOVE 已在服务端生效但响应 503 丢失时，重试 404 后按主清单原文确认提交成功而非误报失败', async () => {
    const initial = seedManifest({ '安比::A': entry('安比::A', 'arch-a') }, 3)
    const initialRaw = JSON.stringify(initial, null, 2)
    const store = createMemoryStore()
    store.files.set(mainPath, initialRaw)
    let dropped = false
    const server = await startServer((req, res) => {
      if (!dropped && req.method === 'MOVE') {
        dropped = true
        const source = store.files.get(req.url)
        const destination = new URL(String(req.headers.destination)).pathname
        if (source !== undefined) {
          store.files.set(destination, source)
          store.files.delete(req.url)
        }
        res.statusCode = 503
        res.end()
        return
      }
      store.handler(req, res)
    })
    const client = makeClient(server.url, {
      supportsMove: true,
      retry: { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 10, maxTotalDelayMs: 100, jitterMs: 0, delayScale: 0 }
    })

    const merged = await client.commitManifestAtomic('zzz', (draft) => {
      draft.entries['妮可::B'] = entry('妮可::B', 'arch-b')
    })

    expect(merged.revision).toBe(4)
    expect(server.records.filter((r) => r.method === 'MOVE')).toHaveLength(2)
    expect(server.records.filter((r) => r.method === 'MOVE').map((r) => r.url)).toEqual([
      expect.stringContaining('/zzz/manifest.tmp.'),
      expect.stringContaining('/zzz/manifest.tmp.')
    ])
    // 没有降级覆盖；成功判定来自实际主清单与本次 payload 一致
    expect(server.records.some((r) => r.method === 'PUT' && r.url === mainPath)).toBe(false)
    expect(store.files.get(prevPath)).toBe(initialRaw)
    const active = JSON.parse(store.files.get(mainPath)!)
    expect(active.revision).toBe(4)
    expect(Object.keys(active.entries).sort()).toEqual(['妮可::B', '安比::A'])
    expect([...store.files.keys()].filter((key) => key.includes('manifest.tmp.'))).toEqual([])
  })

  it('MOVE 明确失败且主清单仍旧时保留错误，不把其它内容误认成自己的提交也不额外盲写', async () => {
    const initial = seedManifest({ '安比::A': entry('安比::A', 'arch-a') }, 3)
    const initialRaw = JSON.stringify(initial, null, 2)
    const store = createMemoryStore()
    store.files.set(mainPath, initialRaw)
    const server = await startServer((req, res) => {
      if (req.method === 'MOVE') {
        res.statusCode = 500
        res.end()
        return
      }
      store.handler(req, res)
    })
    const client = makeClient(server.url, { supportsMove: true })

    await expectCloudErrorAsync(
      () => client.commitManifestAtomic('zzz', (draft) => {
        draft.entries['妮可::B'] = entry('妮可::B', 'arch-b')
      }),
      'CLOUD_WEBDAV_HTTP_ERROR'
    )

    expect(store.files.get(mainPath)).toBe(initialRaw)
    expect(server.records.filter((r) => r.method === 'MOVE')).toHaveLength(1)
    expect(server.records.some((r) => r.method === 'PUT' && r.url === mainPath)).toBe(false)
    // 只有 405/501 才证明服务端不支持 MOVE；普通失败后下一次提交仍应继续走 MOVE，而不是永久降级
    await expectCloudErrorAsync(
      () => client.commitManifestAtomic('zzz', (draft) => {
        draft.entries['妮可::B'] = entry('妮可::B', 'arch-b')
      }),
      'CLOUD_WEBDAV_HTTP_ERROR'
    )
    expect(server.records.filter((r) => r.method === 'MOVE')).toHaveLength(2)
  })
})

describe('孤儿 blobs 差集清理 (T23)', () => {
  it('deletes only old unreferenced blobs and protects WAL and recent blobs', async () => {
    const now = Date.parse('2026-02-01T00:00:00.000Z')
    const old = now - 48 * 3600 * 1000
    const recent = now - 3600 * 1000
    const manifest = seedManifest({
      '安比::A': entry('安比::A', 'active-id'),
      '妮可::C': entry('妮可::C', 'deleted-id', { deleted: true, deletedAt: '2026-01-20T00:00:00.000Z' })
    }, 2)

    const deletedPaths: string[] = []
    const server = await startServer((req, res) => {
      if (req.method === 'GET' && req.url?.endsWith('/manifest.json')) {
        res.statusCode = 200
        res.end(JSON.stringify(manifest))
        return
      }
      if (req.method === 'PROPFIND') {
        res.statusCode = 207
        res.setHeader('Content-Type', 'application/xml; charset=utf-8')
        res.end(propfindXml([
          { href: `${server.url}/LZManagerArchive/zzz/blobs`, collection: true },
          { href: `${server.url}/LZManagerArchive/zzz/blobs/active-id.7z`, length: 10, mtime: old },
          { href: `${server.url}/LZManagerArchive/zzz/blobs/deleted-id.7z`, length: 20, mtime: old },
          { href: `${server.url}/LZManagerArchive/zzz/blobs/orphan-old.7z`, length: 30, mtime: old },
          { href: `${server.url}/LZManagerArchive/zzz/blobs/orphan-recent.7z`, length: 40, mtime: recent },
          { href: `${server.url}/LZManagerArchive/zzz/blobs/wal-id.7z`, length: 50, mtime: old }
        ]))
        return
      }
      if (req.method === 'DELETE') {
        deletedPaths.push(req.url || '')
        res.statusCode = 204
        res.end()
        return
      }
      res.statusCode = 404
      res.end()
    })

    const client = makeClient(server.url)
    const plan = await client.cleanupOrphanBlobs({
      gameId: 'zzz',
      dryRun: true,
      walArchiveIds: ['wal-id'],
      now
    })

    expect(plan.planId).toMatch(/^[0-9a-f]{64}$/)
    expect(plan.scannedCount).toBe(5)
    expect(plan.orphanCount).toBe(2)
    expect(plan.deletedCount).toBe(0)
    expect(plan.skippedRecentCount).toBe(1)
    expect(plan.freedBytes).toBe(50)
    expect(plan.errors).toEqual([])
    expect(deletedPaths).toEqual([])

    const result = await client.cleanupOrphanBlobs({
      gameId: 'zzz',
      dryRun: false,
      expectedPlanId: plan.planId,
      walArchiveIds: ['wal-id'],
      now
    })

    expect(result.planId).toBe(plan.planId)
    expect(result.scannedCount).toBe(5)
    expect(result.orphanCount).toBe(2)
    expect(result.deletedCount).toBe(2)
    expect(result.skippedRecentCount).toBe(1)
    expect(result.freedBytes).toBe(50)
    expect(result.errors).toEqual([])
    expect(deletedPaths.sort()).toEqual([
      '/LZManagerArchive/zzz/blobs/deleted-id.7z',
      '/LZManagerArchive/zzz/blobs/orphan-old.7z'
    ])
  })

  function mutableOrphanServer(options: {
    manifest: CloudManifestV1
    blobs: Array<{ name: string; length: number; mtime: number }>
    onDelete?: (name: string, blobs: Array<{ name: string; length: number; mtime: number }>) => void
    onGetManifest?: (getCount: number, manifest: CloudManifestV1) => void
  }) {
    const deleted: string[] = []
    const getCounts = { manifest: 0 }
    let serverUrl = ''
    return startServer(async (req, res) => {
      if (req.method === 'GET' && req.url?.endsWith('/manifest.json')) {
        getCounts.manifest += 1
        options.onGetManifest?.(getCounts.manifest, options.manifest)
        res.statusCode = 200
        res.end(JSON.stringify(options.manifest))
        return
      }
      if (req.method === 'PROPFIND') {
        res.statusCode = 207
        res.setHeader('Content-Type', 'application/xml; charset=utf-8')
        res.end(propfindXml([
          { href: `${serverUrl}/LZManagerArchive/zzz/blobs`, collection: true },
          ...options.blobs.map((blob) => ({
            href: `${serverUrl}/LZManagerArchive/zzz/blobs/${blob.name}`,
            length: blob.length,
            mtime: blob.mtime
          }))
        ]))
        return
      }
      if (req.method === 'DELETE') {
        const name = (req.url || '').split('/').pop() || ''
        deleted.push(name)
        res.statusCode = 204
        res.end()
        options.onDelete?.(name, options.blobs)
        return
      }
      res.statusCode = 404
      res.end()
    }).then((server) => {
      serverUrl = server.url
      return { server, deleted, getCounts }
    })
  }

  async function caughtCloudError(fn: () => Promise<unknown>): Promise<any> {
    try {
      await fn()
    } catch (err: any) {
      expect(err).toBeInstanceOf(CloudWebDavError)
      return err
    }
    throw new Error('预期抛出 CloudWebDavError，但调用成功')
  }

  it('未携带确认快照的破坏性清理一律拒绝，不发送 DELETE', async () => {
    const now = Date.parse('2026-02-01T00:00:00.000Z')
    const { server, deleted } = await mutableOrphanServer({
      manifest: seedManifest({}),
      blobs: [{ name: 'old-unreferenced.7z', length: 30, mtime: now - 48 * 3600 * 1000 }]
    })
    try {
      await expectCloudErrorAsync(
        () => makeClient(server.url).cleanupOrphanBlobs({ gameId: 'zzz', now }),
        'CLOUD_CLEANUP_PLAN_STALE'
      )
      expect(deleted).toEqual([])
    } finally {
      await server.close()
    }
  })

  it('忽略保护期扫描后新增未引用上传，确认过的旧计划失效且一个都不删', async () => {
    const now = Date.parse('2026-02-01T00:00:00.000Z')
    const blobs = [{ name: 'planned-old.7z', length: 30, mtime: now - 48 * 3600 * 1000 }]
    const { server, deleted } = await mutableOrphanServer({ manifest: seedManifest({}), blobs })
    try {
      const client = makeClient(server.url)
      const plan = await client.cleanupOrphanBlobs({
        gameId: 'zzz', dryRun: true, ignoreGraceWindow: true, now
      })
      expect(plan.orphanCount).toBe(1)
      expect(plan.freedBytes).toBe(30)
      // 模拟确认期间另一台设备刚开始上传：blob 已出现但尚未写入清单
      blobs.push({ name: 'just-uploaded.7z', length: 77, mtime: now - 1000 })
      await expectCloudErrorAsync(
        () => client.cleanupOrphanBlobs({
          gameId: 'zzz', dryRun: false, ignoreGraceWindow: true, expectedPlanId: plan.planId, now
        }),
        'CLOUD_CLEANUP_PLAN_STALE'
      )
      expect(deleted).toEqual([])
      expect(blobs.map((blob) => blob.name)).toEqual(['planned-old.7z', 'just-uploaded.7z'])
    } finally {
      await server.close()
    }
  })

  it('确认后删除期间才出现的新上传不在计划内，只删除已确认候选', async () => {
    const now = Date.parse('2026-02-01T00:00:00.000Z')
    const blobs = [{ name: 'planned-old-1.7z', length: 30, mtime: now - 48 * 3600 * 1000 }]
    const { server, deleted } = await mutableOrphanServer({
      manifest: seedManifest({}),
      blobs,
      onDelete: (name, current) => {
        if (name === 'planned-old-1.7z') {
          current.push({ name: 'arriving-during-delete.7z', length: 99, mtime: now - 500 })
        }
      }
    })
    try {
      const client = makeClient(server.url)
      const plan = await client.cleanupOrphanBlobs({
        gameId: 'zzz', dryRun: true, ignoreGraceWindow: true, now
      })
      expect(plan.orphanCount).toBe(1)
      const result = await client.cleanupOrphanBlobs({
        gameId: 'zzz', dryRun: false, ignoreGraceWindow: true, expectedPlanId: plan.planId, now
      })
      expect(result.deletedCount).toBe(1)
      expect(result.errors).toEqual([])
      expect(deleted).toEqual(['planned-old-1.7z'])
      expect(blobs.map((blob) => blob.name)).toEqual(['planned-old-1.7z', 'arriving-during-delete.7z'])
    } finally {
      await server.close()
    }
  })

  it('确认后候选被 WAL 保护时计划失效，不删除已受保护的归档包', async () => {
    const now = Date.parse('2026-02-01T00:00:00.000Z')
    const { server, deleted } = await mutableOrphanServer({
      manifest: seedManifest({}),
      blobs: [{ name: 'planned-id.7z', length: 30, mtime: now - 48 * 3600 * 1000 }]
    })
    try {
      const client = makeClient(server.url)
      const plan = await client.cleanupOrphanBlobs({ gameId: 'zzz', dryRun: true, now })
      expect(plan.orphanCount).toBe(1)
      await expectCloudErrorAsync(
        () => client.cleanupOrphanBlobs({
          gameId: 'zzz', dryRun: false, expectedPlanId: plan.planId, walArchiveIds: ['planned-id'], now
        }),
        'CLOUD_CLEANUP_PLAN_STALE'
      )
      expect(deleted).toEqual([])
    } finally {
      await server.close()
    }
  })

  it('dryRun 后远端清单被其它设备更新，即使候选集合相同，旧确认也失效且不发送 DELETE', async () => {
    const now = Date.parse('2026-02-01T00:00:00.000Z')
    const { server, deleted } = await mutableOrphanServer({
      manifest: seedManifest({}, 1),
      blobs: [{ name: 'planned-id.7z', length: 30, mtime: now - 48 * 3600 * 1000 }],
      onGetManifest: (getCount, manifest) => {
        // 第 1 次是用户确认的 dryRun，第 2 次是破坏性清理的初始快照：另一设备已提交无关条目
        if (getCount === 2) {
          manifest.entries['安比::Other'] = entry('安比::Other', 'other-id')
          manifest.revision += 1
        }
      }
    })
    try {
      const client = makeClient(server.url)
      const plan = await client.cleanupOrphanBlobs({ gameId: 'zzz', dryRun: true, now })
      expect(plan.orphanCount).toBe(1)
      const err = await caughtCloudError(() => client.cleanupOrphanBlobs({
        gameId: 'zzz', dryRun: false, expectedPlanId: plan.planId, now
      }))
      expect(err.code).toBe('CLOUD_CLEANUP_PLAN_STALE')
      expect(err.details).toBeUndefined()
      expect(deleted).toEqual([])
    } finally {
      await server.close()
    }
  })

  it('破坏性初始快照读完后候选被其它设备秒归档引用，首个 DELETE 前发现并零删除', async () => {
    const now = Date.parse('2026-02-01T00:00:00.000Z')
    const { server, deleted } = await mutableOrphanServer({
      manifest: seedManifest({}, 1),
      blobs: [{ name: 'reused-head.7z', length: 30, mtime: now - 48 * 3600 * 1000 }],
      onGetManifest: (getCount, manifest) => {
        // dryRun、破坏性初始读取时清单仍无引用；初始读取之后另一设备复用该 blob 提交秒归档
        if (getCount === 3) {
          manifest.entries['安比::Reused'] = entry('安比::Reused', 'reused-head')
          manifest.revision += 1
          manifest.updatedAt = '2026-02-01T00:00:01.000Z'
        }
      }
    })
    try {
      const client = makeClient(server.url)
      const plan = await client.cleanupOrphanBlobs({ gameId: 'zzz', dryRun: true, now })
      expect(plan.orphanCount).toBe(1)
      const err = await caughtCloudError(() => client.cleanupOrphanBlobs({
        gameId: 'zzz', dryRun: false, expectedPlanId: plan.planId, now
      }))
      expect(err.code).toBe('CLOUD_CLEANUP_PLAN_STALE')
      expect(err.details).toBeUndefined()
      expect(deleted).toEqual([])
    } finally {
      await server.close()
    }
  })

  it('删除首个候选后清单被另一设备引用下一个候选：立即停止，只报告已成功删除的数量', async () => {
    const now = Date.parse('2026-02-01T00:00:00.000Z')
    const manifest = seedManifest({}, 1)
    const { server, deleted } = await mutableOrphanServer({
      manifest,
      blobs: [
        { name: 'planned-a.7z', length: 30, mtime: now - 48 * 3600 * 1000 },
        { name: 'planned-b.7z', length: 70, mtime: now - 48 * 3600 * 1000 }
      ],
      onDelete: (name) => {
        if (name === 'planned-a.7z') {
          // 服务器刚完成 A 的 DELETE，另一设备随即提交引用 B 的清单
          manifest.entries['安比::BecameLive'] = entry('安比::BecameLive', 'planned-b')
          manifest.revision += 1
          manifest.updatedAt = '2026-02-01T00:00:02.000Z'
        }
      }
    })
    try {
      const client = makeClient(server.url)
      const plan = await client.cleanupOrphanBlobs({ gameId: 'zzz', dryRun: true, now })
      expect(plan.orphanCount).toBe(2)
      const err = await caughtCloudError(() => client.cleanupOrphanBlobs({
        gameId: 'zzz', dryRun: false, expectedPlanId: plan.planId, now
      }))
      expect(err.code).toBe('CLOUD_CLEANUP_PLAN_STALE')
      expect(err.details).toEqual({ deletedCount: 1, freedBytes: 30 })
      expect(err.message).toContain('已删除 1 个')
      expect(err.message).not.toContain('未删除任何')
      expect(deleted).toEqual(['planned-a.7z'])
    } finally {
      await server.close()
    }
  })

  it('首个 DELETE 后动态 WAL/骨架保护集合新增下一个候选：停止后续删除并报告已删除数', async () => {
    const now = Date.parse('2026-02-01T00:00:00.000Z')
    const protectedIds = new Set<string>()
    const { server, deleted } = await mutableOrphanServer({
      manifest: seedManifest({}, 1),
      blobs: [
        { name: 'planned-a.7z', length: 30, mtime: now - 48 * 3600 * 1000 },
        { name: 'planned-b.7z', length: 70, mtime: now - 48 * 3600 * 1000 }
      ],
      onDelete: (name) => {
        if (name === 'planned-a.7z') protectedIds.add('planned-b')
      }
    })
    try {
      const client = makeClient(server.url)
      const getProtectedArchiveIds = () => [...protectedIds]
      const plan = await client.cleanupOrphanBlobs({
        gameId: 'zzz', dryRun: true, now, getProtectedArchiveIds
      })
      expect(plan.orphanCount).toBe(2)
      const err = await caughtCloudError(() => client.cleanupOrphanBlobs({
        gameId: 'zzz', dryRun: false, expectedPlanId: plan.planId, now, getProtectedArchiveIds
      }))
      expect(err.code).toBe('CLOUD_CLEANUP_PLAN_STALE')
      expect(err.details).toEqual({ deletedCount: 1, freedBytes: 30 })
      expect(deleted).toEqual(['planned-a.7z'])
    } finally {
      await server.close()
    }
  })

  it('首个 DELETE 后动态保护扫描抛错：停止并保留部分删除进度，供界面如实提示', async () => {
    const now = Date.parse('2026-02-01T00:00:00.000Z')
    let failProtectionRead = false
    const { server, deleted } = await mutableOrphanServer({
      manifest: seedManifest({}, 1),
      blobs: [
        { name: 'planned-a.7z', length: 30, mtime: now - 48 * 3600 * 1000 },
        { name: 'planned-b.7z', length: 70, mtime: now - 48 * 3600 * 1000 }
      ],
      onDelete: (name) => {
        if (name === 'planned-a.7z') failProtectionRead = true
      }
    })
    try {
      const client = makeClient(server.url)
      const getProtectedArchiveIds = () => {
        if (failProtectionRead) throw new Error('local protection state unreadable')
        return []
      }
      const plan = await client.cleanupOrphanBlobs({
        gameId: 'zzz', dryRun: true, now, getProtectedArchiveIds
      })
      expect(plan.orphanCount).toBe(2)
      const err = await caughtCloudError(() => client.cleanupOrphanBlobs({
        gameId: 'zzz', dryRun: false, expectedPlanId: plan.planId, now, getProtectedArchiveIds
      }))
      expect(err.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
      expect(err.details).toEqual({ deletedCount: 1, freedBytes: 30 })
      expect(err.message).toContain('已删除 1 个归档包')
      expect(err.message).toContain('后续复核失败')
      expect(err.message).not.toContain('local protection state unreadable')
      expect(deleted).toEqual(['planned-a.7z'])
    } finally {
      await server.close()
    }
  })

  it('aborts without touching blobs when the manifest is corrupt', async () => {
    const server = await startServer((req, res) => {
      if (req.method === 'GET') {
        res.statusCode = 200
        res.end('{broken')
        return
      }
      if (req.method === 'PROPFIND') {
        res.statusCode = 207
        res.end(propfindXml([]))
        return
      }
      res.statusCode = 405
      res.end()
    })

    await expectCloudErrorAsync(
      () => makeClient(server.url).cleanupOrphanBlobs({
        gameId: 'zzz',
        expectedPlanId: 'a'.repeat(64)
      }),
      'CLOUD_MANIFEST_CORRUPTED'
    )
    expect(server.records.some((record) => record.method === 'DELETE')).toBe(false)
  })
})

describe('sleepWithSignal 边界与分段定时器', () => {
  const MAX_TIMER_DELAY_MS = 2_147_483_647

  it('非有限时长以 RangeError 拒绝且不建定时器；有限 <=0 立即完成且不建定时器', async () => {
    vi.useFakeTimers()
    try {
      for (const invalid of [NaN, Infinity, -Infinity]) {
        await expect(sleepWithSignal(invalid)).rejects.toBeInstanceOf(RangeError)
      }
      await expect(sleepWithSignal(0)).resolves.toBeUndefined()
      await expect(sleepWithSignal(-1)).resolves.toBeUndefined()
      await expect(sleepWithSignal(-Number.MAX_VALUE)).resolves.toBeUndefined()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('已中止 signal 优先于非法或非正时长，返回 AbortError 且不建定时器', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      controller.abort()
      for (const ms of [NaN, Infinity, -Infinity, 0, -5, 100]) {
        const err = await sleepWithSignal(ms, controller.signal, '下载已取消').then(() => null, (e) => e)
        expect(err?.name).toBe('AbortError')
        expect(err?.message).toBe('下载已取消')
      }
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('超过 32 位上限的有限时长按 MAX_TIMER_DELAY_MS 分段，完成后清理监听与定时器', async () => {
    vi.useFakeTimers()
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const controller = new AbortController()
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener')
    try {
      let resolved = false
      const pending = sleepWithSignal(MAX_TIMER_DELAY_MS + 1000, controller.signal).then(() => {
        resolved = true
      })
      expect(timeoutSpy).toHaveBeenCalledTimes(1)
      expect(timeoutSpy.mock.calls[0][1]).toBe(MAX_TIMER_DELAY_MS)
      expect(vi.getTimerCount()).toBe(1)

      await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS - 1)
      expect(resolved).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(resolved).toBe(false)
      expect(timeoutSpy).toHaveBeenCalledTimes(2)
      expect(timeoutSpy.mock.calls[1][1]).toBe(1000)

      await vi.advanceTimersByTimeAsync(999)
      expect(resolved).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await pending
      expect(resolved).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
      expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function))
    } finally {
      removeSpy.mockRestore()
      timeoutSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('分段等待中 abort 立即以 AbortError 拒绝并清理当前定时器', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const pending = sleepWithSignal(MAX_TIMER_DELAY_MS * 2 + 5000, controller.signal, '上传已取消')
      expect(vi.getTimerCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS)
      expect(vi.getTimerCount()).toBe(1)
      const outcome = pending.then(() => null, (err) => err)
      controller.abort()
      const err = await outcome
      expect(err?.name).toBe('AbortError')
      expect(err?.message).toBe('上传已取消')
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS * 2)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('HTTP 429/503 有界重试与 Retry-After（§6.2）', () => {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

  it('parseRetryAfterMs 解析秒数与三种 HTTP-date 语法，非法值返回 null 供指数退避兜底', () => {
    const now = Date.UTC(2026, 0, 1, 0, 0, 0)
    expect(parseRetryAfterMs('2')).toBe(2000)
    expect(parseRetryAfterMs(' 0 ')).toBe(0)
    expect(parseRetryAfterMs(['3', '9'])).toBe(3000)
    // IMF-fixdate
    expect(parseRetryAfterMs('Thu, 01 Jan 2026 00:00:02 GMT', now)).toBe(2000)
    expect(parseRetryAfterMs(new Date(now - 5000).toUTCString(), now)).toBe(0)
    // obs-date：RFC 850 两位年份（超过当前年份 50 年以上按上个世纪）与 asctime（日可空格补齐）
    expect(parseRetryAfterMs('Thursday, 01-Jan-26 00:00:02 GMT', now)).toBe(2000)
    expect(parseRetryAfterMs('Sunday, 06-Nov-94 08:49:37 GMT', now)).toBe(0)
    expect(parseRetryAfterMs('Thu Jan  1 00:00:02 2026', now)).toBe(2000)
    expect(parseRetryAfterMs('Thu Jan 01 00:00:02 2026', now)).toBe(2000)
    for (const bad of [
      undefined, null, '', '   ', 'abc', '-1', '1.5', '+5', 'Infinity',
      // 非 HTTP-date 的宽松写法：V8 的 Date.parse 会接受它们，这里必须拒绝并回退指数退避
      '2026-01-01', '2026-12-31', '1 Jan 2027', '1, 2', '01/02/2026',
      // 语法或日期非法
      'Thu, 01 Jan 2026 00:00:02 UTC', 'Thu, 32 Jan 2026 00:00:00 GMT',
      'Thu, 01 Jan 2026 24:00:00 GMT', 'Thu, 31 Feb 2026 00:00:00 GMT',
      'Wed, 99 Xxx 2026 99:99:99 GMT'
    ]) {
      expect(parseRetryAfterMs(bad as any, now), `应拒绝 ${String(bad)}`).toBeNull()
    }
    expect(parseRetryAfterMs([] as any, now)).toBeNull()
    // 超长纯数字不能退回指数退避继续打，按无限等待交给调用方直接失败
    expect(parseRetryAfterMs('9'.repeat(400))).toBe(Infinity)
  })

  it('parseRetryAfterMs 拒绝与 UTC 真实星期不符的三种 HTTP-date 语法', () => {
    const now = Date.UTC(2026, 0, 1, 0, 0, 0)
    // 2026-01-01 真实星期是周四：三种格式里换成周三都必须返回 null 以回退指数退避
    expect(parseRetryAfterMs('Thu, 01 Jan 2026 00:00:02 GMT', now)).toBe(2000)
    expect(parseRetryAfterMs('Wed, 01 Jan 2026 00:00:02 GMT', now)).toBeNull()
    expect(parseRetryAfterMs('Thursday, 01-Jan-26 00:00:02 GMT', now)).toBe(2000)
    expect(parseRetryAfterMs('Wednesday, 01-Jan-26 00:00:02 GMT', now)).toBeNull()
    expect(parseRetryAfterMs('Thu Jan  1 00:00:02 2026', now)).toBe(2000)
    expect(parseRetryAfterMs('Wed Jan  1 00:00:02 2026', now)).toBeNull()
  })

  it('parseRetryAfterMs 拒绝 second==60、0000/0099 年份并接受合法的 0100 年', () => {
    const now = Date.UTC(2026, 0, 1, 0, 0, 0)
    for (const bad of [
      // 闰秒写法不是合法 HTTP-date（含题面不带逗号的写法与三种合法语法形态）
      'Thu 01 Jan 2026 00:00:60 GMT',
      'Thu 31 Dec 2026 23:59:60 GMT',
      'Thu, 01 Jan 2026 00:00:60 GMT',
      'Thu, 31 Dec 2026 23:59:60 GMT',
      'Thursday, 01-Jan-26 00:00:60 GMT',
      'Thu Jan  1 00:00:60 2026'
    ]) {
      expect(parseRetryAfterMs(bad, now), `应拒绝 ${bad}`).toBeNull()
    }

    const dayNamesShort = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    // 用 setUTCFullYear 计算 0000/0099 的真实星期；Date.UTC 会把 0..99 映射到 1900..1999
    const trueUtcWeekday = (year: number): string => {
      const date = new Date(0)
      date.setUTCFullYear(year, 0, 1)
      date.setUTCHours(0, 0, 0, 0)
      return dayNamesShort[date.getUTCDay()]
    }
    for (const year of [0, 99]) {
      const weekday = trueUtcWeekday(year)
      const yyyy = String(year).padStart(4, '0')
      // IMF-fixdate 与 asctime 语法都能写出四位年 0000/0099，但必须被年份下限 100 拒绝
      expect(parseRetryAfterMs(`${weekday}, 01 Jan ${yyyy} 00:00:00 GMT`, now)).toBeNull()
      expect(parseRetryAfterMs(`${weekday} Jan  1 00:00:00 ${yyyy}`, now)).toBeNull()
    }

    // 0100 年 1 月 1 日真实星期为周五：匹配星期时按真实 UTC 毫秒生效，不被映射成 2000 年
    const year100 = Date.UTC(100, 0, 1, 0, 0, 0)
    const baseBeforeYear100 = year100 - 3000
    expect(trueUtcWeekday(100)).toBe('Fri')
    expect(parseRetryAfterMs('Fri, 01 Jan 0100 00:00:00 GMT', baseBeforeYear100)).toBe(3000)
    expect(parseRetryAfterMs('Fri Jan  1 00:00:00 0100', baseBeforeYear100)).toBe(3000)
    expect(parseRetryAfterMs('Thu, 01 Jan 0100 00:00:00 GMT', baseBeforeYear100)).toBeNull()
  })

  it('429 + Retry-After 秒数：真实等待后再发第二次请求并成功', async () => {
    let hits = 0
    const server = await startRawServer((_req, res) => {
      hits += 1
      if (hits === 1) {
        res.statusCode = 429
        res.setHeader('Retry-After', '2')
        res.end('slow down')
        return
      }
      res.statusCode = 200
      res.end('recovered')
    })
    const startedAt = Date.now()
    const text = await makeClient(server.url).getTextOrNull('zzz/manifest.json')
    const elapsed = Date.now() - startedAt
    expect(text).toBe('recovered')
    expect(server.records.length).toBe(2)
    expect(elapsed).toBeGreaterThanOrEqual(1900)
    expect(elapsed).toBeLessThan(6000)
  }, 10_000)

  it('429 + HTTP-date：按注入时钟换算等待时长（delayScale 只缩放实际 sleep）', async () => {
    const fixedNow = Date.UTC(2026, 0, 1, 0, 0, 0)
    const retryAt = new Date(fixedNow + 4000).toUTCString()
    let hits = 0
    const server = await startRawServer((_req, res) => {
      hits += 1
      if (hits === 1) {
        res.statusCode = 429
        res.setHeader('Retry-After', retryAt)
        res.end()
        return
      }
      res.statusCode = 200
      res.end('date-ok')
    })
    const startedAt = Date.now()
    const text = await makeClient(server.url, {
      // baseDelayMs 调小仅用于放大判别：若忽略 HTTP-date 退回指数退避只会等 100×0.05=5ms
      retry: { now: () => fixedNow, baseDelayMs: 100, delayScale: 0.05, jitterMs: 0 }
    }).getTextOrNull('zzz/manifest.json')
    const elapsed = Date.now() - startedAt
    expect(text).toBe('date-ok')
    expect(server.records.length).toBe(2)
    // 4000ms × 0.05 = 200ms；未缩放会等 4000ms，忽略 header 回退退避只等约 5ms
    expect(elapsed).toBeGreaterThanOrEqual(120)
    expect(elapsed).toBeLessThan(1500)
  })

  it('503 且无 Retry-After：默认基数按 1s→2s→4s→8s 指数退避（缩放后逐段约 100/200/400/800ms），耗尽后有界失败', async () => {
    const arrivals: number[] = []
    const server = await startRawServer((_req, res) => {
      arrivals.push(Date.now())
      res.statusCode = 503
      res.end('unavailable')
    })
    const err = await makeClient(server.url, {
      // 不传 baseDelayMs：验证默认基数 1000ms；delayScale 只把 1s/2s/4s/8s 压到 100/200/400/800ms。
      // 放大最小间隔以便在 Windows 约 15ms 计时粒度下仍有足够余量区分错误退避倍率。
      retry: { jitterMs: 0, delayScale: 0.1 }
    }).getTextOrNull('zzz/manifest.json').then(() => null, (e) => e)

    expect(err).toBeInstanceOf(CloudWebDavError)
    expect(err.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(err.message).toContain('HTTP 503')
    expect(err.message).toContain('服务暂不可用')
    expect(err.message).toContain('已重试 4 次')
    expect(server.records.length).toBe(5)
    expect(arrivals.length).toBe(5)
    const gaps = arrivals.slice(1).map((t, i) => t - arrivals[i])
    // 下界锁定 2 倍增长（1.5 倍退避的 150/225/337ms 会跌破后段下界，常数/线性同样跌破），
    // 上界与总时长留足 CI 调度抖动余量，同时拒绝未缩放（4s/8s 段）或放大 1.5～2 倍的错误实现
    const expected = [100, 200, 400, 800]
    const lower = [75, 150, 310, 620]
    const upper = [350, 550, 950, 1750]
    for (let i = 0; i < expected.length; i += 1) {
      expect(gaps[i], `第 ${i + 1} 次退避间隔应约为 ${expected[i]}ms，实测 ${gaps[i]}ms`).toBeGreaterThanOrEqual(lower[i])
      expect(gaps[i], `第 ${i + 1} 次退避间隔应约为 ${expected[i]}ms，实测 ${gaps[i]}ms`).toBeLessThanOrEqual(upper[i])
    }
    const total = gaps.reduce((sum, gap) => sum + gap, 0)
    expect(total).toBeGreaterThanOrEqual(1300)
    expect(total).toBeLessThan(2150)
  })

  it('无 Retry-After 时默认叠加 0..250ms 抖动：random≈1 时原始退避多等约 250ms', async () => {
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.999)
    let hits = 0
    const server = await startRawServer((_req, res) => {
      hits += 1
      if (hits === 1) {
        res.statusCode = 503
        res.end('unavailable')
        return
      }
      res.statusCode = 200
      res.end('ok')
    })
    try {
      const startedAt = Date.now()
      // 默认 jitterMs=250：floor(0.999×251)=250；baseDelayMs=50 → 应等约 300ms。
      // 若漏掉默认 250ms 抖动只等 50ms，两者差距足够大，不受调度抖动影响。
      const text = await makeClient(server.url, { retry: { baseDelayMs: 50, delayScale: 1 } }).getTextOrNull('x')
      const elapsed = Date.now() - startedAt
      expect(text).toBe('ok')
      expect(hits).toBe(2)
      expect(randomSpy).toHaveBeenCalled()
      expect(elapsed).toBeGreaterThanOrEqual(220)
      expect(elapsed).toBeLessThan(1200)
    } finally {
      randomSpy.mockRestore()
    }
  })

  it('连续 429 超过 maxRetries 有界失败：请求次数 = 1 + maxRetries，文案不回显地址或凭据', async () => {
    const server = await startRawServer((_req, res) => {
      res.statusCode = 429
      res.setHeader('Retry-After', '0')
      res.end()
    })
    const err = await makeClient(server.url, {
      username: 'alice',
      getPassword: () => 'super-secret-password',
      retry: { maxRetries: 2 }
    }).getTextOrNull('zzz/manifest.json').then(() => null, (e) => e)

    expect(err).toBeInstanceOf(CloudWebDavError)
    expect(err.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(err.message).toContain('HTTP 429')
    expect(err.message).toContain('服务端限流')
    expect(err.message).toContain('已重试 2 次')
    expect(err.message).not.toContain('127.0.0.1')
    expect(err.message).not.toContain('alice')
    expect(err.message).not.toContain('super-secret-password')
    expect(server.records.length).toBe(3)
  })

  it('Retry-After 超过单次等待上限：直接失败，不发第二次请求也不空等', async () => {
    const server = await startRawServer((_req, res) => {
      res.statusCode = 429
      res.setHeader('Retry-After', '3600')
      res.end()
    })
    const startedAt = Date.now()
    const err = await makeClient(server.url, {
      retry: { jitterMs: 0 }
    }).getTextOrNull('zzz/manifest.json').then(() => null, (e) => e)
    const elapsed = Date.now() - startedAt
    expect(err).toBeInstanceOf(CloudWebDavError)
    expect(err.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(err.message).toContain('HTTP 429')
    expect(err.message).toContain('单次上限')
    expect(err.message).not.toContain('3600')
    expect(server.records.length).toBe(1)
    expect(elapsed).toBeLessThan(2000)
  })

  it('Retry-After 超长纯数字仍按单次上限直接失败，不等同退避也不挂起', async () => {
    const server = await startRawServer((_req, res) => {
      res.statusCode = 429
      res.setHeader('Retry-After', '9'.repeat(400))
      res.end()
    })
    const startedAt = Date.now()
    const err = await makeClient(server.url, {
      retry: { jitterMs: 0, delayScale: 0 }
    }).getTextOrNull('zzz/manifest.json').then(() => null, (e) => e)
    const elapsed = Date.now() - startedAt
    expect(err).toBeInstanceOf(CloudWebDavError)
    expect(err.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(err.message).toContain('HTTP 429')
    expect(err.message).toContain('单次上限')
    expect(err.message).not.toContain('999')
    expect(server.records.length).toBe(1)
    expect(elapsed).toBeLessThan(2000)
  })

  it('缩放后的等待时长溢出为 Infinity 时快速走安全错误路径，不挂起也不回显原始数据', async () => {
    const server = await startRawServer((_req, res) => {
      res.statusCode = 429
      res.setHeader('Retry-After', '1')
      res.end()
    })
    const startedAt = Date.now()
    const err = await makeClient(server.url, {
      username: 'alice',
      getPassword: () => 'super-secret-password',
      // 1000ms × Number.MAX_VALUE = Infinity；预算检查仍按未缩放的 1000ms 通过
      retry: { maxRetries: 1, delayScale: Number.MAX_VALUE, jitterMs: 0 }
    }).getTextOrNull('zzz/manifest.json').then(() => null, (e) => e)
    const elapsed = Date.now() - startedAt

    expect(err).toBeInstanceOf(CloudWebDavError)
    expect(err.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(err.message).toContain('HTTP 429')
    expect(err.message).toContain('服务端限流')
    expect(err.message).toContain('重试等待时长无效')
    expect(err.message).not.toContain('127.0.0.1')
    expect(err.message).not.toContain('alice')
    expect(err.message).not.toContain('super-secret-password')
    expect(server.records.length).toBe(1)
    expect(elapsed).toBeLessThan(2000)
  }, 5000)

  it('无 Retry-After 的指数退避缩放溢出同样快速失败且只请求一次', async () => {
    const server = await startRawServer((_req, res) => {
      res.statusCode = 503
      res.end('unavailable')
    })
    const startedAt = Date.now()
    const err = await makeClient(server.url, {
      retry: { maxRetries: 1, delayScale: Number.MAX_VALUE, jitterMs: 0 }
    }).getTextOrNull('zzz/manifest.json').then(() => null, (e) => e)
    const elapsed = Date.now() - startedAt

    expect(err).toBeInstanceOf(CloudWebDavError)
    expect(err.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(err.message).toContain('HTTP 503')
    expect(err.message).toContain('重试等待时长无效')
    expect(server.records.length).toBe(1)
    expect(elapsed).toBeLessThan(2000)
  }, 5000)

  it('Retry-After 在单次上限内但会让累计等待超出总预算：到预算前停止，不空等也不继续打', async () => {
    const server = await startRawServer((_req, res) => {
      res.statusCode = 429
      res.setHeader('Retry-After', '2')
      res.end()
    })
    const err = await makeClient(server.url, {
      retry: { delayScale: 0, jitterMs: 0, maxTotalDelayMs: 3000 }
    }).getTextOrNull('zzz/manifest.json').then(() => null, (e) => e)

    // 第 1 次 2000ms 计入预算后重试；第 2 次再来 2000ms 会使累计 4000ms > 3000ms，直接失败
    expect(err).toBeInstanceOf(CloudWebDavError)
    expect(err.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(err.message).toContain('HTTP 429')
    expect(err.message).toContain('总预算')
    expect(server.records.length).toBe(2)
  })

  it('流式 putFile 遇提前 429：销毁半截请求并重开限速流，远端 SHA-256 与源一致', async () => {
    const payload = randomBytes(256 * 1024)
    const expectedSha = createHash('sha256').update(payload).digest('hex')
    const dir = tempDir('lz-retry-stream-')
    const localFile = path.join(dir, 'blob.bin')
    fs.writeFileSync(localFile, payload)
    let putAttempts = 0
    let firstSocketClosed = false
    let firstSocketEnded = false
    let firstSocketError = false
    let completeAtResponse: boolean | null = null
    let remoteSha = ''
    let remoteBytes = 0
    const progress: number[] = []
    const server = await startRawServer((req, res) => {
      if (req.method !== 'PUT') {
        res.statusCode = 201
        res.end()
        return
      }
      putAttempts += 1
      if (putAttempts === 1) {
        // 不读请求体，收到请求头就回 429：此时限速流远未发完，走 finish() 的半截请求清理分支
        const firstSocket = req.socket
        firstSocket.on('close', () => { firstSocketClosed = true })
        firstSocket.on('end', () => { firstSocketEnded = true })
        firstSocket.on('error', () => { firstSocketError = true })
        completeAtResponse = req.complete
        res.statusCode = 429
        res.setHeader('Retry-After', '1')
        res.end('too many uploads')
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        remoteBytes = body.length
        remoteSha = createHash('sha256').update(body).digest('hex')
        res.statusCode = 201
        res.end()
      })
    })

    const client = makeClient(server.url, {
      uploadLimitKBps: 512,
      retry: { delayScale: 0.02, jitterMs: 0 }
    })
    await client.putFile('zzz/blobs/big.7z', localFile, {
      onProgress: (bytes) => progress.push(bytes)
    })

    expect(putAttempts).toBe(2)
    expect(remoteBytes).toBe(payload.length)
    expect(remoteSha).toBe(expectedSha)
    expect(progress[progress.length - 1]).toBe(payload.length)
    const deadline = Date.now() + 1000
    while (!firstSocketClosed && Date.now() < deadline) await sleep(10)
    expect(completeAtResponse, '服务端回 429 时请求体应尚未收完').toBe(false)
    expect(
      firstSocketClosed,
      `首次被 429 中断的连接应被客户端销毁而不是半开残留: socketClosed=${firstSocketClosed} ended=${firstSocketEnded} error=${firstSocketError}`
    ).toBe(true)
  }, 10_000)

  it('downloadFile 遇 503：指数退避重试成功且目录里只有完整目标文件、无 .part 残留', async () => {
    const payload = randomBytes(300 * 1024)
    let getHits = 0
    const server = await startRawServer((req, res) => {
      if (req.method !== 'GET') {
        res.statusCode = 201
        res.end()
        return
      }
      getHits += 1
      if (getHits === 1) {
        res.statusCode = 503
        res.end('busy')
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Length', String(payload.length))
      res.end(payload)
    })
    const dir = tempDir('lz-retry-download-')
    const target = path.join(dir, 'restored.7z')
    const progress: number[] = []
    await makeClient(server.url, { retry: { baseDelayMs: 5, jitterMs: 0 } }).downloadFile(
      'zzz/blobs/a.7z',
      target,
      (bytes) => progress.push(bytes)
    )

    expect(getHits).toBe(2)
    expect(fs.readFileSync(target).equals(payload)).toBe(true)
    expect(fs.readdirSync(dir)).toEqual(['restored.7z'])
    expect(progress[progress.length - 1]).toBe(payload.length)
  })

  /** 源地址先 429 再 302，目标地址首次也 429：用于验证重定向链共享同一份重试额度与等待预算 */
  async function startRedirectThen429Server(targetStatusAfterRetry = 200) {
    let sourceHits = 0
    let targetHits = 0
    const server = await startRawServer((req, res) => {
      if (req.url === '/LZManagerArchive/a.txt') {
        sourceHits += 1
        if (sourceHits === 1) {
          res.statusCode = 429
          res.setHeader('Retry-After', '0')
          res.end()
          return
        }
        res.statusCode = 302
        res.setHeader('Location', '/moved/a.txt')
        res.end()
        return
      }
      if (req.url === '/moved/a.txt') {
        targetHits += 1
        if (targetHits === 1) {
          res.statusCode = 429
          res.setHeader('Retry-After', '0')
          res.end()
          return
        }
        res.statusCode = targetStatusAfterRetry
        res.end('moved-ok')
        return
      }
      res.statusCode = 404
      res.end()
    })
    return server
  }

  it('重定向不消耗重试次数，但目标地址的 429 原地重试使用同一份全局额度（maxRetries=2 刚好够两次）', async () => {
    const server = await startRedirectThen429Server()
    // 源 429（第 1 次重试）→ 源 302 → 目标 429（第 2 次重试）→ 目标 200：全局重试预算 2 刚好覆盖，且重定向本身不计数
    const text = await makeClient(server.url, {
      redirectLimit: 1,
      retry: { maxRetries: 2, jitterMs: 0 }
    }).getTextOrNull('a.txt')

    expect(text).toBe('moved-ok')
    expect(server.records.map((r) => `${r.method} ${r.url}`)).toEqual([
      'GET /LZManagerArchive/a.txt',
      'GET /LZManagerArchive/a.txt',
      'GET /moved/a.txt',
      'GET /moved/a.txt'
    ])
  })

  it('重定向不会把已用完的重试次数补满：maxRetries=1 时目标地址的 429 直接有界失败', async () => {
    const server = await startRedirectThen429Server()
    const err = await makeClient(server.url, {
      redirectLimit: 1,
      retry: { maxRetries: 1, jitterMs: 0 }
    }).getTextOrNull('a.txt').then(() => null, (e) => e)

    expect(err).toBeInstanceOf(CloudWebDavError)
    expect(err.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    expect(err.message).toContain('HTTP 429')
    expect(err.message).toContain('已重试 1 次')
    // 源码 429、源码重试、302 后目标 429 即耗尽：不能借重定向重置额度再多打
    expect(server.records.map((r) => `${r.method} ${r.url}`)).toEqual([
      'GET /LZManagerArchive/a.txt',
      'GET /LZManagerArchive/a.txt',
      'GET /moved/a.txt'
    ])
  })

  it('重定向链共享累计等待预算：源地址用掉 2000ms 后，目标地址再来 2000ms 会超过 3000ms 总预算而直接失败', async () => {
    let sourceHits = 0
    let targetHits = 0
    const server = await startRawServer((req, res) => {
      if (req.url === '/LZManagerArchive/a.txt') {
        sourceHits += 1
        if (sourceHits === 1) {
          res.statusCode = 503
          res.setHeader('Retry-After', '2')
          res.end()
          return
        }
        res.statusCode = 302
        res.setHeader('Location', '/moved/a.txt')
        res.end()
        return
      }
      if (req.url === '/moved/a.txt') {
        targetHits += 1
        res.statusCode = 429
        res.setHeader('Retry-After', '2')
        res.end()
        return
      }
      res.statusCode = 404
      res.end()
    })

    const err = await makeClient(server.url, {
      redirectLimit: 1,
      // delayScale 0：只验证预算记账，不真实等待；若预算被重定向重置，目标会再等 2000ms 并重试成功
      retry: { maxRetries: 4, maxTotalDelayMs: 3000, delayScale: 0, jitterMs: 0 }
    }).getTextOrNull('a.txt').then(() => null, (e) => e)

    expect(err).toBeInstanceOf(CloudWebDavError)
    expect(err.message).toContain('HTTP 429')
    expect(err.message).toContain('总预算')
    expect([sourceHits, targetHits]).toEqual([2, 1])
    expect(server.records.map((r) => `${r.method} ${r.url}`)).toEqual([
      'GET /LZManagerArchive/a.txt',
      'GET /LZManagerArchive/a.txt',
      'GET /moved/a.txt'
    ])
  })

  it('退避等待期间 AbortSignal 立即取消下载，不继续重试也不留临时文件', async () => {
    const fixedNow = Date.UTC(2026, 0, 1, 0, 0, 0)
    let abortedAt = 0
    const controller = new AbortController()
    const server = await startRawServer((_req, res) => {
      res.statusCode = 429
      // 30s 等待在单次/总预算内，客户端一定进入 sleepWithSignal；HTTP-date 才会调用注入的 now()
      res.setHeader('Retry-After', new Date(fixedNow + 30_000).toUTCString())
      res.end('slow')
    })
    const dir = tempDir('lz-retry-abort-download-')
    const target = path.join(dir, 'never.7z')
    // now() 在客户端已收到 429 并解析完 Retry-After、紧接着就要进入等待时同步调用；
    // 在这里排一个 40ms 定时器，保证 abort 发生在 sleepWithSignal 已挂上监听之后（无盲等竞态）
    const retry = {
      now: () => {
        setTimeout(() => {
          abortedAt = Date.now()
          controller.abort()
        }, 40)
        return fixedNow
      },
      jitterMs: 0
    }
    const pending = makeClient(server.url, { retry }).downloadFile(
      'zzz/blobs/a.7z',
      target,
      undefined,
      controller.signal
    )
    const err = await pending.then(() => null, (e) => e)
    const elapsed = Date.now() - abortedAt

    expect(abortedAt).toBeGreaterThan(0)
    expect(err?.name).toBe('AbortError')
    expect(err?.message).toBe('下载已取消')
    expect(elapsed).toBeLessThan(1000)
    expect(server.records.length).toBe(1)
    expect(fs.existsSync(target)).toBe(false)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('退避等待期间 AbortSignal 立即取消上传，不再发起下一次 PUT', async () => {
    const fixedNow = Date.UTC(2026, 0, 1, 0, 0, 0)
    let abortedAt = 0
    const controller = new AbortController()
    const server = await startRawServer((req, res) => {
      if (req.method !== 'PUT') {
        res.statusCode = 201
        res.end()
        return
      }
      res.statusCode = 429
      res.setHeader('Retry-After', new Date(fixedNow + 30_000).toUTCString())
      res.end('slow')
    })
    const dir = tempDir('lz-retry-abort-upload-')
    const localFile = path.join(dir, 'blob.bin')
    fs.writeFileSync(localFile, randomBytes(8 * 1024))
    const retry = {
      now: () => {
        setTimeout(() => {
          abortedAt = Date.now()
          controller.abort()
        }, 40)
        return fixedNow
      },
      jitterMs: 0
    }
    const pending = makeClient(server.url, { retry }).putFile('zzz/blobs/a.7z', localFile, {
      signal: controller.signal
    })
    const err = await pending.then(() => null, (e) => e)
    const elapsed = Date.now() - abortedAt

    expect(abortedAt).toBeGreaterThan(0)
    expect(err?.name).toBe('AbortError')
    expect(err?.message).toBe('上传已取消')
    expect(elapsed).toBeLessThan(1000)
    expect(server.records.filter((r) => r.method === 'PUT').length).toBe(1)
  })

  it('429 响应后、真正进入等待前 signal 已中止：立即 AbortError，不再退避也不发第二次请求', async () => {
    const fixedNow = Date.UTC(2026, 0, 1, 0, 0, 0)
    const controller = new AbortController()
    const server = await startRawServer((_req, res) => {
      res.statusCode = 429
      res.setHeader('Retry-After', new Date(fixedNow + 2000).toUTCString())
      res.end('slow')
    })
    const dir = tempDir('lz-retry-abort-after-429-')
    const target = path.join(dir, 'never.7z')
    // now() 只在收到可重试的 429 之后、sleepWithSignal 之前被调用：在这里中止，覆盖「已中止 signal 不进入等待」
    const retry = {
      now: () => {
        controller.abort()
        return fixedNow
      },
      delayScale: 0.01,
      jitterMs: 0
    }
    const err = await makeClient(server.url, { retry })
      .downloadFile('zzz/blobs/a.7z', target, undefined, controller.signal)
      .then(() => null, (e) => e)

    expect(err?.name).toBe('AbortError')
    expect(err?.message).toBe('下载已取消')
    // 确已发出第一次请求并收到 429；若 sleepWithSignal 不检查已中止状态，会等待后再打第二次
    expect(server.records.length).toBe(1)
    expect(fs.existsSync(target)).toBe(false)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('同一内核覆盖 PROPFIND/HEAD/MKCOL/MOVE/DELETE/putText 的 429/503 重试', async () => {
    const hits: Record<string, number> = Object.create(null)
    const server = await startRawServer((req, res) => {
      const key = `${req.method} ${req.url}`
      hits[key] = (hits[key] || 0) + 1
      const first = hits[key] === 1
      if (req.method === 'MKCOL') {
        if (req.url === '/LZManagerArchive/zzz' && first) {
          res.statusCode = 503
          res.setHeader('Retry-After', '0')
          res.end()
          return
        }
        res.statusCode = 201
        res.end()
        return
      }
      if (req.method === 'PROPFIND') {
        if (first) {
          res.statusCode = 429
          res.setHeader('Retry-After', '0')
          res.end()
          return
        }
        res.statusCode = 207
        res.end(propfindXml([{ href: '/LZManagerArchive/zzz', collection: true }]))
        return
      }
      if (req.method === 'HEAD') {
        if (first) {
          res.statusCode = 503
          res.setHeader('Retry-After', '0')
          res.end()
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Length', '12')
        res.end()
        return
      }
      if (req.method === 'PUT' && req.url === '/LZManagerArchive/zzz/meta.json') {
        if (first) {
          res.statusCode = 429
          res.setHeader('Retry-After', '0')
          res.end()
          return
        }
        res.statusCode = 201
        res.end()
        return
      }
      if (req.method === 'MOVE') {
        if (first) {
          res.statusCode = 503
          res.setHeader('Retry-After', '0')
          res.end()
          return
        }
        res.statusCode = 204
        res.end()
        return
      }
      if (req.method === 'DELETE') {
        if (first) {
          res.statusCode = 429
          res.setHeader('Retry-After', '0')
          res.end()
          return
        }
        res.statusCode = 204
        res.end()
        return
      }
      res.statusCode = 405
      res.end()
    })
    const client = makeClient(server.url, { retry: { maxRetries: 2, jitterMs: 0, delayScale: 0 } })

    expect((await client.propfind('zzz', '0')).length).toBe(1)
    expect((await client.head('zzz/manifest.json'))?.statusCode).toBe(200)
    await client.putText('zzz/meta.json', '{"ok":true}')
    await client.move('zzz/a.txt', 'zzz/b.txt', true)
    expect(await client.delete('zzz/b.txt')).toBe(true)

    expect(hits).toEqual({
      'MKCOL /LZManagerArchive': 1,
      'MKCOL /LZManagerArchive/zzz': 2,
      'PROPFIND /LZManagerArchive/zzz': 2,
      'HEAD /LZManagerArchive/zzz/manifest.json': 2,
      'PUT /LZManagerArchive/zzz/meta.json': 2,
      'MOVE /LZManagerArchive/zzz/a.txt': 2,
      'DELETE /LZManagerArchive/zzz/b.txt': 2
    })
  })

  it('testConnection 六步探针走同一重试内核：每步首次 429/503 被透明重试，MOVE/Range 能力判定不受影响', async () => {
    const hits: Record<string, number> = Object.create(null)
    const server = await startRawServer((req, res) => {
      const key = `${req.method} ${req.url}`
      hits[key] = (hits[key] || 0) + 1
      const first = hits[key] === 1
      const inject = (status: number) => {
        res.statusCode = status
        if (status === 429 || status === 503) res.setHeader('Retry-After', '0')
        res.end()
      }
      if (req.method === 'PROPFIND') {
        if (first) return inject(503)
        res.statusCode = 207
        res.end(propfindXml([{ href: '/LZManagerArchive', collection: true }]))
        return
      }
      if (req.method === 'PUT') {
        if (first) return inject(429)
        res.statusCode = 201
        res.end()
        return
      }
      if (req.method === 'MOVE') {
        if (first) return inject(503)
        res.statusCode = 204
        res.end()
        return
      }
      if (req.method === 'GET') {
        if (first) return inject(429)
        res.statusCode = 206
        res.end('LZ_P')
        return
      }
      if (req.method === 'DELETE') {
        if (first) return inject(503)
        res.statusCode = 204
        res.end()
        return
      }
      res.statusCode = 405
      res.end()
    })
    const result = await makeClient(server.url, { retry: { maxRetries: 2, jitterMs: 0, delayScale: 0 } }).testConnection()

    expect(result.ok).toBe(true)
    expect(result.supportsMove).toBe(true)
    expect(result.supportsRange).toBe(true)
    expect(result.steps.find((s) => s.name === 'move')?.detail).toBe('支持 MOVE')
    // 每个实际发出的请求都恰好「首次被注入 + 一次重试成功」；没有任何请求在首次失败后放弃
    expect(Object.keys(hits).length).toBeGreaterThanOrEqual(6)
    for (const [key, count] of Object.entries(hits)) {
      expect(count, `${key} 应恰好重试一次`).toBe(2)
    }
  })

  it('退避等待不计入发送停滞超时：等待时长大于 stallTimeoutMs，下一次尝试仍从头计时并成功', async () => {
    let putHits = 0
    const server = await startRawServer((req, res) => {
      if (req.method !== 'PUT') {
        res.statusCode = 201
        res.end()
        return
      }
      putHits += 1
      if (putHits === 1) {
        res.statusCode = 429
        res.setHeader('Retry-After', '10')
        res.end()
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        res.statusCode = 201
        res.end()
      })
    })
    const dir = tempDir('lz-retry-stall-')
    const localFile = path.join(dir, 'blob.bin')
    fs.writeFileSync(localFile, randomBytes(4096))
    const startedAt = Date.now()
    // Retry-After 10s × 0.05 = 实际等待约 500ms，远大于 stallTimeoutMs=80ms；若等待被算进发送停滞计时必然超时
    await makeClient(server.url, {
      stallTimeoutMs: 80,
      standardFinalizeTimeoutMs: 80,
      retry: { delayScale: 0.05, jitterMs: 0 }
    }).putFile('zzz/blobs/a.7z', localFile)
    const elapsed = Date.now() - startedAt

    expect(putHits).toBe(2)
    expect(elapsed).toBeGreaterThanOrEqual(380)
  }, 10_000)

  it('收尾超时按每次尝试独立计时：首次 503 后第二次重新获得完整 finalize 窗口', async () => {
    let putHits = 0
    const server = await startRawServer((req, res) => {
      if (req.method !== 'PUT') {
        res.statusCode = 201
        res.end()
        return
      }
      putHits += 1
      const attempt = putHits
      req.on('data', () => undefined)
      req.on('end', () => {
        // 每次尝试在请求体发完后都等 300ms 再响应：单次窗口 450ms 有 150ms 余量，
        // 两次累计约 600ms 已超过 450ms，能区分「计时器未按尝试重置」的错误实现
        setTimeout(() => {
          if (attempt === 1) {
            res.statusCode = 503
            res.setHeader('Retry-After', '0')
            res.end('busy')
            return
          }
          res.statusCode = 201
          res.end()
        }, 300)
      })
    })
    const dir = tempDir('lz-retry-finalize-')
    const localFile = path.join(dir, 'empty.bin')
    // 0 字节包没有发送停滞问题，收尾窗口由注入的 standardFinalizeTimeoutMs=450ms 决定
    fs.writeFileSync(localFile, Buffer.alloc(0))
    const startedAt = Date.now()
    await makeClient(server.url, {
      standardFinalizeTimeoutMs: 450,
      retry: { jitterMs: 0 }
    }).putFile('zzz/blobs/empty.7z', localFile)
    const elapsed = Date.now() - startedAt

    expect(putHits).toBe(2)
    expect(elapsed).toBeGreaterThanOrEqual(500)
    expect(elapsed).toBeLessThan(2000)
  }, 5000)

  it.each([400, 401, 403, 404, 405, 409, 411, 412, 413, 500, 501, 502, 504])(
    '不重试 HTTP %i：只发一次请求并沿用既有错误映射',
    async (status) => {
      const server = await startRawServer((_req, res) => {
        res.statusCode = status
        res.end('nope')
      })
      let outcome: any
      try {
        outcome = await makeClient(server.url, { retry: { delayScale: 0, jitterMs: 0 } }).getTextOrNull('zzz/x.json')
      } catch (err) {
        outcome = err
      }
      expect(server.records.length).toBe(1)
      if (status === 404) {
        expect(outcome).toBeNull()
      } else if (status === 401 || status === 403) {
        expect(outcome).toBeInstanceOf(CloudWebDavError)
        expect(outcome.code).toBe('CLOUD_WEBDAV_AUTH_FAILED')
      } else {
        expect(outcome).toBeInstanceOf(CloudWebDavError)
        expect(outcome.code).toBe('CLOUD_WEBDAV_HTTP_ERROR')
        expect(outcome.message).toBe(`GET 失败（HTTP ${status}）`)
      }
    }
  )
})

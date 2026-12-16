'use strict'

/**
 * 纯 Node 自测（只连本机 loopback mock 上游，不访问真实 OpenList，不启动 Electron）。
 * 运行（在仓库根）：node tests/real-gates/m5-retry-gate/proxy-selftest.js
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const http = require('node:http')
const net = require('node:net')
const { FaultInjectingWebDavProxy, formatProxyEvent } = require('./retry-proxy.js')

const FAKE_AUTH = 'Basic ZmFrZTpmYWtlLXNlY3JldA=='

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function startMockUpstream() {
  const hits = []
  let streamClosedResolve
  const streamClosed = new Promise((resolve) => {
    streamClosedResolve = resolve
  })
  let uploadAbortedResolve
  const uploadAborted = new Promise((resolve) => {
    uploadAbortedResolve = resolve
  })

  const server = http.createServer((req, res) => {
    const url = req.url || '/'

    if (url.includes('/stream-hang') && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.write(Buffer.alloc(1024, 1))
      const timer = setInterval(() => {
        try {
          res.write(Buffer.alloc(1024, 2))
        } catch {
          /* ignore */
        }
      }, 50)
      res.on('close', () => {
        clearInterval(timer)
        streamClosedResolve(true)
      })
      return
    }

    if (url.includes('/abort-upload') && req.method === 'PUT') {
      req.on('data', () => {})
      req.on('error', () => {})
      req.on('aborted', () => uploadAbortedResolve('aborted'))
      req.on('close', () => {
        if (!req.complete) uploadAbortedResolve('closed-incomplete')
      })
      return
    }

    if (url.includes('/slow')) {
      const timer = setTimeout(() => {
        const body = Buffer.from('ok')
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': String(body.length) })
        res.end(body)
      }, 1100)
      res.on('close', () => {
        if (!res.writableFinished) clearTimeout(timer)
      })
      return
    }

    const chunks = []
    let firstDataAt = null
    req.on('data', (chunk) => {
      if (firstDataAt === null) firstDataAt = Date.now()
      chunks.push(chunk)
    })
    req.on('error', () => {})
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const hit = {
        method: req.method,
        url: req.url,
        host: req.headers.host,
        authorization: req.headers.authorization,
        depth: req.headers.depth,
        overwrite: req.headers.overwrite,
        contentType: req.headers['content-type'],
        range: req.headers.range,
        destination: req.headers.destination,
        contentLength: req.headers['content-length'],
        bodyLen: body.length,
        bodySha: sha256(body),
        firstDataAt,
        endAt: Date.now()
      }
      hits.push(hit)

      if (url.startsWith('/dav/115-32T/LZTest/blob.bin') && req.method === 'GET') {
        if (req.headers.range === 'bytes=0-3') {
          res.writeHead(206, {
            'Content-Type': 'application/octet-stream',
            'Content-Range': 'bytes 0-3/10',
            'Content-Length': '4'
          })
          res.end('ABCD')
          return
        }
        const payload = Buffer.from('0123456789')
        res.writeHead(200, { 'Content-Length': String(payload.length) })
        res.end(payload)
        return
      }
      if (req.method === 'PUT') {
        res.writeHead(201, { 'Content-Length': '0', 'X-Upstream-Echo': 'yes' })
        res.end()
        return
      }
      if (req.method === 'MOVE') {
        res.writeHead(500, { 'Content-Length': '0' })
        res.end()
        return
      }
      if (req.method === 'PROPFIND') {
        const xml = Buffer.from('<d:multistatus xmlns:d="DAV:"/>')
        res.writeHead(207, { 'Content-Type': 'application/xml', 'Content-Length': String(xml.length) })
        res.end(xml)
        return
      }
      if (req.method === 'DELETE') {
        res.writeHead(204, { 'Content-Length': '0' })
        res.end()
        return
      }
      if (req.method === 'GET') {
        const payload = Buffer.from(url.includes('/persist') ? 'upstream-get' : 'generic-get')
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': String(payload.length) })
        res.end(payload)
        return
      }
      res.writeHead(200, { 'Content-Length': '0' })
      res.end()
    })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        server,
        port: addr.port,
        hits,
        streamClosed,
        uploadAborted,
        close: () =>
          new Promise((done) => {
            try {
              server.close(() => done())
              if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
            } catch {
              done()
            }
          })
      })
    })
  })
}

function sendRequest(port, opts = {}) {
  return new Promise((resolve, reject) => {
    const headers = { ...(opts.headers || {}) }
    let body = opts.body
    if (body !== undefined && !Buffer.isBuffer(body)) body = Buffer.from(String(body))
    const hasLength = Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')
    if (body !== undefined && !opts.chunks && !hasLength) headers['Content-Length'] = String(body.length)
    let lastChunkWrittenAt = null
    let resolved = false
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: opts.method || 'GET',
        path: opts.path || '/',
        headers,
        agent: false
      },
      (res) => {
        const bufs = []
        res.on('data', (chunk) => bufs.push(chunk))
        res.on('end', () => {
          resolved = true
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(bufs),
            lastChunkWrittenAt
          })
        })
        res.on('error', (err) => {
          if (!resolved) reject(err)
        })
      }
    )
    req.on('error', (err) => {
      if (!resolved) reject(err)
    })
    if (opts.chunks) {
      ;(async () => {
        try {
          for (let i = 0; i < opts.chunks.length; i += 1) {
            if (resolved) return
            req.write(opts.chunks[i])
            if (i === opts.chunks.length - 1) lastChunkWrittenAt = Date.now()
            if (opts.chunkDelayMs) await sleep(opts.chunkDelayMs)
          }
          if (!resolved) req.end()
        } catch {
          /* 注入响应可能提前关闭连接；结果由响应侧决定 */
        }
      })()
    } else {
      req.end(body)
    }
  })
}

let activeProxy = null
let activeUpstream = null

async function main() {
  const results = []
  const pass = (name, detail) => {
    results.push(name)
    console.log(`PASS ${name}: ${detail}`)
  }

  const upstream = await startMockUpstream()
  activeUpstream = upstream
  const upstreamBase = `http://127.0.0.1:${upstream.port}/dav/115-32T`
  const proxy = new FaultInjectingWebDavProxy(upstreamBase)
  activeProxy = proxy
  const started = await proxy.start()
  assert.equal(started.port > 0, true)
  console.log(`loopback mock upstream :${upstream.port}; proxy 127.0.0.1:${started.port}`)

  // T1：流式 PUT 字节一致 + Header 透传/改写 + 请求流式（首字节早于最后一块写完）
  const payload = crypto.randomBytes(300 * 1024)
  const chunks = []
  for (let off = 0; off < payload.length; off += 16 * 1024) {
    chunks.push(payload.subarray(off, Math.min(payload.length, off + 16 * 1024)))
  }
  const put1 = await sendRequest(proxy.port, {
    method: 'PUT',
    path: '/LZTest/zzz/blobs/stream.bin?q=a%20b&x=%2F',
    headers: {
      Authorization: FAKE_AUTH,
      Depth: '1',
      Overwrite: 'T',
      'Content-Type': 'application/octet-stream',
      Range: 'bytes=10-20',
      Host: 'should-be-rewritten.invalid',
      'Content-Length': String(payload.length)
    },
    chunks,
    chunkDelayMs: 8
  })
  assert.equal(put1.status, 201)
  const up1 = upstream.hits[0]
  assert.equal(up1.method, 'PUT')
  assert.equal(up1.url, '/dav/115-32T/LZTest/zzz/blobs/stream.bin?q=a%20b&x=%2F')
  assert.equal(up1.host, `127.0.0.1:${upstream.port}`)
  assert.equal(up1.authorization, FAKE_AUTH)
  assert.equal(up1.depth, '1')
  assert.equal(up1.overwrite, 'T')
  assert.equal(up1.contentType, 'application/octet-stream')
  assert.equal(up1.range, 'bytes=10-20')
  assert.equal(up1.bodyLen, payload.length)
  assert.equal(up1.bodySha, sha256(payload))
  assert.equal(up1.firstDataAt !== null && up1.firstDataAt < put1.lastChunkWrittenAt, true)
  const t1Events = proxy.getEvents()
  assert.equal(t1Events.length, 1)
  assert.equal(t1Events[0].path, '/LZTest/zzz/blobs/stream.bin')
  assert.equal(t1Events[0].attempt, 1)
  assert.equal(t1Events[0].injected, false)
  assert.equal(t1Events[0].upstreamStatus, 201)
  assert.equal(t1Events[0].requestBytes, payload.length)
  assert.equal(t1Events[0].requestContentLength, payload.length)
  pass(
    'T1 streamed-PUT+headers',
    `bytes=${payload.length} sha 一致；Authorization/Depth/Overwrite/Content-Type/Range 透传；Host 改写；首字节流式到达`
  )
  const t1EventText = formatProxyEvent(t1Events[0])
  assert.equal(/authorization|ZmFr|Basic /i.test(t1EventText), false)

  // T2：Destination 从代理 origin 改写为「上游 origin + upstream basePath」，状态透传
  const moveDest = `${proxy.url}/LZTest/zzz/manifest.json`
  const moveRes = await sendRequest(proxy.port, {
    method: 'MOVE',
    path: '/LZTest/zzz/manifest.tmp.json',
    headers: {
      Destination: moveDest,
      Overwrite: 'T',
      Authorization: FAKE_AUTH,
      'Content-Length': '0'
    },
    body: Buffer.alloc(0)
  })
  assert.equal(moveRes.status, 500)
  const up2 = upstream.hits[upstream.hits.length - 1]
  assert.equal(up2.method, 'MOVE')
  assert.equal(up2.url, '/dav/115-32T/LZTest/zzz/manifest.tmp.json')
  assert.equal(up2.destination, `http://127.0.0.1:${upstream.port}/dav/115-32T/LZTest/zzz/manifest.json`)
  assert.equal(up2.overwrite, 'T')
  const t2Event = proxy.getEvents()[proxy.getEvents().length - 1]
  assert.equal(t2Event.status, 500)
  assert.equal(t2Event.upstreamStatus, 500)
  pass('T2 Destination-rewrite+MOVE-500', 'Destination 已改写到上游 basePath；500 状态原样回传')

  // T3：Range 请求头透传 + 206 响应体/响应头原样回传
  const rangeRes = await sendRequest(proxy.port, {
    method: 'GET',
    path: '/LZTest/blob.bin',
    headers: { Range: 'bytes=0-3' }
  })
  assert.equal(rangeRes.status, 206)
  assert.equal(rangeRes.body.toString('utf8'), 'ABCD')
  assert.equal(rangeRes.headers['content-range'], 'bytes 0-3/10')
  const up3 = upstream.hits[upstream.hits.length - 1]
  assert.equal(up3.range, 'bytes=0-3')
  const t3Event = proxy.getEvents()[proxy.getEvents().length - 1]
  assert.equal(t3Event.responseBytes, 4)
  pass('T3 Range+206', 'Range 透传、206 响应头与 4 字节响应体一致')

  // T4：nth=1 注 429 + Retry-After: 2；第二次转发成功
  proxy.clearRules()
  proxy.clearEvents()
  proxy.addRule({
    method: 'PUT',
    pathIncludes: '/LZTest/zzz/blobs/needle.7z',
    nth: 1,
    status: 429,
    retryAfter: 2
  })
  const hitsBeforeT4 = upstream.hits.length
  const r429 = await sendRequest(proxy.port, {
    method: 'PUT',
    path: '/LZTest/zzz/blobs/needle.7z',
    headers: { 'Content-Length': '5' },
    body: 'first'
  })
  assert.equal(r429.status, 429)
  assert.equal(r429.headers['retry-after'], '2')
  assert.equal(r429.body.length, 0)
  assert.equal(upstream.hits.length, hitsBeforeT4)
  const okAfter429 = await sendRequest(proxy.port, {
    method: 'PUT',
    path: '/LZTest/zzz/blobs/needle.7z',
    headers: { 'Content-Length': '6' },
    body: 'second'
  })
  assert.equal(okAfter429.status, 201)
  assert.equal(upstream.hits.length, hitsBeforeT4 + 1)
  assert.equal(upstream.hits[upstream.hits.length - 1].bodySha, sha256(Buffer.from('second')))
  const t4Events = proxy.getEvents()
  assert.equal(t4Events.length, 2)
  assert.equal(t4Events[0].injected, true)
  assert.equal(t4Events[0].status, 429)
  assert.equal(t4Events[0].retryAfter, '2')
  assert.equal(t4Events[0].upstreamStatus, null)
  assert.equal(t4Events[0].attempt, 1)
  assert.equal(t4Events[0].ruleMatch, 1)
  assert.equal(t4Events[1].injected, false)
  assert.equal(t4Events[1].status, 201)
  assert.equal(t4Events[1].upstreamStatus, 201)
  assert.equal(t4Events[1].attempt, 2)
  assert.equal(t4Events[1].requestBytes, 6)
  assert.equal(t4Events[1].at >= t4Events[0].at, true)
  const t4Rules = proxy.listRules()
  assert.equal(t4Rules[0].matchCount, 2)
  assert.equal(t4Rules[0].injectedCount, 1)
  pass('T4 nth-1-429-RetryAfter', '第 1 次本地 429/Retry-After=2 未触上游；第 2 次转发 201，attempt=1,2')

  // T5：nth=[1,2] 连续两次 503 无 Retry-After；第 3 次转发
  proxy.clearRules()
  proxy.clearEvents()
  proxy.addRule({ method: 'PUT', pathIncludes: '/LZTest/zzz/blobs/backoff.7z', nth: [1, 2], status: 503 })
  const hitsBeforeT5 = upstream.hits.length
  const backoffStatuses = []
  for (let i = 0; i < 3; i += 1) {
    const body = Buffer.from(`attempt-${i}`)
    const r = await sendRequest(proxy.port, {
      method: 'PUT',
      path: '/LZTest/zzz/blobs/backoff.7z',
      headers: { 'Content-Length': String(body.length) },
      body
    })
    backoffStatuses.push(r.status)
    if (i < 2) assert.equal(r.headers['retry-after'], undefined)
  }
  assert.deepEqual(backoffStatuses, [503, 503, 201])
  assert.equal(upstream.hits.length, hitsBeforeT5 + 1)
  assert.equal(upstream.hits[upstream.hits.length - 1].bodySha, sha256(Buffer.from('attempt-2')))
  const t5Events = proxy.getEvents()
  assert.deepEqual(t5Events.map((e) => e.attempt), [1, 2, 3])
  assert.deepEqual(t5Events.map((e) => e.injected), [true, true, false])
  assert.deepEqual(t5Events.map((e) => e.status), [503, 503, 201])
  assert.equal(t5Events[0].retryAfter, null)
  assert.equal(t5Events[1].retryAfter, null)
  assert.equal(t5Events[2].upstreamStatus, 201)
  assert.equal(t5Events[1].at >= t5Events[0].at && t5Events[2].at >= t5Events[1].at, true)
  assert.equal(proxy.listRules()[0].matchCount, 3)
  assert.equal(proxy.listRules()[0].injectedCount, 2)
  pass('T5 nth-[1,2]-503-no-RetryAfter', '前两次本地 503 无 Retry-After；第 3 次转发 201；attempt 1,2,3')

  // T6：持续注入 + 动态清除规则后恢复转发
  proxy.clearRules()
  proxy.clearEvents()
  proxy.addRule({ method: 'GET', pathIncludes: '/LZTest/persist', status: 503 })
  const hitsBeforeT6 = upstream.hits.length
  const p1 = await sendRequest(proxy.port, { method: 'GET', path: '/LZTest/persist' })
  const p2 = await sendRequest(proxy.port, { method: 'GET', path: '/LZTest/persist' })
  assert.equal(p1.status, 503)
  assert.equal(p2.status, 503)
  assert.equal(upstream.hits.length, hitsBeforeT6)
  proxy.clearRules()
  const p3 = await sendRequest(proxy.port, { method: 'GET', path: '/LZTest/persist' })
  assert.equal(p3.status, 200)
  assert.equal(p3.body.toString('utf8'), 'upstream-get')
  assert.equal(upstream.hits.length, hitsBeforeT6 + 1)
  const t6Events = proxy.getEvents()
  assert.deepEqual(t6Events.map((e) => e.injected), [true, true, false])
  assert.deepEqual(t6Events.map((e) => e.attempt), [1, 2, 3])
  pass('T6 persistent-then-clearRules', '持续 503 命中 2 次且不触上游；clearRules 后恢复 200 转发')

  // T7：慢响应（1.1s）不被短超时误杀
  proxy.clearEvents()
  const slowStart = Date.now()
  const slowRes = await sendRequest(proxy.port, { method: 'GET', path: '/LZTest/slow' })
  const slowMs = Date.now() - slowStart
  assert.equal(slowRes.status, 200)
  assert.equal(slowRes.body.toString('utf8'), 'ok')
  assert.equal(slowMs >= 1000, true)
  pass('T7 slow-response', `延迟 1.1s 的响应完整返回，用时 ${slowMs}ms`)

  // T8：客户端中断会销毁上游请求/响应
  proxy.clearEvents()
  await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxy.port,
        method: 'GET',
        path: '/LZTest/stream-hang',
        agent: false
      },
      (res) => {
        res.once('data', () => {
          res.destroy()
          req.destroy()
          resolve()
        })
      }
    )
    req.on('error', () => {})
    req.setTimeout(3000, () => reject(new Error('stream-hang 客户端超时')))
    req.end()
  })
  const downstreamAborted = await Promise.race([
    upstream.streamClosed.then(() => true),
    sleep(2000).then(() => false)
  ])
  assert.equal(downstreamAborted, true, '客户端中断后上游响应应被销毁')
  await sleep(80)
  const hangEvent = proxy.getEvents().find((e) => e.path === '/LZTest/stream-hang')
  assert.ok(hangEvent)
  assert.equal(hangEvent.aborted, true)

  await new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxy.port,
        method: 'PUT',
        path: '/LZTest/abort-upload',
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '1000000' },
        agent: false
      },
      (res) => {
        res.resume()
        resolve()
      }
    )
    req.on('error', () => {})
    req.write(Buffer.alloc(8192, 7))
    setTimeout(() => {
      req.destroy()
      resolve()
    }, 60)
  })
  const uploadAborted = await Promise.race([
    upstream.uploadAborted.then(() => true),
    sleep(2000).then(() => false)
  ])
  assert.equal(uploadAborted, true, '客户端上传中断后上游请求应被销毁')
  await sleep(80)
  const afterAbortRes = await sendRequest(proxy.port, { method: 'GET', path: '/LZTest/blob.bin' })
  assert.equal(afterAbortRes.status, 200)
  pass('T8 client-abort', '下载/上传客户端中断均销毁上游；代理随后仍可正常转发')

  // T9：事件/规则/格式化文本不含 Authorization 等请求头或凭据值
  const leakSurface = JSON.stringify({
    events: proxy.getEvents(),
    rules: proxy.listRules(),
    stats: proxy.stats(),
    formatted: proxy.getEvents().map(formatProxyEvent)
  })
  assert.equal(leakSurface.includes(FAKE_AUTH), false)
  assert.equal(leakSurface.includes('ZmFrZTpmYWtl'), false)
  assert.equal(/authorization|proxy-authorization|cookie/i.test(leakSurface), false)
  assert.equal(t1EventText.includes('ZmFrZTpmYWtl'), false)
  assert.equal(/authorization|cookie/i.test(t1EventText), false)
  pass('T9 no-credential-leak', '事件/规则/统计/格式化文本均不含假 Authorization 值或头字段名')

  // T10：close 销毁所有 socket、server.close 完成、端口拒绝连接
  const portBeforeClose = proxy.port
  await proxy.close()
  assert.equal(proxy.isClosed, true)
  assert.equal(proxy.activeSocketCount, 0)
  const refused = await new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: portBeforeClose })
    const timer = setTimeout(() => {
      sock.destroy()
      resolve(false)
    }, 1200)
    sock.once('connect', () => {
      clearTimeout(timer)
      sock.destroy()
      resolve(false)
    })
    sock.once('error', () => {
      clearTimeout(timer)
      resolve(true)
    })
  })
  assert.equal(refused, true, 'close 后端口应拒绝连接')
  await upstream.close()
  pass('T10 close', 'close 后 activeSocketCount=0，server.close 完成且端口拒绝连接')

  console.log(`SELFTEST PASS (${results.length} groups): ${results.join(', ')}`)
}

main().catch(async (err) => {
  console.error('SELFTEST FAIL:', err && err.stack ? err.stack : err)
  try {
    if (activeProxy) await activeProxy.close()
  } catch {
    /* ignore */
  }
  try {
    if (activeUpstream) await activeUpstream.close()
  } catch {
    /* ignore */
  }
  process.exitCode = 1
})

'use strict'

const http = require('node:http')
const https = require('node:https')
const { URL } = require('node:url')
const { Transform } = require('node:stream')

/**
 * M5 §6.2 本地故障注入反向代理（只用于本机 127.0.0.1 门禁）。
 *
 * 安全约束：
 * - 上游地址、请求头、响应头、Authorization、Cookie、请求体都只在内存中流转，绝不写入事件/日志/异常文本。
 * - 事件只保留 method、不含查询串的 path、状态码、时间戳、尝试序号、字节数、注入规则标记。
 * - 透明转发时流式 pipe，不整包缓冲；不设置会误杀慢收尾的短超时。
 */

const HOP_BY_HOP = new Set([
  'connection',
  'proxy-connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
])

function safePath(rawUrl) {
  const raw = typeof rawUrl === 'string' && rawUrl.length > 0 ? rawUrl : '/'
  let end = raw.length
  const q = raw.indexOf('?')
  if (q >= 0) end = q
  const h = raw.indexOf('#')
  if (h >= 0 && h < end) end = h
  const p = raw.slice(0, end) || '/'
  return p.replace(/[\u0000-\u001f\u007f]/g, '?')
}

function normalizePatterns(value) {
  if (value === undefined || value === null) return []
  if (typeof value === 'string') return value.length > 0 ? [value] : []
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string' && v.length > 0)
  return []
}

function normalizeNth(value) {
  if (value === undefined || value === null) return null
  const arr = Array.isArray(value) ? value : [value]
  const set = new Set()
  for (const n of arr) {
    if (Number.isInteger(n) && n > 0) set.add(n)
  }
  return set.size > 0 ? set : null
}

function safeErrorCode(err) {
  if (err && typeof err.code === 'string' && /^[A-Z0-9_]+$/.test(err.code)) return err.code
  if (err && typeof err.name === 'string' && err.name === 'AbortError') return 'ABORT_ERR'
  return 'transport_error'
}

function normalizeRetryAfter(value) {
  if (value === undefined || value === null) return undefined
  const s = String(value)
  if (/[\r\n]/.test(s)) throw new Error('Retry-After 含非法换行')
  return s
}

class FaultInjectingWebDavProxy {
  /**
   * @param {string} upstreamBaseUrl 真实上游 base URL（仅保存在内存，不打印）
   */
  constructor(upstreamBaseUrl) {
    let u
    try {
      u = new URL(upstreamBaseUrl)
    } catch {
      throw new Error('upstreamBaseUrl 非法')
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new Error('upstreamBaseUrl 仅支持 http/https')
    }
    const basePath = u.pathname.replace(/\/+$/, '')
    this._upstream = {
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? '443' : '80'),
      origin: u.origin,
      host: u.host,
      basePath,
      baseNoSlash: u.origin + basePath
    }
    this._rules = []
    this._nextRuleId = 1
    this._events = []
    this._eventSeq = 0
    this._attemptCounters = new Map()
    this._sockets = new Set()
    this._server = null
    this._port = 0
    this._origin = ''
    this._closed = false
    this._closing = null
  }

  get port() {
    return this._port
  }

  get url() {
    return this._origin
  }

  get isClosed() {
    return this._closed
  }

  get activeSocketCount() {
    return this._sockets.size
  }

  async start() {
    if (this._server) throw new Error('代理已启动')
    if (this._closed) throw new Error('代理已关闭')
    const server = http.createServer((req, res) => {
      try {
        this._handle(req, res)
      } catch {
        try {
          if (!res.headersSent) res.writeHead(500, { 'Content-Length': '0', Connection: 'close' })
          res.end()
        } catch {
          /* ignore */
        }
      }
    })
    // 不设置会误杀慢收尾的短超时：请求/响应都交给上层流控与调用方取消。
    server.requestTimeout = 0
    server.headersTimeout = 0
    server.timeout = 0
    server.keepAliveTimeout = 0
    server.on('connection', (socket) => {
      this._sockets.add(socket)
      socket.on('close', () => {
        this._sockets.delete(socket)
      })
      socket.on('error', () => {
        /* 客户端中断属于预期路径，错误不落日志 */
      })
    })
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.removeListener('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(0, '127.0.0.1')
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      try {
        server.close()
      } catch {
        /* ignore */
      }
      throw new Error('无法取得代理监听端口')
    }
    this._server = server
    this._port = addr.port
    this._origin = `http://127.0.0.1:${addr.port}`
    return { port: this._port, url: this._origin }
  }

  /**
   * 新增规则。规则匹配 method/path 后按插入顺序命中：
   * - nth: 1-based 的「本规则第 N 次匹配」才注入；省略则每次匹配都注入（持续故障）。
   * - maxInjections: 最多注入次数；省略不限制（受 nth 约束）。
   * - status/retryAfter/headers/body 为本地直接响应的内容，不转发上游。
   */
  addRule(input) {
    if (!input || typeof input !== 'object') throw new Error('rule 非法')
    if (!Number.isInteger(input.status) || input.status < 100 || input.status > 599) {
      throw new Error('rule.status 非法')
    }
    const retryAfter = normalizeRetryAfter(input.retryAfter)
    const headers = {}
    if (input.headers && typeof input.headers === 'object') {
      for (const [k, v] of Object.entries(input.headers)) {
        if (typeof k !== 'string' || !k || /[\r\n]/.test(k)) throw new Error('rule.headers 非法')
        const s = String(v)
        if (/[\r\n]/.test(s)) throw new Error('rule.headers 非法')
        headers[k] = s
      }
    }
    const rule = {
      id: `r${this._nextRuleId++}`,
      methods: normalizePatterns(input.method).map((s) => s.toUpperCase()),
      pathIncludes: normalizePatterns(input.pathIncludes),
      pathEndsWith: normalizePatterns(input.pathEndsWith),
      pathNotIncludes: normalizePatterns(input.pathNotIncludes),
      nth: normalizeNth(input.nth),
      maxInjections:
        Number.isInteger(input.maxInjections) && input.maxInjections >= 0 ? input.maxInjections : null,
      status: input.status,
      retryAfter,
      headers,
      body: input.body === undefined ? Buffer.alloc(0) : Buffer.from(String(input.body), 'utf8'),
      matchCount: 0,
      injectedCount: 0
    }
    this._rules.push(rule)
    return rule.id
  }

  setRules(rules) {
    this.clearRules()
    if (Array.isArray(rules)) {
      for (const rule of rules) this.addRule(rule)
    }
  }

  clearRules() {
    this._rules = []
  }

  removeRule(id) {
    const idx = this._rules.findIndex((r) => r.id === id)
    if (idx < 0) return false
    this._rules.splice(idx, 1)
    return true
  }

  listRules() {
    return this._rules.map((r) => ({
      id: r.id,
      methods: [...r.methods],
      pathIncludes: [...r.pathIncludes],
      pathEndsWith: [...r.pathEndsWith],
      pathNotIncludes: [...r.pathNotIncludes],
      nth: r.nth ? [...r.nth] : null,
      maxInjections: r.maxInjections,
      status: r.status,
      retryAfter: r.retryAfter ?? null,
      matchCount: r.matchCount,
      injectedCount: r.injectedCount
    }))
  }

  getEvents() {
    return this._events.map((e) => ({ ...e }))
  }

  clearEvents() {
    this._events = []
    this._eventSeq = 0
    this._attemptCounters = new Map()
  }

  stats() {
    let injected = 0
    let forwarded = 0
    let aborted = 0
    for (const e of this._events) {
      if (e.injected) injected += 1
      else forwarded += 1
      if (e.aborted) aborted += 1
    }
    return {
      total: this._events.length,
      injected,
      forwarded,
      aborted,
      activeSockets: this._sockets.size,
      rules: this._rules.length,
      closed: this._closed
    }
  }

  async waitForEvent(predicate, timeoutMs = 5000) {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      for (const e of this._events) {
        let ok = false
        try {
          ok = Boolean(predicate({ ...e }))
        } catch {
          ok = false
        }
        if (ok) return { ...e }
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error('waitForEvent 超时')
  }

  _ruleMatches(rule, method, p) {
    if (rule.methods.length > 0 && !rule.methods.includes(method)) return false
    if (rule.pathIncludes.length > 0 && !rule.pathIncludes.some((s) => p.includes(s))) return false
    if (rule.pathEndsWith.length > 0 && !rule.pathEndsWith.some((s) => p.endsWith(s))) return false
    if (rule.pathNotIncludes.length > 0 && rule.pathNotIncludes.some((s) => p.includes(s))) return false
    return true
  }

  _pickRule(method, p) {
    for (const rule of this._rules) {
      if (!this._ruleMatches(rule, method, p)) continue
      rule.matchCount += 1
      if (rule.maxInjections !== null && rule.injectedCount >= rule.maxInjections) continue
      if (rule.nth !== null && !rule.nth.has(rule.matchCount)) continue
      rule.injectedCount += 1
      return { rule, ordinal: rule.matchCount }
    }
    return null
  }

  _rewriteDestination(rawDest) {
    try {
      const d = new URL(rawDest)
      if (this._origin && d.origin === this._origin) {
        return `${this._upstream.origin}${this._upstream.basePath}${d.pathname}${d.search}`
      }
      return rawDest
    } catch {
      if (typeof rawDest === 'string' && rawDest.startsWith('/')) {
        return this._upstream.baseNoSlash + rawDest
      }
      return rawDest
    }
  }

  _handle(req, res) {
    const method = String(req.method || 'GET').toUpperCase()
    const p = safePath(req.url)
    const signature = `${method} ${p}`
    const attempt = (this._attemptCounters.get(signature) || 0) + 1
    this._attemptCounters.set(signature, attempt)
    const at = Date.now()
    const declaredRaw = req.headers['content-length']
    const declared =
      typeof declaredRaw === 'string' && /^\d+$/.test(declaredRaw) ? Number(declaredRaw) : null
    const ev = {
      seq: ++this._eventSeq,
      at,
      method,
      path: p,
      attempt,
      injected: false,
      status: null,
      upstreamStatus: null,
      retryAfter: null,
      ruleId: null,
      ruleMatch: null,
      requestBytes: 0,
      requestContentLength: declared,
      responseBytes: 0,
      done: false,
      completedAt: null,
      aborted: false,
      error: null
    }
    this._events.push(ev)

    if (this._closed) {
      ev.status = 503
      ev.injected = true
      ev.done = true
      ev.completedAt = Date.now()
      try {
        res.writeHead(503, { 'Content-Length': '0', Connection: 'close' })
        res.end()
      } catch {
        /* ignore */
      }
      return
    }

    const picked = this._pickRule(method, p)
    if (picked) {
      const { rule, ordinal } = picked
      ev.injected = true
      ev.status = rule.status
      ev.retryAfter = rule.retryAfter ?? null
      ev.ruleId = rule.id
      ev.ruleMatch = ordinal
      const headers = {}
      for (const [k, v] of Object.entries(rule.headers)) headers[k] = v
      if (rule.retryAfter !== undefined) headers['Retry-After'] = rule.retryAfter
      headers['Content-Length'] = String(rule.body.length)
      headers['Connection'] = 'close'
      const finishInjected = () => {
        if (ev.done) return
        ev.responseBytes = rule.body.length
        ev.done = true
        ev.completedAt = Date.now()
      }
      req.on('error', () => {
        /* 本地引用响应时客户端提前断开属于预期 */
      })
      res.on('finish', finishInjected)
      res.on('close', finishInjected)
      // 丢弃未读请求体，避免半截上传占住连接；不转发任何字节到上游。
      req.resume()
      try {
        res.writeHead(rule.status, headers)
        res.end(rule.body)
      } catch {
        finishInjected()
      }
      return
    }

    const headers = {}
    for (const [rawName, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      const lower = rawName.toLowerCase()
      if (lower === 'host' || HOP_BY_HOP.has(lower)) continue
      if (lower === 'destination') {
        const dest = Array.isArray(value) ? value[0] : value
        if (typeof dest === 'string') headers['Destination'] = this._rewriteDestination(dest)
        continue
      }
      headers[rawName] = value
    }
    headers['Host'] = this._upstream.host

    const rawUrl = typeof req.url === 'string' && req.url.length > 0 ? req.url : '/'
    const upstreamPath =
      this._upstream.basePath + (rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`)
    const transport = this._upstream.protocol === 'https:' ? https : http

    let reqBytes = 0
    let resBytes = 0
    let upstreamResRef = null
    let finalized = false
    const finalize = () => {
      if (finalized) return
      finalized = true
      ev.requestBytes = reqBytes
      ev.responseBytes = resBytes
      ev.done = true
      ev.completedAt = Date.now()
    }

    const reqCounter = new Transform({
      transform(chunk, _enc, cb) {
        reqBytes += chunk.length
        cb(null, chunk)
      }
    })
    reqCounter.on('error', () => {
      /* 由 req/res 的 close 统一收尾 */
    })

    const upstreamReq = transport.request(
      {
        protocol: this._upstream.protocol,
        hostname: this._upstream.hostname,
        port: this._upstream.port,
        method,
        path: upstreamPath,
        headers,
        agent: false
      },
      (upstreamRes) => {
        upstreamResRef = upstreamRes
        ev.upstreamStatus = upstreamRes.statusCode ?? null
        ev.status = upstreamRes.statusCode ?? null
        if (ev.aborted) {
          try {
            upstreamRes.destroy()
          } catch {
            /* ignore */
          }
          return
        }
        const resCounter = new Transform({
          transform(chunk, _enc, cb) {
            resBytes += chunk.length
            cb(null, chunk)
          }
        })
        resCounter.on('error', () => {
          /* 由 res 的 close 统一收尾 */
        })
        upstreamRes.on('error', (err) => {
          ev.error = safeErrorCode(err)
          try {
            res.destroy()
          } catch {
            /* ignore */
          }
        })
        upstreamRes.on('aborted', () => {
          ev.aborted = true
          try {
            res.destroy()
          } catch {
            /* ignore */
          }
        })
        try {
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers)
        } catch {
          ev.error = 'write_head_failed'
          try {
            upstreamRes.destroy()
          } catch {
            /* ignore */
          }
          try {
            res.destroy()
          } catch {
            /* ignore */
          }
          return
        }
        upstreamRes.pipe(resCounter).pipe(res)
      }
    )

    upstreamReq.on('error', (err) => {
      ev.error = safeErrorCode(err)
      if (!res.headersSent) {
        ev.status = 502
        try {
          res.writeHead(502, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Length': '0',
            Connection: 'close'
          })
          res.end()
        } catch {
          /* ignore */
        }
      } else {
        try {
          res.destroy()
        } catch {
          /* ignore */
        }
      }
      finalize()
    })

    req.on('error', () => {
      try {
        upstreamReq.destroy()
      } catch {
        /* ignore */
      }
    })
    req.on('aborted', () => {
      ev.aborted = true
      try {
        upstreamReq.destroy()
      } catch {
        /* ignore */
      }
      if (upstreamResRef) {
        try {
          upstreamResRef.destroy()
        } catch {
          /* ignore */
        }
      }
    })
    res.on('finish', () => {
      finalize()
    })
    res.on('close', () => {
      if (!res.writableFinished) {
        ev.aborted = true
        try {
          upstreamReq.destroy()
        } catch {
          /* ignore */
        }
        if (upstreamResRef) {
          try {
            upstreamResRef.destroy()
          } catch {
            /* ignore */
          }
        }
        try {
          reqCounter.destroy()
        } catch {
          /* ignore */
        }
        finalize()
      } else {
        finalize()
      }
    })

    // 流式转发：请求体边读边送上游，响应体边收边回客户端，不整包缓冲。
    req.pipe(reqCounter).pipe(upstreamReq)
  }

  async close() {
    if (!this._server) {
      this._closed = true
      return
    }
    if (this._closing) return this._closing
    this._closed = true
    const server = this._server
    this._closing = new Promise((resolve) => {
      let settled = false
      let fallback = null
      const finish = () => {
        if (settled) return
        settled = true
        if (fallback) clearTimeout(fallback)
        resolve()
      }
      try {
        server.close(() => finish())
      } catch {
        finish()
      }
      for (const socket of this._sockets) {
        try {
          socket.destroy()
        } catch {
          /* ignore */
        }
      }
      this._sockets.clear()
      try {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      } catch {
        /* ignore */
      }
      // server.close 在 socket 全销毁后应立即回调；仅作为异常环境下的自保上限。
      fallback = setTimeout(finish, 5000)
      fallback.unref?.()
    })
    await this._closing
    this._server = null
    this._closing = null
  }
}

function formatProxyEvent(e) {
  const retry =
    e.retryAfter !== null && e.retryAfter !== undefined ? ` retryAfter=${e.retryAfter}` : ''
  const mode = e.injected
    ? ` injected=true rule=${e.ruleId} match=${e.ruleMatch}`
    : ` forwarded=true upstream=${e.upstreamStatus}`
  const flags =
    (e.aborted ? ' aborted=true' : '') + (e.error ? ` error=${e.error}` : '')
  return (
    `#${e.seq} at=${new Date(e.at).toISOString()} ${e.method} ${e.path}` +
    ` attempt=${e.attempt} status=${e.status}${mode}${retry}` +
    ` reqBytes=${e.requestBytes}/cl=${e.requestContentLength} respBytes=${e.responseBytes}` +
    `${flags}${e.done ? '' : ' done=false'}`
  )
}

module.exports = {
  FaultInjectingWebDavProxy,
  formatProxyEvent
}

// 只读探针（项目内，独立 Electron 主进程入口）：仅 GET 原始远端根的 manifest.json / manifest.prev.json。
// 凭据只在本进程内存中解密用于 Basic 头，不写入日志或返回值。
const fs = require('fs')
const path = require('path')
const http = require('http')
const https = require('https')
const { app, safeStorage } = require('electron')
const say = (s) => process.stdout.write('[probe] ' + s + '\n')
// safeStorage 的密钥位于应用自己的 userData/Local State；只复用目录，不写窗口或配置。
app.setPath('userData', path.join(process.env.APPDATA, 'LZ Manager'))

function get(u, auth, redirects = 0) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    const timer = setTimeout(() => finish({ error: 'overall-timeout' }), 25000)
    try {
      const mod = u.protocol === 'https:' ? https : http
      const headers = { Accept: 'application/json', Connection: 'close' }
      if (auth) headers.Authorization = auth
      const req = mod.request(u, { method: 'GET', headers, timeout: 15000 }, (r) => {
        if ([301, 302, 303, 307, 308].includes(r.statusCode) && r.headers.location && redirects < 5) {
          r.resume()
          const next = new URL(r.headers.location, u)
          if (next.protocol !== 'http:' && next.protocol !== 'https:') { clearTimeout(timer); return finish({ error: 'unsupported-redirect-protocol' }) }
          clearTimeout(timer)
          // 与客户端一致：跨源重定向不携带 Authorization
          return get(next, next.origin === u.origin ? auth : undefined, redirects + 1).then(finish)
        }
        const chunks = []
        r.on('data', (c) => chunks.push(c))
        r.on('end', () => { clearTimeout(timer); finish({ status: r.statusCode, redirects, body: Buffer.concat(chunks).toString('utf8') }) })
        r.on('error', (e) => { clearTimeout(timer); finish({ error: e.code || e.name }) })
      })
      req.on('timeout', () => { req.destroy(); clearTimeout(timer); finish({ error: 'request-timeout' }) })
      req.on('error', (e) => { clearTimeout(timer); finish({ error: e.code || e.name || 'request-error' }) })
      req.end()
    } catch (e) { clearTimeout(timer); finish({ error: e.code || e.name || 'sync-error' }) }
  })
}

function summarize(raw) {
  try {
    const m = JSON.parse(raw)
    const entries = m.entries || {}
    return {
      schemaVersion: m.schemaVersion, gameId: m.gameId, revision: m.revision, updatedAt: m.updatedAt,
      entryCount: Object.keys(entries).length,
      entries: Object.entries(entries).map(([k, e]) => ({ modKey: k, deleted: e.deleted === true, archiveId: e.archiveId, archivedAt: e.archivedAt, metaUpdatedAt: e.metaUpdatedAt, deletedAt: e.deletedAt || null }))
    }
  } catch { return { parseError: true, length: raw.length } }
}

app.whenReady().then(async () => {
  try {
    say('ready')
    const appData = path.join(process.env.APPDATA, 'LZ Manager')
    const cfg = JSON.parse(fs.readFileSync(path.join(appData, 'config.json'), 'utf8')).cloudArchive
    const env = JSON.parse(fs.readFileSync(path.join(appData, 'cloud-secrets.bin'), 'utf8'))
    say('config loaded remoteBasePath=' + cfg.remoteBasePath + ' secureAvailable=' + safeStorage.isEncryptionAvailable())
    const pw = safeStorage.decryptString(Buffer.from(env.webdavPasswordCipher, 'base64'))
    const auth = 'Basic ' + Buffer.from(`${cfg.username}:${pw}`, 'utf8').toString('base64')
    const build = (rel) => {
      const u = new URL(cfg.webdavUrl)
      const parts = [...u.pathname.split('/').filter(Boolean), ...cfg.remoteBasePath.split('/').filter(Boolean), ...rel.split('/').filter(Boolean)]
      u.pathname = '/' + parts.map((s) => encodeURIComponent(s)).join('/')
      u.search = ''
      return u
    }
    const main = await get(build('zzz/manifest.json'), auth)
    say('main fetched ' + (main.error || ('status=' + main.status)))
    const prev = await get(build('zzz/manifest.prev.json'), auth)
    say('prev fetched ' + (prev.error || ('status=' + prev.status)))
    const out = {
      manifest: main.error ? main : { status: main.status, ...(main.status === 200 ? summarize(main.body) : {}) },
      prev: prev.error ? prev : { status: prev.status, ...(prev.status === 200 ? summarize(prev.body) : {}) }
    }
    say(JSON.stringify(out, null, 2))
  } catch (e) {
    say('FAILED ' + (e && (e.code || e.name) ? (e.code || e.name) : 'unknown') + ': ' + String(e && e.message).slice(0, 120))
    process.exitCode = 1
  }
  app.quit()
})
setTimeout(() => { say('outer-timeout'); process.exit(2) }, 70000).unref()

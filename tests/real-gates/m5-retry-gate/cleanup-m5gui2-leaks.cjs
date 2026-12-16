// 一次性清理脚本（项目内）：经应用自身 IPC 在专用测试根 /LZManagerArchive-M5fix2check
// 清理 run6 失败路径因 finally 顺序错误而遗留的三个本轮自建合成归档，并只读核对测试根 blob 基线。
// 不读取、不打印任何凭据或 webdavUrl；写入仅指向专用测试根；finally 恢复维护者原始非敏感配置。
const fs = require('fs')
const path = require('path')
const { _electron: electron } = require(path.join(__dirname, '..', 'playwright-smoke', 'node_modules', 'playwright'))

const WORKTREE = process.env.LZ_REPO_ROOT ?? path.resolve(__dirname, '..', '..', '..')
const TEST_ROOT = '/LZManagerArchive-M5fix2check'
const ORIG_ROOT = '/LZManagerArchive'
// 待清理条目名由命令行传入（只允许本次 M5GUI_ 合成前缀，防止误删真实归档）
const LEAKED = process.argv.slice(2)
if (LEAKED.length === 0 || LEAKED.some((n) => !/^M5GUI_[a-z0-9]+_[A-Z0-9]+$/.test(n))) {
  console.error('[cleanup-leaks] 需要传入 1 个或多个 M5GUI_* 合成归档名')
  process.exit(2)
}
const KNOWN_CLOUD_KEYS = [
  'getSecretStatus', 'setSecrets', 'testConnection', 'archiveMod', 'restoreMod',
  'deleteRemoteArchive', 'pullManifest', 'syncDirtyMeta', 'retryManualRecovery',
  'getQueueState', 'cancelTask', 'onProgress', 'onStateChanged'
]
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const app = await electron.launch({
    executablePath: path.join(WORKTREE, 'node_modules', 'electron', 'dist', 'electron.exe'),
    args: [path.join(WORKTREE, 'dist', 'main', 'index.cjs')],
    cwd: WORKTREE,
    timeout: 30000
  })
  const proc = app.process()
  let exited = proc.exitCode !== null
  proc.once('exit', () => { exited = true })
  let original = null
  try {
    const win = await app.firstWindow()
    await win.waitForLoadState('domcontentloaded')
    original = await win.evaluate(async () => {
      const cfg = await window.lz.getConfig()
      const ca = (cfg && cfg.cloudArchive) || {}
      return {
        activeGameId: cfg && cfg.activeGameId,
        remoteBasePath: ca.remoteBasePath,
        uploadLimitKBps: ca.uploadLimitKBps,
        pauseWhenGameRunning: ca.pauseWhenGameRunning,
        webdavUrl: typeof ca.webdavUrl === 'string' ? ca.webdavUrl : ''
      }
    })
    console.log('[cleanup-leaks] 原始非敏感字段: ' + JSON.stringify({
      activeGameId: original.activeGameId,
      remoteBasePath: original.remoteBasePath,
      uploadLimitKBps: original.uploadLimitKBps,
      pauseWhenGameRunning: original.pauseWhenGameRunning,
      webdavUrlLen: original.webdavUrl.length
    }))
    if (original.remoteBasePath !== ORIG_ROOT) throw new Error('unexpected original remoteBasePath')

    const scan = async () => win.evaluate(async (knownArr) => {
      const cloud = window.lz.cloud
      const known = new Set(knownArr)
      const key = Object.keys(cloud).find((k) => typeof cloud[k] === 'function' && !known.has(k))
      if (!key) return { error: 'scan method not found' }
      const r = await cloud[key]({ gameId: 'zzz', dryRun: true, ignoreGraceWindow: true })
      if (!r || !r.ok) return { error: JSON.stringify(r) }
      const d = r.data || {}
      return {
        scannedCount: d.scannedCount, orphanCount: d.orphanCount, deletedCount: d.deletedCount,
        skippedRecentCount: d.skippedRecentCount, freedBytes: d.freedBytes,
        errors: Array.isArray(d.errors) ? d.errors.length : d.errors
      }
    }, KNOWN_CLOUD_KEYS)

    try {
      const patched = await win.evaluate(async ({ base }) => {
        const r = await window.lz.updateAppConfig({ cloudArchive: { remoteBasePath: base } })
        const cfg = await window.lz.getConfig()
        return { success: r && r.success === true, remoteBasePath: cfg && cfg.cloudArchive && cfg.cloudArchive.remoteBasePath }
      }, { base: TEST_ROOT })
      console.log('[cleanup-leaks] 切到专用测试根: ' + JSON.stringify(patched))
      if (!patched.success || patched.remoteBasePath !== TEST_ROOT) throw new Error('switch to test root failed')

      const before = await scan()
      console.log('[cleanup-leaks] 清理前测试根 dryRun: ' + JSON.stringify(before))
      for (const name of LEAKED) {
        const r = await win.evaluate(async ({ modId }) => {
          const res = await window.lz.cloud.deleteRemoteArchive({ gameId: 'zzz', modId, deleteLocalSkeleton: false })
          if (!res || !res.ok) return { ok: false, code: res && res.code }
          return { ok: true, deleted: res.data && res.data.deleted, manifestEntryFound: res.data && res.data.manifestEntryFound, localDeleted: res.data && res.data.localDeleted }
        }, { modId: '功能::' + name })
        console.log('[cleanup-leaks] 删除 ' + name + ': ' + JSON.stringify(r))
        if (!r.ok || r.deleted !== true || r.manifestEntryFound !== true) throw new Error('delete own test-root archive failed: ' + name)
      }
      const after = await scan()
      console.log('[cleanup-leaks] 清理后测试根 dryRun: ' + JSON.stringify(after))
      if (after.error || before.error) throw new Error('scan failed')
      if (after.orphanCount !== before.orphanCount) throw new Error('orphan count changed unexpectedly')
      if (after.scannedCount !== before.scannedCount - LEAKED.length) throw new Error('blob count did not drop by exactly ' + LEAKED.length)
      if (after.scannedCount !== 8) throw new Error('test root baseline is not 8: ' + after.scannedCount)
    } finally {
      const restored = await win.evaluate(async (orig) => {
        const lz = window.lz
        const r = await lz.updateAppConfig({ cloudArchive: {
          remoteBasePath: orig.remoteBasePath,
          uploadLimitKBps: orig.uploadLimitKBps,
          pauseWhenGameRunning: orig.pauseWhenGameRunning,
          webdavUrl: orig.webdavUrl
        } })
        const sg = await lz.setActiveGame('zzz')
        const cfg = await lz.getConfig()
        const ca = (cfg && cfg.cloudArchive) || {}
        return {
          success: r && r.success === true,
          setActive: sg && sg.success === true,
          readback: {
            activeGameId: cfg && cfg.activeGameId,
            remoteBasePath: ca.remoteBasePath,
            uploadLimitKBps: ca.uploadLimitKBps,
            pauseWhenGameRunning: ca.pauseWhenGameRunning,
            webdavUrlMatchesOriginal: ca.webdavUrl === orig.webdavUrl
          }
        }
      }, original)
      console.log('[cleanup-leaks] 恢复配置: ' + JSON.stringify(restored))
      if (!restored.success || restored.readback.activeGameId !== 'zzz' || restored.readback.remoteBasePath !== ORIG_ROOT ||
          restored.readback.uploadLimitKBps !== original.uploadLimitKBps || restored.readback.pauseWhenGameRunning !== original.pauseWhenGameRunning ||
          !restored.readback.webdavUrlMatchesOriginal) throw new Error('restore config mismatch')
    }

    // 只读回读磁盘非敏感字段（不输出 webdavUrl）
    const disk = JSON.parse(fs.readFileSync(path.join(process.env.APPDATA, 'LZ Manager', 'config.json'), 'utf8'))
    const diskCa = disk.cloudArchive || {}
    console.log('[cleanup-leaks] 磁盘非敏感字段: ' + JSON.stringify({
      activeGameId: disk.activeGameId, enabled: diskCa.enabled, backendProfile: diskCa.backendProfile,
      remoteBasePath: diskCa.remoteBasePath, uploadLimitKBps: diskCa.uploadLimitKBps,
      pauseWhenGameRunning: diskCa.pauseWhenGameRunning, webdavUrlLen: String(diskCa.webdavUrl || '').length,
      webdavUrlMatchesOriginal: diskCa.webdavUrl === original.webdavUrl
    }))
    if (disk.activeGameId !== 'zzz' || diskCa.remoteBasePath !== ORIG_ROOT || diskCa.pauseWhenGameRunning !== original.pauseWhenGameRunning ||
        diskCa.webdavUrl !== original.webdavUrl) throw new Error('disk config mismatch')

    try {
      await Promise.race([app.evaluate(({ app: a }) => a.exit(0)).catch(() => undefined), sleep(5000)])
    } catch { /* ignore */ }
    for (let i = 0; i < 50 && !exited; i += 1) await sleep(100)
    if (!exited) {
      try { require('child_process').execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }) } catch { /* ignore */ }
      for (let i = 0; i < 30 && !exited; i += 1) await sleep(100)
    }
    console.log('[cleanup-leaks] exited=' + exited + ' exitCode=' + proc.exitCode)
    if (!exited) throw new Error('electron did not exit')
  } finally {
    try { await app.close() } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('[cleanup-leaks] FAILED: ' + (err && err.message ? err.message : String(err)))
  process.exitCode = 1
})

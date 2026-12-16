// 一次性状态回位脚本（项目内）：经应用自身 IPC 把 activeGameId 回位为 zzz、pauseWhenGameRunning 保持维护者原值 true。
// 只读取/回显非敏感字段；不读取、不打印也不改写任何凭据；写入由主进程 ConfigStore 完成。
const path = require('path')
const { _electron: electron } = require(path.join(__dirname, '..', 'playwright-smoke', 'node_modules', 'playwright'))

const WORKTREE = process.env.LZ_REPO_ROOT ?? path.resolve(__dirname, '..', '..', '..')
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
  try {
    console.log('[restore-config] launched pid=' + proc.pid)
    let win = null
    for (let i = 0; i < 300 && !win; i += 1) {
      win = app.windows().find((p) => !p.url().includes('overlay')) || app.windows()[0] || null
      if (!win) await sleep(100)
    }
    if (!win) throw new Error('main window not found')
    console.log('[restore-config] window=' + win.url())
    await win.waitForLoadState('domcontentloaded', { timeout: 15000 })
    for (let i = 0; i < 100; i += 1) {
      const ready = await win.evaluate(() => Boolean(window.lz && window.lz.getConfig)).catch(() => false)
      if (ready) break
      await sleep(100)
    }
    const res = await win.evaluate(async () => {
      const lz = window.lz
      const pick = (cfg) => {
        const ca = (cfg && cfg.cloudArchive) || {}
        return {
          activeGameId: cfg && cfg.activeGameId,
          enabled: ca.enabled,
          backendProfile: ca.backendProfile,
          remoteBasePath: ca.remoteBasePath,
          uploadLimitKBps: ca.uploadLimitKBps,
          pauseWhenGameRunning: ca.pauseWhenGameRunning
        }
      }
      const before = pick(await lz.getConfig())
      // 不能用 AppConfig 直写 activeGameId：必须走 applyActiveGame（config:setActiveGame）同步各服务并落盘
      const sg = await lz.setActiveGame('zzz')
      const r = await lz.updateAppConfig({ cloudArchive: { pauseWhenGameRunning: true } })
      const after = pick(await lz.getConfig())
      return { before, setActive: sg, success: r && r.success === true, after }
    })
    console.log('[restore-config] ' + JSON.stringify(res))
    if (!res.success || !res.setActive || !res.setActive.success || res.after.pauseWhenGameRunning !== true || res.after.activeGameId !== 'zzz') {
      throw new Error('restore failed')
    }
    await sleep(300)
    const before = await win.evaluate(() => window.lz.getConfig())
    if (!before || before.activeGameId !== 'zzz' || !before.cloudArchive || before.cloudArchive.pauseWhenGameRunning !== true) {
      throw new Error('readback after write mismatch')
    }
    try {
      await Promise.race([
        app.evaluate(({ app: a }) => a.exit(0)).catch(() => undefined),
        sleep(5000)
      ])
    } catch { /* ignore */ }
    for (let i = 0; i < 50 && !exited; i += 1) await sleep(100)
    if (!exited) {
      try { require('child_process').execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }) } catch { /* ignore */ }
      for (let i = 0; i < 30 && !exited; i += 1) await sleep(100)
    }
    console.log('[restore-config] exited=' + exited + ' exitCode=' + proc.exitCode)
    if (!exited) throw new Error('electron did not exit')
  } finally {
    try { await app.close() } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('[restore-config] FAILED: ' + (err && err.message ? err.message : String(err)))
  process.exitCode = 1
})

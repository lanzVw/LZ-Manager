import { test, expect, _electron as electron } from '@playwright/test'
import type { ElectronApplication, Page, Locator } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync, execSync, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'

/**
 * M5 云端冷归档 Overlay 门禁 G7 / G8（隔离 profile 的真实 Electron）。
 *
 * 覆盖（只测用户路径，不用 helper 单测冒充）：
 *  G7-a）Overlay 网格中已归档骨架显示「已归档」角标与置灰开关；点击其切换路径不触发
 *        mods:toggle，磁盘/元数据逐字节不变，toast 为「已归档，请在主界面从云端恢复」；
 *  G7-b）渲染层合成键盘事件（ArrowUp/Down + Enter，CDP Input.dispatchKeyEvent，非 OS 全局
 *        热键、非物理手柄）落到同一归档拦截分支，磁盘不变；手柄轮询路径未在自动化中覆盖；
 *  G7-c）主进程→渲染进程 cloud:stateChanged（本测试直接 webContents.send 合成，因隔离环境
 *        禁止发真实远端归档/恢复）驱动 Overlay 重扫：外部伪装归档后立即置灰拦截，外部伪装
 *        恢复后立即解除拦截并走真实 mods:toggle。
 *  G8）通过 Overlay 底部预设胶囊的真实点击触发 presets:apply（archivedStrategy='skip'）：
 *      归档项保留、不恢复、不误报「已生效」；失效引用与本地目录占用失败分别验证部分生效
 *      文案/失败汇总、activePresetId 不被提前写入；全部生效时仍正常标记已生效。
 *
 * 隔离红线：
 *  - 整个被测 Electron 进程的 APPDATA / LOCALAPPDATA / TEMP / TMP 指向本 run 临时目录；
 *    合成 config（游戏路径为空、Persist Bridge 关闭、云归档关闭且 URL/用户名为空、无凭据）、
 *    合成 Mod 根、合成 presets 全在该目录内；真实 %APPDATA%\LZ Manager、真实 Mod、真实远端
 *    一律不读不写不复制。
 *  - 启动前确认没有其它 electron.exe；发现即失败且不杀。只关闭/终止本测试启动的 PID 树。
 *  - 证据日志/截图写入 Git 忽略的 LZ_EVIDENCE_DIR（默认 tests/real-gates/evidence/m5-overlay）。
 *  - 不新增任何产品后门；仅对隔离进程内的 ipcMain 内部 handler 查找做测试侧只读观察
 *    （失败时降级为行为断言并如实记日志），以及页内挂 MutationObserver 记录 toast 文本。
 */

test.use({ trace: 'off', video: 'off' })

const WORKTREE =
  process.env.LZ_REPO_ROOT ?? path.resolve(__dirname, '..', '..', '..', '..')
const EVIDENCE_DIR =
  process.env.LZ_EVIDENCE_DIR ?? path.resolve(__dirname, '..', '..', 'evidence', 'm5-overlay')
const EXPECTED_HEAD = process.env.LZ_EXPECTED_HEAD ?? ''

// 短标签：避免 Windows MAX_PATH 在临时 Chromium profile 深层目录上超限
const RUN_TAG = `${Date.now().toString(36)}-${process.pid}`
const TEMP_ROOT = path.join(EVIDENCE_DIR, `p-${RUN_TAG}`)
const ROAMING_DIR = path.join(TEMP_ROOT, 'AppData', 'Roaming')
const LOCAL_DIR = path.join(TEMP_ROOT, 'AppData', 'Local')
const TEMP_DIR = path.join(TEMP_ROOT, 'tmp')
const USER_DATA_DIR = path.join(ROAMING_DIR, 'LZ Manager')
const CONFIG_PATH = path.join(USER_DATA_DIR, 'config.json')
const PRESETS_PATH = path.join(USER_DATA_DIR, 'presets.json')
const CLOUD_SECRETS_PATH = path.join(USER_DATA_DIR, 'cloud-secrets.bin')
const CLOUD_WAL_DIR = path.join(USER_DATA_DIR, 'cloud-wal')
const CLOUD_CACHE_DIR = path.join(USER_DATA_DIR, 'cloud-cache')
const MODS_ROOT = path.join(TEMP_ROOT, 'Mods')
const CHAR_DIR = path.join(MODS_ROOT, '安比')
const LOG_PATH = path.join(EVIDENCE_DIR, `m5overlay-${RUN_TAG}.log`)

const MAIN_ENTRY = path.join(WORKTREE, 'dist', 'main', 'index.cjs')
const PRELOAD_ENTRY = path.join(WORKTREE, 'dist', 'preload', 'index.cjs')
const RENDERER_HTML = path.join(WORKTREE, 'dist', 'renderer', 'index.html')
const ELECTRON_EXE = path.join(WORKTREE, 'node_modules', 'electron', 'dist', 'electron.exe')

const GAME_ID = 'zzz'
const CHAR_NAME = '安比'
const ARCHIVE_TOAST = '已归档，请在主界面从云端恢复'
const SYNTHETIC_NOW = '2026-01-01T00:00:00.000Z'

const MOD_NAMES = [
  'Archived_A',
  'Event_Mod',
  'Extra_Enabled',
  'Apply_Target',
  'Locked_Mod',
  'Clean_Enable'
]

const PRESETS = [
  {
    id: 'preset-archived-skip',
    name: '存档跳过',
    description: 'M5 Overlay 隔离夹具：普通项启用 + 归档骨架引用（应 skip 不恢复）',
    mods: [
      { characterName: CHAR_NAME, modName: 'Apply_Target', enabled: true },
      { characterName: CHAR_NAME, modName: 'Archived_A', enabled: true }
    ],
    createdAt: SYNTHETIC_NOW,
    updatedAt: SYNTHETIC_NOW
  },
  {
    id: 'preset-missing-ref',
    name: '缺失引用',
    description: 'M5 Overlay 隔离夹具：含不存在的 Mod 引用',
    mods: [
      { characterName: CHAR_NAME, modName: 'Apply_Target', enabled: true },
      { characterName: CHAR_NAME, modName: 'Missing_Ghost', enabled: true }
    ],
    createdAt: SYNTHETIC_NOW,
    updatedAt: SYNTHETIC_NOW
  },
  {
    id: 'preset-failure-summary',
    name: '失败汇总',
    description: 'M5 Overlay 隔离夹具：被本地目录占用导致切换失败 + 归档跳过',
    mods: [
      { characterName: CHAR_NAME, modName: 'Locked_Mod', enabled: true },
      { characterName: CHAR_NAME, modName: 'Archived_A', enabled: true }
    ],
    createdAt: SYNTHETIC_NOW,
    updatedAt: SYNTHETIC_NOW
  },
  {
    id: 'preset-full-apply',
    name: '完全生效',
    description: 'M5 Overlay 隔离夹具：仅启用一个普通项，可完全落地',
    mods: [{ characterName: CHAR_NAME, modName: 'Clean_Enable', enabled: true }],
    createdAt: SYNTHETIC_NOW,
    updatedAt: SYNTHETIC_NOW
  }
]

function log(message: string): void {
  const line = `[${new Date().toISOString()}] ${message}`
  try {
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true })
    fs.appendFileSync(LOG_PATH, `${line}\n`, 'utf8')
  } catch {
    /* 日志写入失败不阻断门禁 */
  }
  console.log(line)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function normPath(p: string): string {
  return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase()
}

function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function readJson(filePath: string): any {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

function writeJson(filePath: string, data: any): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8')
}

type TreeEntry = {
  rel: string
  type: 'dir' | 'file'
  mtimeMs: number
  size?: number
  sha256?: string
}

function snapshotTree(root: string): TreeEntry[] {
  const out: TreeEntry[] = []
  if (!fs.existsSync(root)) return out
  const walk = (absDir: string, relDir: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      const abs = path.join(absDir, ent.name)
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name
      try {
        const st = fs.statSync(abs)
        if (ent.isDirectory()) {
          out.push({ rel, type: 'dir', mtimeMs: st.mtimeMs })
          walk(abs, rel)
        } else if (ent.isFile()) {
          out.push({
            rel,
            type: 'file',
            mtimeMs: st.mtimeMs,
            size: st.size,
            sha256: sha256Hex(fs.readFileSync(abs))
          })
        }
      } catch {
        /* 并发删除的条目忽略 */
      }
    }
  }
  walk(root, '')
  return out
}

function takeProductSnapshot(): any {
  return {
    mods: snapshotTree(MODS_ROOT),
    config: fs.existsSync(CONFIG_PATH) ? fs.readFileSync(CONFIG_PATH, 'utf8') : null,
    presets: fs.existsSync(PRESETS_PATH) ? fs.readFileSync(PRESETS_PATH, 'utf8') : null,
    cloudSecretsExists: fs.existsSync(CLOUD_SECRETS_PATH),
    cloudWal: snapshotTree(CLOUD_WAL_DIR),
    cloudCache: snapshotTree(CLOUD_CACHE_DIR)
  }
}

async function pollUntil<T>(
  fn: () => Promise<T | null | undefined | false | 0 | ''>,
  timeoutMs: number,
  intervalMs: number,
  label: string
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastErr = ''
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value as T
    } catch (err: any) {
      lastErr = String(err?.message || err)
    }
    await sleep(intervalMs)
  }
  throw new Error(
    `pollUntil 超时(${timeoutMs}ms): ${label}${lastErr ? `; 最后错误=${lastErr}` : ''}`
  )
}

function tasklistElectron(): string {
  try {
    return execSync('tasklist /FI "IMAGENAME eq electron.exe" /FO CSV /NH', {
      encoding: 'utf8',
      windowsHide: true
    })
  } catch (err) {
    return `(tasklist 失败: ${String(err)})`
  }
}

function hasElectronProcess(output: string): boolean {
  if (!/electron\.exe/i.test(output)) return false
  if (/没有运行|No tasks are running/i.test(output)) return false
  if (/^INFO:/i.test(output.trim())) return false
  return true
}

function tasklistPid(pid: number): string {
  try {
    return execSync(`tasklist /FI "PID eq ${pid}" /FO CSV /NH`, {
      encoding: 'utf8',
      windowsHide: true
    })
  } catch (err) {
    return `(tasklist 失败: ${String(err)})`
  }
}

function git(args: string[]): string {
  try {
    return execFileSync('git', ['-C', WORKTREE, ...args], {
      encoding: 'utf8',
      windowsHide: true
    }).trim()
  } catch (err) {
    return `(git 失败: ${String(err)})`
  }
}

function writeNormalModFixture(dir: string, name: string): void {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'mod.ini'),
    `[Constants]\nname = ${name}\n; M5 Overlay gate synthetic fixture (isolated profile)\n`,
    'utf8'
  )
  writeJson(path.join(dir, 'mod.json'), {
    name,
    author: 'M5 Overlay Gate Fixture',
    version: '1.0.0',
    description: 'Synthetic isolated fixture; no real game resources',
    createdAt: SYNTHETIC_NOW,
    updatedAt: SYNTHETIC_NOW
  })
}

function makeArchivedMeta(name: string): any {
  return {
    schemaVersion: 1,
    status: 'archived',
    archiveId: `synthetic-archive-${name}`,
    archiveSha256: sha256Hex(`M5-overlay-synthetic-archive:${name}`),
    contentFingerprint: sha256Hex(`M5-overlay-synthetic-content:${name}`),
    archiveSize: 1234,
    unpackedSize: 2345,
    unpackedFileCount: 2,
    archivedAt: SYNTHETIC_NOW,
    metaUpdatedAt: SYNTHETIC_NOW,
    metaDirty: false
  }
}

function writeArchivedSkeletonFixture(dir: string, name: string): void {
  fs.mkdirSync(dir, { recursive: true })
  writeJson(path.join(dir, 'mod.json'), {
    name,
    author: 'M5 Overlay Gate Fixture',
    version: '1.0.0',
    description: 'Synthetic archived skeleton (isolated fixture)',
    createdAt: SYNTHETIC_NOW,
    updatedAt: SYNTHETIC_NOW,
    cloudArchive: makeArchivedMeta(name)
  })
}

function simulateExternalArchive(enabledDir: string, disabledDir: string, name: string): void {
  fs.renameSync(enabledDir, disabledDir)
  const ini = path.join(disabledDir, 'mod.ini')
  if (fs.existsSync(ini)) fs.unlinkSync(ini)
  const metaPath = path.join(disabledDir, 'mod.json')
  const meta = fs.existsSync(metaPath) ? readJson(metaPath) : { name }
  meta.cloudArchive = makeArchivedMeta(name)
  writeJson(metaPath, meta)
}

function prepareIsolatedFixtures(): void {
  if (fs.existsSync(TEMP_ROOT)) {
    throw new Error(`临时隔离目录已存在，拒绝覆盖: ${TEMP_ROOT}`)
  }
  fs.mkdirSync(USER_DATA_DIR, { recursive: true })
  fs.mkdirSync(LOCAL_DIR, { recursive: true })
  fs.mkdirSync(TEMP_DIR, { recursive: true })
  fs.mkdirSync(CHAR_DIR, { recursive: true })

  const config = {
    activeGameId: GAME_ID,
    games: [
      {
        id: GAME_ID,
        name: '隔离验收-绝区零',
        shortName: '隔离验收',
        description: 'M5 Overlay gate synthetic isolated profile',
        gamePath: '',
        modFolderPath: MODS_ROOT,
        modLoaderPath: '',
        launchMode: 'ZZMI'
      }
    ],
    characterUsage: {},
    exclusivityMode: 'off',
    enableOptionAExclusive: false,
    overlayHotkey: 'Ctrl+Alt+Shift+F12',
    persistBridgeEnabled: false,
    persistBridgeCacheSize: 0,
    closeAction: 'quit',
    cloudArchive: {
      enabled: false,
      backendProfile: 'standard_webdav',
      webdavUrl: '',
      remoteBasePath: '/M5OverlaySyntheticNeverUsed',
      username: '',
      deviceId: `synthetic-device-${RUN_TAG}`,
      uploadLimitKBps: 0,
      pauseWhenGameRunning: true,
      autoSyncMetaOnChange: false,
      compressionLevel: 0
    }
  }
  writeJson(CONFIG_PATH, config)
  writeJson(PRESETS_PATH, {
    presetsByGame: {
      [GAME_ID]: {
        presets: PRESETS,
        activePresetId: null
      }
    }
  })

  writeArchivedSkeletonFixture(path.join(CHAR_DIR, 'DISABLED_Archived_A'), 'Archived_A')
  writeNormalModFixture(path.join(CHAR_DIR, 'Event_Mod'), 'Event_Mod')
  writeNormalModFixture(path.join(CHAR_DIR, 'Extra_Enabled'), 'Extra_Enabled')
  writeNormalModFixture(path.join(CHAR_DIR, 'DISABLED_Apply_Target'), 'Apply_Target')
  writeNormalModFixture(path.join(CHAR_DIR, 'DISABLED_Locked_Mod'), 'Locked_Mod')
  writeNormalModFixture(path.join(CHAR_DIR, 'DISABLED_Clean_Enable'), 'Clean_Enable')
}

function buildLaunchEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value
  }
  // Playwright 传入 env 时会整包替换进程环境；这里保留必要系统变量，仅重定向隔离目录
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase()
    if (upper === 'ELECTRON_RUN_AS_NODE' || upper === 'NODE_OPTIONS') delete env[key]
    if (upper === 'APPDATA' || upper === 'LOCALAPPDATA' || upper === 'TEMP' || upper === 'TMP') {
      delete env[key]
    }
  }
  env.APPDATA = ROAMING_DIR
  env.LOCALAPPDATA = LOCAL_DIR
  env.TEMP = TEMP_DIR
  env.TMP = TEMP_DIR
  env.NODE_ENV = 'production'
  return env
}

function attachPageLogging(page: Page, tag: string): void {
  page.on('console', (msg) => {
    if (msg.type() === 'error' || msg.type() === 'warning') {
      log(`[console:${tag}:${msg.type()}] ${msg.text()}`)
    }
  })
  page.on('pageerror', (err) => log(`[pageerror:${tag}] ${String(err?.message || err)}`))
}

async function waitForPage(
  app: ElectronApplication,
  predicate: (page: Page) => boolean,
  timeoutMs: number,
  label: string
): Promise<Page> {
  return pollUntil(
    async () => app.windows().find(predicate) || null,
    timeoutMs,
    100,
    label
  )
}

function cardByMod(page: Page, modName: string): Locator {
  return page
    .locator('div.group')
    .filter({ has: page.locator(`h4[title="${modName}"]`) })
}

async function readSwitchState(card: Locator): Promise<{
  className: string
  title: string | null
  opacity: number
}> {
  return card
    .locator('.lz-switch')
    .first()
    .evaluate((el) => ({
      className: el.className,
      title: el.getAttribute('title'),
      opacity: Number(getComputedStyle(el).opacity)
    }))
}

function hasClassToken(className: string, token: string): boolean {
  return className.split(/\s+/).includes(token)
}

async function shot(page: Page, name: string): Promise<string> {
  const file = path.join(EVIDENCE_DIR, `m5overlay-${RUN_TAG}-${name}.png`)
  await page.screenshot({ path: file })
  const size = fs.statSync(file).size
  log(`[screenshot] ${file} (${size} bytes)`)
  expect(size).toBeGreaterThan(0)
  return file
}

async function installToastObserver(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as any
    if (w.__m5ToastObserverInstalled) return
    w.__m5ToastHistory = []
    const record = () => {
      const el = document.querySelector('div.absolute.z-50')
      const text = el ? (el.textContent || '').trim() : ''
      if (!text) return
      const history = w.__m5ToastHistory as string[]
      if (history[history.length - 1] !== text) history.push(text)
    }
    const obs = new MutationObserver(record)
    obs.observe(document.body, { childList: true, subtree: true, characterData: true })
    w.__m5ToastObserver = obs
    w.__m5ToastObserverInstalled = true
    record()
  })
}

async function resetToastHistory(page: Page): Promise<void> {
  await page.evaluate(() => {
    ;(window as any).__m5ToastHistory = []
  })
}

async function getToastHistory(page: Page): Promise<string[]> {
  return page.evaluate(() => [...(((window as any).__m5ToastHistory as string[]) || [])])
}

async function getCurrentToast(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const el = document.querySelector('div.absolute.z-50')
    const text = el ? (el.textContent || '').trim() : ''
    return text || null
  })
}

async function waitForToastWhere(
  page: Page,
  predicate: (toast: string) => boolean,
  label: string,
  timeoutMs = 8000
): Promise<string> {
  return pollUntil(
    async () => {
      const history = await getToastHistory(page)
      for (const toast of history) {
        if (predicate(toast)) return toast
      }
      return null
    },
    timeoutMs,
    25,
    `等待 toast(${label})，当前历史=${JSON.stringify(await getToastHistory(page))}`
  )
}

async function waitToastCleared(page: Page, timeoutMs = 6000): Promise<void> {
  await pollUntil(
    async () => ((await getCurrentToast(page)) === null ? true : null),
    timeoutMs,
    40,
    'toast 自动消失'
  )
}

async function installInvokeSpy(
  app: ElectronApplication
): Promise<{ installed: boolean; strategy: string; detail: any }> {
  const info = await app.evaluate(({ ipcMain }) => {
    const g = globalThis as any
    g.__m5InvokeCalls = []
    const anyMain = ipcMain as any
    const map = anyMain._invokeHandlers
    if (map && typeof map.get === 'function' && typeof map.set === 'function') {
      try {
        if (!map.__m5Wrapped) {
          const origGet = map.get.bind(map)
          map.get = (key: any) => {
            const channel = String(key)
            const handler = origGet(key)
            if (typeof handler !== 'function') return handler
            return (event: any, ...args: any[]) => {
              try {
                if (channel === 'mods:toggle' || channel === 'presets:apply') {
                  g.__m5InvokeCalls.push({
                    channel,
                    args: JSON.parse(JSON.stringify(args))
                  })
                }
              } catch {
                /* 观察失败不影响处理器 */
              }
              return handler(event, ...args)
            }
          }
          map.__m5Wrapped = true
        }
        return {
          installed: true,
          strategy: '_invokeHandlers.get',
          detail: { handlerCount: typeof map.size === 'number' ? map.size : null }
        }
      } catch (err) {
        return {
          installed: false,
          strategy: 'patch_failed',
          detail: { error: String(err) }
        }
      }
    }
    return {
      installed: false,
      strategy: 'unavailable',
      detail: {
        own: Object.getOwnPropertyNames(anyMain),
        proto: Object.getOwnPropertyNames(Object.getPrototypeOf(anyMain)),
        mapType: typeof map
      }
    }
  })
  return info
}

async function clearInvokeCalls(app: ElectronApplication): Promise<void> {
  await app.evaluate(() => {
    ;(globalThis as any).__m5InvokeCalls = []
  })
}

async function getInvokeCalls(
  app: ElectronApplication
): Promise<Array<{ channel: string; args: any[] }>> {
  return app.evaluate(() => {
    const calls = (globalThis as any).__m5InvokeCalls
    return Array.isArray(calls) ? calls.slice() : []
  })
}

async function sendCloudStateEvent(
  app: ElectronApplication,
  payload: { gameId: string; reason: string; affectedModIds: string[] }
): Promise<void> {
  log(
    `[event:synthetic] 主进程→渲染进程 webContents.send('cloud:stateChanged', ${JSON.stringify(
      payload
    )})（模拟真实归档/恢复状态广播，非真实远端）`
  )
  await app.evaluate(({ BrowserWindow }, p) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('cloud:stateChanged', p)
    }
  }, payload)
}

async function startLockChild(dir: string): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    ['-e', "process.send && process.send('ready'); setInterval(() => {}, 1000)"],
    {
      cwd: dir,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true
    }
  )
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('占目录子进程 5s 内未报告 ready'))
    }, 5000)
    const finish = (fn: () => void): void => {
      clearTimeout(timer)
      fn()
    }
    child.once('message', (msg) => {
      if (msg === 'ready') finish(resolve)
    })
    child.once('error', (err) => finish(() => reject(err)))
    child.once('exit', (code) => finish(() => reject(new Error(`占目录子进程提前退出 code=${code}`))))
  })
  // 即使子进程已报告 ready，再留一点时间让 Windows 目录句柄稳定生效
  await sleep(200)
  if (child.exitCode !== null) throw new Error(`占目录子进程已退出 code=${child.exitCode}`)
  return child
}

function stopLockChild(child: ChildProcess | null): Promise<void> {
  return (async () => {
    if (!child || child.exitCode !== null) return
    const pid = child.pid
    log(`[lock-child] 结束自身启动的占目录子进程 pid=${pid}`)
    const exitPromise = new Promise<boolean>((resolve) => {
      let done = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const finish = (exited: boolean): void => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        resolve(exited)
      }
      timer = setTimeout(() => finish(false), 5000)
      child.once('exit', () => finish(true))
    })
    try {
      child.kill()
    } catch {
      /* 下方按 exitCode / taskkill 兜底 */
    }
    const exited = await exitPromise
    if (!exited && child.exitCode === null && pid) {
      log(`[lock-child] child.kill 未退出，taskkill /PID ${pid} /T /F（仅自身启动的锁进程）`)
      try {
        const out = execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          encoding: 'utf8',
          windowsHide: true
        })
        log(`[lock-child] taskkill 输出: ${out.trim().slice(0, 200)}`)
      } catch (err: any) {
        log(`[lock-child] taskkill 异常: ${String(err?.message || err)}`)
      }
      await sleep(500)
    }
  })()
}

function assertNoCloudSideEffects(label: string): void {
  expect(fs.existsSync(CLOUD_SECRETS_PATH), `${label}: 不应生成 cloud-secrets.bin`).toBe(false)
  expect(snapshotTree(CLOUD_WAL_DIR), `${label}: cloud-wal 不应有 WAL 残留`).toEqual([])
  expect(snapshotTree(CLOUD_CACHE_DIR), `${label}: cloud-cache 不应有远端缓存`).toEqual([])
}

test('M5 Overlay G7/G8 隔离 profile 真实 Electron 门禁', async () => {
  test.setTimeout(180_000)

  let electronApp: ElectronApplication | undefined
  let mainPage: Page | undefined
  let overlayPage: Page | undefined
  let lockChild: ChildProcess | null = null
  let invokeSpy: { installed: boolean; strategy: string; detail: any } = {
    installed: false,
    strategy: 'not_installed',
    detail: null
  }
  const cleanupIssues: string[] = []
  let failure: unknown = null

  fs.mkdirSync(EVIDENCE_DIR, { recursive: true })
  log(`===== M5 Overlay G7/G8 隔离门禁 run=${RUN_TAG} =====`)
  log(`[env] WORKTREE=${WORKTREE}`)
  log(`[env] EVIDENCE_DIR=${EVIDENCE_DIR}`)
  log(`[env] TEMP_ROOT=${TEMP_ROOT}`)
  log(`[env] EXPECTED_HEAD=${EXPECTED_HEAD || '(未设置)'}`)

  try {
    // ================= 0. 前置检查（不改动任何真实目录） =================
    const head = git(['rev-parse', 'HEAD'])
    const statusBefore = git(['status', '--porcelain'])
    log(`[preflight] git HEAD=${head}`)
    log(`[preflight] git status --porcelain=${JSON.stringify(statusBefore)}`)
    if (EXPECTED_HEAD) {
      const h = head.toLowerCase()
      const e = EXPECTED_HEAD.toLowerCase()
      expect(h.startsWith(e) || e.startsWith(h), 'worktree HEAD 应与 LZ_EXPECTED_HEAD 匹配').toBe(
        true
      )
    }

    for (const [label, file] of [
      ['electron.exe', ELECTRON_EXE],
      ['dist/main/index.cjs', MAIN_ENTRY],
      ['dist/preload/index.cjs', PRELOAD_ENTRY],
      ['dist/renderer/index.html', RENDERER_HTML]
    ] as const) {
      expect(fs.existsSync(file), `${label} 应存在（需先在本 worktree npm run build）`).toBe(true)
    }
    log(`[preflight] Electron=${ELECTRON_EXE}`)
    log(`[preflight] mainEntry=${MAIN_ENTRY}`)

    const electronBefore = tasklistElectron()
    log(`[preflight] 启动前 tasklist electron.exe:\n${electronBefore.trim()}`)
    if (hasElectronProcess(electronBefore)) {
      throw new Error(
        `检测到已有 electron.exe 在运行；按隔离约定不终止其它进程，放弃本次启动。tasklist=${electronBefore.trim()}`
      )
    }

    prepareIsolatedFixtures()
    log('[fixture] 已写入隔离合成 config.json / presets.json / 6 个合成 Mod（含 1 个归档骨架）')
    const initialArchivedSnap = snapshotTree(path.join(CHAR_DIR, 'DISABLED_Archived_A'))
    log(`[fixture] Archived_A 骨架快照=${JSON.stringify(initialArchivedSnap)}`)

    // ================= 1. 启动真实 Electron（隔离 profile） =================
    const launchEnv = buildLaunchEnv()
    log(`[launch] env 重定向: APPDATA=${ROAMING_DIR} LOCALAPPDATA=${LOCAL_DIR} TEMP=${TEMP_DIR}`)
    electronApp = await electron.launch({
      executablePath: ELECTRON_EXE,
      args: [MAIN_ENTRY],
      cwd: WORKTREE,
      env: launchEnv,
      timeout: 30_000
    })
    const proc = electronApp.process()
    log(`[launch] _electron.launch 成功 pid=${proc.pid}`)
    proc.stdout?.on('data', (chunk) => log(`[electron:stdout] ${String(chunk).trimEnd()}`))
    proc.stderr?.on('data', (chunk) => log(`[electron:stderr] ${String(chunk).trimEnd()}`))

    const appInfo = await electronApp.evaluate(({ app: electronAppInner, BrowserWindow }) => ({
      version: electronAppInner.getVersion(),
      userData: electronAppInner.getPath('userData'),
      appData: electronAppInner.getPath('appData'),
      sessionData: electronAppInner.getPath('sessionData'),
      logs: electronAppInner.getPath('logs'),
      crashDumps: electronAppInner.getPath('crashDumps'),
      temp: electronAppInner.getPath('temp'),
      envAppData: process.env.APPDATA ?? null,
      envLocalAppData: process.env.LOCALAPPDATA ?? null,
      envTemp: process.env.TEMP ?? null,
      nodeEnv: process.env.NODE_ENV ?? null,
      argv: process.argv.slice(),
      appPath: electronAppInner.getAppPath(),
      windows: BrowserWindow.getAllWindows().map((w) => ({
        url: w.webContents.getURL(),
        visible: w.isVisible()
      }))
    }))
    log(`[launch] 应用信息: ${JSON.stringify(appInfo)}`)

    // 核对路径隔离与 product userData 逻辑：
    // Electron/Chromium 的 app.getPath('appData') 走 Windows Known Folder，不受 APPDATA 环境变量影响；
    // 产品自己经 getAppDataBaseDir()（process.env.APPDATA）计算 userData 并 app.setPath('userData')，
    // 因此真正的配置/缓存/云端路径与 Electron sessionData 都应落在隔离目录内。
    const isInsideTemp = (p: string | null | undefined): boolean => {
      if (!p) return false
      const n = normPath(p)
      const root = normPath(TEMP_ROOT)
      return n === root || n.startsWith(root + path.sep)
    }
    expect(isInsideTemp(appInfo.userData), 'userData 必须在隔离临时目录').toBe(true)
    expect(normPath(appInfo.userData), 'userData 必须是隔离 APPDATA/LZ Manager').toBe(
      normPath(USER_DATA_DIR)
    )
    expect(isInsideTemp(appInfo.temp), '进程 temp 必须隔离').toBe(true)
    expect(normPath(appInfo.temp)).toBe(normPath(TEMP_DIR))
    expect(isInsideTemp(appInfo.sessionData), 'Electron sessionData 应随 userData 隔离').toBe(true)
    expect(isInsideTemp(appInfo.logs), 'Electron logs 应随 userData 隔离').toBe(true)
    expect(isInsideTemp(appInfo.crashDumps), 'Electron crashDumps 应随 userData 隔离').toBe(true)
    log(
      `[launch] 路径核对: appData(系统 Known Folder 基线，产品不直接使用)=${appInfo.appData}; crashDumps=${appInfo.crashDumps}; logs=${appInfo.logs}; sessionData=${appInfo.sessionData}`
    )
    expect(isInsideTemp(appInfo.envAppData), '进程 APPDATA 必须隔离').toBe(true)
    expect(normPath(appInfo.envAppData || ''), '进程 APPDATA 必须指向隔离目录').toBe(
      normPath(ROAMING_DIR)
    )
    expect(normPath(appInfo.envLocalAppData || ''), '进程 LOCALAPPDATA 必须隔离').toBe(
      normPath(LOCAL_DIR)
    )
    expect(normPath(appInfo.envTemp || ''), '进程 TEMP 必须隔离').toBe(normPath(TEMP_DIR))
    expect(appInfo.nodeEnv).toBe('production')
    expect(
      appInfo.argv.some((a: string) => normPath(a) === normPath(MAIN_ENTRY)),
      `进程 argv 应包含本 worktree dist/main/index.cjs，实际=${JSON.stringify(appInfo.argv)}`
    ).toBe(true)
    for (const w of appInfo.windows) {
      expect(w.url.startsWith('file://'), `只允许加载本 worktree 产物: ${w.url}`).toBe(true)
      expect(normPath(decodeURIComponent(w.url.replace(/^file:\/\/\/?/i, ''))).includes(normPath(path.join(WORKTREE, 'dist', 'renderer'))), `窗口应加载 worktree renderer: ${w.url}`).toBe(true)
    }

    mainPage = await waitForPage(
      electronApp,
      (p) => /^file:\/\//.test(p.url()) && !p.url().includes('#/overlay'),
      30_000,
      '主窗口'
    )
    await mainPage.waitForLoadState('domcontentloaded')
    await mainPage.waitForFunction(() => Boolean((window as any).lz), null, { timeout: 15_000 })
    attachPageLogging(mainPage, 'main')
    log(`[launch] 主窗口 url=${mainPage.url()} title=${await mainPage.title()}`)

    overlayPage = await waitForPage(
      electronApp,
      (p) => p.url().includes('#/overlay'),
      20_000,
      'Overlay 窗口'
    )
    await overlayPage.waitForLoadState('domcontentloaded')
    await overlayPage.waitForFunction(() => Boolean((window as any).lz), null, { timeout: 15_000 })
    attachPageLogging(overlayPage, 'overlay')
    log(`[launch] Overlay 窗口 url=${overlayPage.url()} title=${await overlayPage.title()}`)

    // 渲染层配置与凭据状态核对（只通过已有 IPC 读取非敏感状态）
    const cfgSafe = await mainPage.evaluate(async () => {
      const cfg = await (window as any).lz.getConfig()
      const cloud = cfg?.cloudArchive || {}
      return {
        activeGameId: cfg?.activeGameId,
        games: (cfg?.games || []).map((g: any) => ({
          id: g.id,
          gamePath: g.gamePath,
          modFolderPath: g.modFolderPath,
          modLoaderPath: g.modLoaderPath,
          hidden: g.hidden ?? false
        })),
        exclusivityMode: cfg?.exclusivityMode,
        enableOptionAExclusive: cfg?.enableOptionAExclusive,
        persistBridgeEnabled: cfg?.persistBridgeEnabled,
        closeAction: cfg?.closeAction,
        cloudEnabled: cloud.enabled,
        cloudUrlPresent: typeof cloud.webdavUrl === 'string' && cloud.webdavUrl.length > 0,
        cloudUsernamePresent: typeof cloud.username === 'string' && cloud.username.length > 0,
        cloudRemoteBasePath: cloud.remoteBasePath,
        cloudAutoSync: cloud.autoSyncMetaOnChange
      }
    })
    log(`[config] 安全投影: ${JSON.stringify(cfgSafe)}`)
    expect(cfgSafe.activeGameId).toBe(GAME_ID)
    expect(cfgSafe.games).toEqual([
      {
        id: GAME_ID,
        gamePath: '',
        modFolderPath: MODS_ROOT,
        modLoaderPath: '',
        hidden: false
      }
    ])
    expect(cfgSafe.exclusivityMode).toBe('off')
    expect(cfgSafe.enableOptionAExclusive).toBe(false)
    expect(cfgSafe.persistBridgeEnabled).toBe(false)
    expect(cfgSafe.closeAction).toBe('quit')
    expect(cfgSafe.cloudEnabled).toBe(false)
    expect(cfgSafe.cloudUrlPresent).toBe(false)
    expect(cfgSafe.cloudUsernamePresent).toBe(false)
    expect(cfgSafe.cloudRemoteBasePath).toBe('/M5OverlaySyntheticNeverUsed')
    expect(cfgSafe.cloudAutoSync).toBe(false)

    const secretStatus = await mainPage.evaluate(async () => {
      const res = await (window as any).lz.cloud.getSecretStatus()
      return { ok: res?.ok, hasWebdavPassword: res?.data?.hasWebdavPassword, hasArchivePassword: res?.data?.hasArchivePassword }
    })
    log(`[config] cloud.getSecretStatus=${JSON.stringify(secretStatus)}`)
    expect(secretStatus).toEqual({
      ok: true,
      hasWebdavPassword: false,
      hasArchivePassword: false
    })

    invokeSpy = await installInvokeSpy(electronApp)
    log(`[spy] IPC 观察器: ${JSON.stringify(invokeSpy)}`)

    // ================= 2. 用产品实际机制显示 Overlay =================
    // 先经已有 IPC 关闭「仅游戏内显示」，避免测试宿主机焦点切换导致 Overlay 自动暂隐
    await overlayPage.evaluate(async () => (window as any).lz.setOverlayOnlyInGame(false))
    const onlyInGameAfter = await mainPage.evaluate(async () =>
      (window as any).lz.getOverlayOnlyInGame()
    )
    expect(onlyInGameAfter).toBe(false)
    log('[overlay] overlay:setOnlyInGame(false) 生效，getOnlyInGame 回读 false')

    await mainPage.evaluate(async () => (window as any).lz.showOverlay())
    const visibleInfo = await pollUntil(
      async () =>
        electronApp!.evaluate(({ BrowserWindow }) => {
          const w = BrowserWindow.getAllWindows().find((win) =>
            win.webContents.getURL().includes('#/overlay')
          )
          if (!w || w.isDestroyed() || !w.isVisible()) return null
          return { visible: w.isVisible(), bounds: w.getBounds() }
        }),
      10_000,
      100,
      'Overlay 窗口可见'
    )
    log(`[overlay] overlay:show 后窗口状态=${JSON.stringify(visibleInfo)}`)
    expect(visibleInfo.visible).toBe(true)

    await overlayPage.waitForFunction(
      (names: string[]) => {
        const texts = Array.from(document.querySelectorAll('div.group h4')).map(
          (el) => (el.textContent || '').trim()
        )
        return texts.length === names.length && names.every((n) => texts.includes(n))
      },
      MOD_NAMES,
      { timeout: 20_000 }
    )
    await expect(overlayPage.getByRole('button', { name: '存档跳过', exact: true })).toBeVisible()
    await installToastObserver(overlayPage)
    log('[overlay] Overlay 网格 6 个合成 Mod 与 4 个预设胶囊已渲染')

    // ================= 3. G7-a：初始归档态显示/置灰 + 点击拦截 =================
    const archivedCard = cardByMod(overlayPage, 'Archived_A')
    await expect(archivedCard).toHaveCount(1)
    await expect(archivedCard.getByText('已归档', { exact: true })).toBeVisible()
    const archivedSw = await readSwitchState(archivedCard)
    log(`[G7:initial] Archived_A switch=${JSON.stringify(archivedSw)}`)
    expect(hasClassToken(archivedSw.className, 'active')).toBe(false)
    expect(hasClassToken(archivedSw.className, 'opacity-40')).toBe(true)
    expect(Math.abs(archivedSw.opacity - 0.4)).toBeLessThan(0.05)
    expect(archivedSw.title).toBe(ARCHIVE_TOAST)

    for (const normalName of ['Event_Mod', 'Extra_Enabled']) {
      const normalCard = cardByMod(overlayPage, normalName)
      await expect(normalCard.getByText('已归档', { exact: true })).toHaveCount(0)
      const normalSw = await readSwitchState(normalCard)
      log(`[G7:initial] ${normalName} switch=${JSON.stringify(normalSw)}`)
      expect(hasClassToken(normalSw.className, 'active')).toBe(true)
      expect(hasClassToken(normalSw.className, 'opacity-40')).toBe(false)
      expect(normalSw.title).toBe('点击停用')
    }
    for (const disabledName of ['Apply_Target', 'Locked_Mod', 'Clean_Enable']) {
      const disabledCard = cardByMod(overlayPage, disabledName)
      await expect(disabledCard.getByText('已归档', { exact: true })).toHaveCount(0)
      const disabledSw = await readSwitchState(disabledCard)
      expect(hasClassToken(disabledSw.className, 'active')).toBe(false)
      expect(hasClassToken(disabledSw.className, 'opacity-40')).toBe(false)
      expect(disabledSw.title).toBe('点击启用')
    }
    await shot(overlayPage, '01-initial-archived-state')

    const preClickSnap = takeProductSnapshot()
    await resetToastHistory(overlayPage)
    await clearInvokeCalls(electronApp)
    log('[G7:click] 点击 Archived_A 的 .lz-switch（真实渲染层点击）')
    await archivedCard.locator('.lz-switch').first().click()
    const clickToast = await waitForToastWhere(
      overlayPage,
      (t) => t === ARCHIVE_TOAST,
      'G7 归档拦截 toast'
    )
    expect(clickToast).toBe(ARCHIVE_TOAST)
    await shot(overlayPage, '02-g7-click-archived-toast')
    const clickHistory = await getToastHistory(overlayPage)
    log(`[G7:click] toast 历史=${JSON.stringify(clickHistory)}`)
    expect(clickHistory).toContain(ARCHIVE_TOAST)
    expect(
      clickHistory.some((t) => t.includes('切换失败') || t.includes('已启用') || t.includes('切换异常'))
    ).toBe(false)
    await sleep(400)
    const clickCalls = await getInvokeCalls(electronApp)
    log(`[G7:click] IPC 记录=${JSON.stringify(clickCalls)}`)
    if (invokeSpy.installed) {
      expect(
        clickCalls.filter((c) => c.channel === 'mods:toggle'),
        '点击归档开关不得调用 mods:toggle'
      ).toEqual([])
    }
    expect(takeProductSnapshot(), 'G7 点击归档开关后磁盘/元数据/配置应逐字节不变').toEqual(
      preClickSnap
    )
    expect(fs.existsSync(path.join(CHAR_DIR, 'DISABLED_Archived_A'))).toBe(true)
    expect(fs.existsSync(path.join(CHAR_DIR, 'Archived_A'))).toBe(false)
    expect(readJson(path.join(CHAR_DIR, 'DISABLED_Archived_A', 'mod.json')).cloudArchive.status).toBe(
      'archived'
    )
    const archivedCardAfter = cardByMod(overlayPage, 'Archived_A')
    await expect(archivedCardAfter.getByText('已归档', { exact: true })).toBeVisible()
    const archivedSwAfter = await readSwitchState(archivedCardAfter)
    expect(hasClassToken(archivedSwAfter.className, 'active')).toBe(false)
    expect(hasClassToken(archivedSwAfter.className, 'opacity-40')).toBe(true)
    const scannedArchived = await overlayPage.evaluate(async () => {
      const mods = await (window as any).lz.scanMods()
      const list = (mods?.['安比'] as any[]) || []
      const hit = list.find((m) => m.name === 'Archived_A')
      return hit ? { enabled: hit.enabled, cloudStatus: hit.cloudStatus ?? null } : null
    })
    log(`[G7:click] scanMods Archived_A=${JSON.stringify(scannedArchived)}`)
    expect(scannedArchived).toEqual({ enabled: false, cloudStatus: 'archived' })
    assertNoCloudSideEffects('G7-click')
    await waitToastCleared(overlayPage)

    // ================= 4. G7-b：渲染层合成键盘 Enter 路径 =================
    await overlayPage.evaluate(() => {
      const active = document.activeElement as HTMLElement | null
      active?.blur?.()
    })
    const archivedIndex = await overlayPage.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('div.group'))
      return cards.findIndex((card) => Boolean(card.querySelector('h4[title="Archived_A"]')))
    })
    expect(archivedIndex).toBeGreaterThanOrEqual(0)
    // 先把焦点钳到索引 0，再按到归档项所在索引
    for (let i = 0; i < 12; i += 1) await overlayPage.keyboard.press('ArrowUp')
    for (let i = 0; i < archivedIndex; i += 1) await overlayPage.keyboard.press('ArrowDown')
    const focusedName = await pollUntil(
      async () =>
        overlayPage!.evaluate(() => {
          const cards = Array.from(document.querySelectorAll('div.group'))
          const focused = cards.find((c) => (c.className || '').includes('scale-[1.01]'))
          const name = focused?.querySelector('h4')?.getAttribute('title') || null
          return name === 'Archived_A' ? name : null
        }),
      3000,
      50,
      '键盘焦点移动到 Archived_A'
    )
    log(
      `[G7:keyboard] 按键方式=Playwright page.keyboard.press 渲染层合成 keydown（CDP Input.dispatchKeyEvent），非 OS 全局热键/物理手柄; archivedIndex=${archivedIndex} focused=${focusedName}`
    )
    expect(focusedName).toBe('Archived_A')

    const preKbSnap = takeProductSnapshot()
    await resetToastHistory(overlayPage)
    await clearInvokeCalls(electronApp)
    await overlayPage.keyboard.press('Enter')
    const kbToast = await waitForToastWhere(
      overlayPage,
      (t) => t === ARCHIVE_TOAST,
      'G7 键盘 Enter 归档拦截 toast'
    )
    expect(kbToast).toBe(ARCHIVE_TOAST)
    await shot(overlayPage, '03-g7-keyboard-archived-toast')
    const kbHistory = await getToastHistory(overlayPage)
    log(`[G7:keyboard] toast 历史=${JSON.stringify(kbHistory)}`)
    expect(
      kbHistory.some((t) => t.includes('切换失败') || t.includes('已启用') || t.includes('切换异常'))
    ).toBe(false)
    await sleep(400)
    const kbCalls = await getInvokeCalls(electronApp)
    log(`[G7:keyboard] IPC 记录=${JSON.stringify(kbCalls)}`)
    if (invokeSpy.installed) {
      expect(
        kbCalls.filter((c) => c.channel === 'mods:toggle'),
        '键盘 Enter 命中归档项不得调用 mods:toggle'
      ).toEqual([])
    }
    expect(takeProductSnapshot(), 'G7 键盘 Enter 拦截后磁盘/元数据应逐字节不变').toEqual(preKbSnap)
    await waitToastCleared(overlayPage)

    // ================= 5. G7-c：cloud:stateChanged 事件驱动刷新 =================
    const eventEnabledDir = path.join(CHAR_DIR, 'Event_Mod')
    const eventDisabledDir = path.join(CHAR_DIR, 'DISABLED_Event_Mod')
    const eventKbBefore = await readSwitchState(cardByMod(overlayPage, 'Event_Mod'))
    expect(hasClassToken(eventKbBefore.className, 'active')).toBe(true)

    // 5.1 外部伪装归档：只改隔离 Mod 根磁盘 + 合成主进程事件
    simulateExternalArchive(eventEnabledDir, eventDisabledDir, 'Event_Mod')
    await sendCloudStateEvent(electronApp, {
      gameId: GAME_ID,
      reason: 'archived',
      affectedModIds: [`${CHAR_NAME}::Event_Mod`]
    })
    await pollUntil(
      async () => {
        const card = cardByMod(overlayPage!, 'Event_Mod')
        const badge = await card.getByText('已归档', { exact: true }).count()
        const sw = await readSwitchState(card)
        return badge === 1 &&
          hasClassToken(sw.className, 'opacity-40') &&
          !hasClassToken(sw.className, 'active') &&
          sw.title === ARCHIVE_TOAST
          ? true
          : null
      },
      15_000,
      100,
      'Overlay 经 cloud:stateChanged 刷新为已归档'
    )
    log('[G7:event] Event_Mod 已由 cloud:stateChanged 驱动显示为已归档置灰')
    await shot(overlayPage, '04-g7-event-refreshed-archived')

    const preEventClickSnap = takeProductSnapshot()
    await resetToastHistory(overlayPage)
    await clearInvokeCalls(electronApp)
    await cardByMod(overlayPage, 'Event_Mod').locator('.lz-switch').first().click()
    const eventClickToast = await waitForToastWhere(
      overlayPage,
      (t) => t === ARCHIVE_TOAST,
      'G7 事件刷新后归档点击拦截 toast'
    )
    expect(eventClickToast).toBe(ARCHIVE_TOAST)
    const eventClickHistory = await getToastHistory(overlayPage)
    expect(
      eventClickHistory.some(
        (t) => t.includes('切换失败') || t.includes('已启用') || t.includes('切换异常')
      )
    ).toBe(false)
    await sleep(300)
    if (invokeSpy.installed) {
      expect(
        (await getInvokeCalls(electronApp)).filter((c) => c.channel === 'mods:toggle')
      ).toEqual([])
    }
    expect(takeProductSnapshot(), '刷新为归档后点击也不得改磁盘').toEqual(preEventClickSnap)
    await waitToastCleared(overlayPage)

    // 5.2 外部伪装恢复：替换骨架为普通 Mod + 合成 restored 事件，随后应放行真实 mods:toggle
    fs.rmSync(eventDisabledDir, { recursive: true, force: true })
    writeNormalModFixture(eventEnabledDir, 'Event_Mod')
    await sendCloudStateEvent(electronApp, {
      gameId: GAME_ID,
      reason: 'restored',
      affectedModIds: [`${CHAR_NAME}::Event_Mod`]
    })
    await pollUntil(
      async () => {
        const card = cardByMod(overlayPage!, 'Event_Mod')
        const badge = await card.getByText('已归档', { exact: true }).count()
        const sw = await readSwitchState(card)
        return badge === 0 &&
          hasClassToken(sw.className, 'active') &&
          sw.title === '点击停用'
          ? true
          : null
      },
      15_000,
      100,
      'Overlay 经 cloud:stateChanged 刷新为已恢复'
    )
    log('[G7:event] Event_Mod 已由 cloud:stateChanged 驱动解除归档拦截')

    await resetToastHistory(overlayPage)
    await clearInvokeCalls(electronApp)
    await cardByMod(overlayPage, 'Event_Mod').locator('.lz-switch').first().click()
    const restoredClickToast = await waitForToastWhere(
      overlayPage,
      (t) => t === 'Event_Mod 已停用',
      '恢复后正常切换 toast'
    )
    expect(restoredClickToast).toBe('Event_Mod 已停用')
    await pollUntil(
      async () =>
        !fs.existsSync(eventEnabledDir) &&
        fs.existsSync(eventDisabledDir) &&
        readJson(path.join(eventDisabledDir, 'mod.json')).cloudArchive === undefined
          ? true
          : null,
      8000,
      50,
      '恢复后真实切换写盘（Event_Mod -> DISABLED_Event_Mod）'
    )
    const restoreCalls = await getInvokeCalls(electronApp)
    log(`[G7:event] 恢复后点击 IPC 记录=${JSON.stringify(restoreCalls)}`)
    if (invokeSpy.installed) {
      const toggles = restoreCalls.filter((c) => c.channel === 'mods:toggle')
      expect(toggles.length).toBe(1)
      expect(toggles[0].args.slice(0, 3)).toEqual([CHAR_NAME, 'Event_Mod', false])
    }
    await pollUntil(
      async () => {
        const sw = await readSwitchState(cardByMod(overlayPage!, 'Event_Mod'))
        return !hasClassToken(sw.className, 'active') && sw.title === '点击启用' ? true : null
      },
      5000,
      50,
      'Event_Mod 停用后 Overlay 开关补丁更新'
    )
    await waitToastCleared(overlayPage)

    // ================= 6. G8：Overlay 预设胶囊真实点击（archivedStrategy=skip） =================
    const archivedDir = path.join(CHAR_DIR, 'DISABLED_Archived_A')

    // 6.1 P1：部分生效（启用 1 + 停用 1 + 跳过归档 1）
    const p1Name = '存档跳过'
    const p1ToastExpected = '部分生效：启用 1 项 · 停用 1 项 · 跳过 1 个已归档 Mod'
    await resetToastHistory(overlayPage)
    await clearInvokeCalls(electronApp)
    await overlayPage.getByRole('button', { name: p1Name, exact: true }).click()
    const p1Toast = await waitForToastWhere(
      overlayPage,
      (t) => t === p1ToastExpected,
      'P1 部分生效+跳过归档 toast'
    )
    expect(p1Toast).toBe(p1ToastExpected)
    await shot(overlayPage, '05-g8-p1-skip-toast')
    const p1History = await getToastHistory(overlayPage)
    log(
      `[G8:P1] toast 历史=${JSON.stringify(p1History)}（是否观察到进行中文案=${String(
        p1History.includes('正在应用预设方案...')
      )}）`
    )
    expect(
      p1History.some((t) => t.startsWith('已生效') || t.includes('全部生效')),
      'P1 含跳过项不得出现已生效/全部生效'
    ).toBe(false)
    const p1Calls = await getInvokeCalls(electronApp)
    log(`[G8:P1] IPC 记录=${JSON.stringify(p1Calls)}`)
    if (invokeSpy.installed) {
      const applyCalls = p1Calls.filter((c) => c.channel === 'presets:apply')
      expect(applyCalls.length).toBe(1)
      expect(applyCalls[0].args[0]).toBe('preset-archived-skip')
      expect(applyCalls[0].args[1]).toEqual({ mode: 'replace', archivedStrategy: 'skip' })
    }
    await pollUntil(
      async () =>
        fs.existsSync(path.join(CHAR_DIR, 'Apply_Target')) &&
        !fs.existsSync(path.join(CHAR_DIR, 'DISABLED_Apply_Target')) &&
        fs.existsSync(path.join(CHAR_DIR, 'DISABLED_Extra_Enabled')) &&
        !fs.existsSync(path.join(CHAR_DIR, 'Extra_Enabled'))
          ? true
          : null,
      10_000,
      50,
      'P1 磁盘启停结果'
    )
    expect(fs.existsSync(path.join(CHAR_DIR, 'Archived_A'))).toBe(false)
    expect(snapshotTree(archivedDir), 'P1 归档骨架应保持原样（skip 不恢复）').toEqual(
      initialArchivedSnap
    )
    const presetsAfterP1 = readJson(PRESETS_PATH)
    expect(presetsAfterP1.presetsByGame[GAME_ID].activePresetId).toBeNull()
    expect(
      presetsAfterP1.presetsByGame[GAME_ID].presets.find((p: any) => p.id === 'preset-archived-skip')
        .lastAppliedAt
    ).toBeUndefined()
    const overlayPresetsAfterP1 = await overlayPage.evaluate(async () =>
      (window as any).lz.getPresets()
    )
    expect(overlayPresetsAfterP1.activePresetId).toBeNull()
    const p1BtnClass = await overlayPage
      .getByRole('button', { name: p1Name, exact: true })
      .getAttribute('class')
    expect(p1BtnClass || '').not.toContain('bg-primary')
    await pollUntil(
      async () => {
        const apply = await readSwitchState(cardByMod(overlayPage!, 'Apply_Target'))
        const extra = await readSwitchState(cardByMod(overlayPage!, 'Extra_Enabled'))
        const arch = await readSwitchState(cardByMod(overlayPage!, 'Archived_A'))
        return hasClassToken(apply.className, 'active') &&
          !hasClassToken(extra.className, 'active') &&
          hasClassToken(arch.className, 'opacity-40')
          ? true
          : null
      },
      8000,
      50,
      'P1 Overlay 列表状态刷新'
    )
    const queueAfterP1 = await overlayPage.evaluate(async () =>
      (window as any).lz.cloud.getQueueState({ gameId: 'zzz' })
    )
    log(`[G8:P1] cloud.getQueueState tasks=${JSON.stringify(queueAfterP1?.data?.tasks)}`)
    expect(queueAfterP1?.ok).toBe(true)
    expect(queueAfterP1.data.tasks).toEqual([])
    expect(queueAfterP1.data.manualRecoveries).toEqual([])
    assertNoCloudSideEffects('P1')
    await waitToastCleared(overlayPage)

    // 6.2 P2：失效引用不得误报完全生效
    const p2Name = '缺失引用'
    const p2ToastExpected = '部分生效：启用 0 项 · 停用 0 项 · 跳过 1 项失效引用'
    const preP2Snap = takeProductSnapshot()
    await resetToastHistory(overlayPage)
    await clearInvokeCalls(electronApp)
    await overlayPage.getByRole('button', { name: p2Name, exact: true }).click()
    const p2Toast = await waitForToastWhere(
      overlayPage,
      (t) => t === p2ToastExpected,
      'P2 失效引用 toast'
    )
    expect(p2Toast).toBe(p2ToastExpected)
    await shot(overlayPage, '06-g8-p2-missing-toast')
    const p2History = await getToastHistory(overlayPage)
    log(`[G8:P2] toast 历史=${JSON.stringify(p2History)}`)
    expect(p2History.some((t) => t.startsWith('已生效') || t.includes('全部生效'))).toBe(false)
    const p2Calls = await getInvokeCalls(electronApp)
    log(`[G8:P2] IPC 记录=${JSON.stringify(p2Calls)}`)
    if (invokeSpy.installed) {
      const applyCalls = p2Calls.filter((c) => c.channel === 'presets:apply')
      expect(applyCalls.length).toBe(1)
      expect(applyCalls[0].args[0]).toBe('preset-missing-ref')
      expect(applyCalls[0].args[1]).toEqual({ mode: 'replace', archivedStrategy: 'skip' })
    }
    await sleep(300)
    expect(takeProductSnapshot(), 'P2 失效引用不应改动磁盘/预设').toEqual(preP2Snap)
    expect(readJson(PRESETS_PATH).presetsByGame[GAME_ID].activePresetId).toBeNull()
    await waitToastCleared(overlayPage)

    // 6.3 P3：本地目录被占导致 rename 失败，部分成功 + 失败汇总 + 归档跳过
    const p3Name = '失败汇总'
    const lockedDir = path.join(CHAR_DIR, 'DISABLED_Locked_Mod')
    const lockedSnapBefore = snapshotTree(lockedDir)
    lockChild = await startLockChild(lockedDir)
    log(`[G8:P3] 启动占目录子进程 pid=${lockChild.pid} cwd=${lockedDir}（制造本地 EBUSY，测试后终止自身子进程）`)

    await resetToastHistory(overlayPage)
    await clearInvokeCalls(electronApp)
    await overlayPage.getByRole('button', { name: p3Name, exact: true }).click()
    const isP3Final = (t: string): boolean =>
      t.startsWith('方案部分生效：1 项成功，1 项失败（如 Locked_Mod: ') &&
      t.includes('更名失败') &&
      t.endsWith(' · 跳过 1 个已归档 Mod')
    const p3Toast = await waitForToastWhere(overlayPage, isP3Final, 'P3 部分失败汇总 toast')
    expect(isP3Final(p3Toast)).toBe(true)
    await shot(overlayPage, '07-g8-p3-failure-toast')
    const p3History = await getToastHistory(overlayPage)
    log(`[G8:P3] toast 历史=${JSON.stringify(p3History)}`)
    expect(p3History.some((t) => t.startsWith('已生效') || t.includes('全部生效'))).toBe(false)
    const p3Calls = await getInvokeCalls(electronApp)
    log(`[G8:P3] IPC 记录=${JSON.stringify(p3Calls)}`)
    if (invokeSpy.installed) {
      const applyCalls = p3Calls.filter((c) => c.channel === 'presets:apply')
      expect(applyCalls.length).toBe(1)
      expect(applyCalls[0].args[0]).toBe('preset-failure-summary')
      expect(applyCalls[0].args[1]).toEqual({ mode: 'replace', archivedStrategy: 'skip' })
    }
    await pollUntil(
      async () =>
        !fs.existsSync(path.join(CHAR_DIR, 'Apply_Target')) &&
        fs.existsSync(path.join(CHAR_DIR, 'DISABLED_Apply_Target'))
          ? true
          : null,
      8000,
      50,
      'P3 replace 成功停用 Apply_Target'
    )
    expect(fs.existsSync(lockedDir)).toBe(true)
    expect(fs.existsSync(path.join(CHAR_DIR, 'Locked_Mod'))).toBe(false)
    expect(snapshotTree(lockedDir), 'P3 失败的 Locked_Mod 目录应保持不变').toEqual(lockedSnapBefore)
    expect(snapshotTree(archivedDir), 'P3 归档骨架应保持原样').toEqual(initialArchivedSnap)
    const presetsAfterP3 = readJson(PRESETS_PATH)
    expect(presetsAfterP3.presetsByGame[GAME_ID].activePresetId).toBeNull()
    expect(
      presetsAfterP3.presetsByGame[GAME_ID].presets.find(
        (p: any) => p.id === 'preset-failure-summary'
      ).lastAppliedAt
    ).toBeUndefined()
    const p3BtnClass = await overlayPage
      .getByRole('button', { name: p3Name, exact: true })
      .getAttribute('class')
    expect(p3BtnClass || '').not.toContain('bg-primary')
    await pollUntil(
      async () => {
        const locked = await readSwitchState(cardByMod(overlayPage!, 'Locked_Mod'))
        const apply = await readSwitchState(cardByMod(overlayPage!, 'Apply_Target'))
        const arch = await readSwitchState(cardByMod(overlayPage!, 'Archived_A'))
        return !hasClassToken(locked.className, 'active') &&
          !hasClassToken(apply.className, 'active') &&
          hasClassToken(arch.className, 'opacity-40')
          ? true
          : null
      },
      8000,
      50,
      'P3 Overlay 列表状态刷新'
    )
    assertNoCloudSideEffects('P3')
    await waitToastCleared(overlayPage)
    await stopLockChild(lockChild)
    lockChild = null
    expect(snapshotTree(lockedDir), '释放占用后 Locked_Mod 夹具未被改动').toEqual(lockedSnapBefore)

    // 6.4 P4：完全生效仍正确写入 activePresetId / lastAppliedAt 并高亮胶囊
    const p4Name = '完全生效'
    const p4ToastExpected = '已生效：启用 1 项 · 停用 0 项'
    await resetToastHistory(overlayPage)
    await clearInvokeCalls(electronApp)
    await overlayPage.getByRole('button', { name: p4Name, exact: true }).click()
    const p4Toast = await waitForToastWhere(
      overlayPage,
      (t) => t === p4ToastExpected,
      'P4 完全生效 toast'
    )
    expect(p4Toast).toBe(p4ToastExpected)
    await shot(overlayPage, '08-g8-p4-full-toast')
    const p4History = await getToastHistory(overlayPage)
    log(
      `[G8:P4] toast 历史=${JSON.stringify(p4History)}（是否观察到进行中文案=${String(
        p4History.includes('正在应用预设方案...')
      )}）`
    )
    expect(p4History.some((t) => t.startsWith('部分生效') || t.includes('全部生效'))).toBe(false)
    const p4Calls = await getInvokeCalls(electronApp)
    log(`[G8:P4] IPC 记录=${JSON.stringify(p4Calls)}`)
    if (invokeSpy.installed) {
      const applyCalls = p4Calls.filter((c) => c.channel === 'presets:apply')
      expect(applyCalls.length).toBe(1)
      expect(applyCalls[0].args[0]).toBe('preset-full-apply')
      expect(applyCalls[0].args[1]).toEqual({ mode: 'replace', archivedStrategy: 'skip' })
    }
    await pollUntil(
      async () =>
        fs.existsSync(path.join(CHAR_DIR, 'Clean_Enable')) &&
        !fs.existsSync(path.join(CHAR_DIR, 'DISABLED_Clean_Enable'))
          ? true
          : null,
      8000,
      50,
      'P4 磁盘启用 Clean_Enable'
    )
    const presetsAfterP4 = await pollUntil(
      async () => {
        const data = readJson(PRESETS_PATH)
        const entry = data.presetsByGame?.[GAME_ID]
        const target = entry?.presets?.find((p: any) => p.id === 'preset-full-apply')
        return entry?.activePresetId === 'preset-full-apply' && typeof target?.lastAppliedAt === 'string'
          ? data
          : null
      },
      8000,
      50,
      'P4 持久化 activePresetId 与 lastAppliedAt'
    )
    const p4Record = presetsAfterP4.presetsByGame[GAME_ID].presets.find(
      (p: any) => p.id === 'preset-full-apply'
    )
    expect(Number.isNaN(Date.parse(p4Record.lastAppliedAt))).toBe(false)
    for (const id of ['preset-archived-skip', 'preset-missing-ref', 'preset-failure-summary']) {
      expect(
        presetsAfterP4.presetsByGame[GAME_ID].presets.find((p: any) => p.id === id).lastAppliedAt
      ).toBeUndefined()
    }
    await pollUntil(
      async () => {
        const data = await overlayPage!.evaluate(async () => (window as any).lz.getPresets())
        const cls = await overlayPage!
          .getByRole('button', { name: p4Name, exact: true })
          .getAttribute('class')
        return data?.activePresetId === 'preset-full-apply' && (cls || '').includes('bg-primary')
          ? true
          : null
      },
      8000,
      50,
      'P4 Overlay 胶囊高亮与 activePresetId 同步'
    )
    expect(snapshotTree(archivedDir), 'P4 归档骨架仍保持原样').toEqual(initialArchivedSnap)
    const queueFinal = await overlayPage.evaluate(async () =>
      (window as any).lz.cloud.getQueueState({ gameId: 'zzz' })
    )
    expect(queueFinal?.ok).toBe(true)
    expect(queueFinal.data.tasks).toEqual([])
    expect(queueFinal.data.manualRecoveries).toEqual([])
    assertNoCloudSideEffects('final')
    await waitToastCleared(overlayPage)

    const statusAfter = git(['status', '--porcelain'])
    log(`[summary] 结束前 git status --porcelain=${JSON.stringify(statusAfter)}`)
    log('[summary] G7/G8 断言全部通过')
  } catch (err) {
    failure = err
    log(`[failure] ${String((err as any)?.stack || err)}`)
    try {
      if (overlayPage && !overlayPage.isClosed()) {
        await overlayPage.screenshot({
          path: path.join(EVIDENCE_DIR, `m5overlay-${RUN_TAG}-failure-overlay.png`)
        })
      }
      if (mainPage && !mainPage.isClosed()) {
        await mainPage.screenshot({
          path: path.join(EVIDENCE_DIR, `m5overlay-${RUN_TAG}-failure-main.png`)
        })
      }
    } catch (shotErr) {
      log(`[failure] 失败截图异常: ${String(shotErr)}`)
    }
  } finally {
    try {
      if (lockChild) {
        await stopLockChild(lockChild)
        lockChild = null
      }
    } catch (err) {
      cleanupIssues.push(`清理占目录子进程异常: ${String(err)}`)
    }

    if (electronApp) {
      // Playwright 在应用退出后会让 electronApp.process() 不可再取；整段关闭流程复用同一 ChildProcess 引用
      const appProc = electronApp.process()
      const pid = appProc.pid
      let exited = appProc.exitCode !== null
      appProc.once('exit', (code, signal) => {
        exited = true
        log(`[finally:exit] 本测试 Electron pid=${pid} exit 事件 code=${code} signal=${signal}`)
      })
      try {
        const r = await Promise.race([
          electronApp
            .evaluate(({ app }) => app.exit(0))
            .then(() => 'app.exit(0) evaluate 已返回')
            .catch((err) => `app.exit(0) evaluate 异常: ${String(err)}`),
          sleep(10_000).then(() => 'app.exit(0) 等待超时')
        ])
        log(`[finally:exit] ${r}`)
      } catch (err) {
        log(`[finally:exit] app.exit(0) 异常: ${String(err)}`)
      }
      for (let i = 0; i < 50 && !exited; i += 1) await sleep(100)
      if (!exited) {
        log('[finally:exit] 5s 内未退出，尝试 app.close()')
        try {
          const r = await Promise.race([
            electronApp
              .close()
              .then(() => 'app.close() 已返回')
              .catch((err) => `app.close() 异常: ${String(err)}`),
            sleep(8000).then(() => 'app.close() 等待超时')
          ])
          log(`[finally:exit] ${r}`)
        } catch (err) {
          log(`[finally:exit] app.close() 异常: ${String(err)}`)
        }
        for (let i = 0; i < 30 && !exited; i += 1) await sleep(100)
      }
      if (!exited) {
        log(`[finally:exit] 进程 ${pid} 仍未退出，taskkill /PID ${pid} /T /F（仅本次启动的进程树）`)
        try {
          const out = execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
            encoding: 'utf8',
            windowsHide: true
          })
          log(`[finally:exit] taskkill 输出: ${out.trim().slice(0, 200)}`)
        } catch (err: any) {
          cleanupIssues.push(`taskkill 自身 Electron pid=${pid} 异常: ${String(err?.message || err)}`)
        }
        for (let i = 0; i < 30 && !exited; i += 1) await sleep(100)
      }
      const finalExitCode = appProc.exitCode
      log(`[finally:exit] Electron 关闭完成 pid=${pid} exited=${exited} exitCode=${finalExitCode}`)
      if (!exited) cleanupIssues.push(`本测试 Electron pid=${pid} 仍未退出`)
      else if (typeof pid === 'number') {
        const pidOut = tasklistPid(pid)
        log(`[finally:exit] tasklist PID=${pid}:\n${pidOut.trim()}`)
      }
    }

    // 仅删除本次 run 在 EVIDENCE_DIR 下创建的隔离目录；绝不触碰真实 APPDATA/Mod
    try {
      const resolvedTemp = path.resolve(TEMP_ROOT)
      const resolvedEvidence = path.resolve(EVIDENCE_DIR)
      const expectedTemp = path.resolve(resolvedEvidence, `p-${RUN_TAG}`)
      const safe =
        normPath(resolvedTemp) === normPath(expectedTemp) &&
        normPath(resolvedTemp).startsWith(normPath(resolvedEvidence) + path.sep)
      if (!safe) {
        cleanupIssues.push(`拒绝删除非本次隔离目录: ${TEMP_ROOT}`)
      } else if (fs.existsSync(TEMP_ROOT)) {
        for (let attempt = 0; attempt < 12 && fs.existsSync(TEMP_ROOT); attempt += 1) {
          try {
            fs.rmSync(TEMP_ROOT, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 })
          } catch (err) {
            if (attempt === 11) cleanupIssues.push(`删除临时隔离目录失败: ${String(err)}`)
            await sleep(300)
          }
        }
        log(`[finally:clean] 临时隔离目录已清理=${!fs.existsSync(TEMP_ROOT)} path=${TEMP_ROOT}`)
        if (fs.existsSync(TEMP_ROOT)) cleanupIssues.push(`临时隔离目录仍存在: ${TEMP_ROOT}`)
      }
    } catch (err) {
      cleanupIssues.push(`清理临时隔离目录异常: ${String(err)}`)
    }

    const electronAfter = tasklistElectron()
    log(`[finally] 结束后 tasklist electron.exe:\n${electronAfter.trim()}`)
    log(`[finally] cleanupIssues(${cleanupIssues.length})=${JSON.stringify(cleanupIssues)}`)
  }

  if (cleanupIssues.length > 0) {
    throw new Error(`隔离清理存在问题: ${cleanupIssues.join('；')}`)
  }
  if (failure) throw failure
})

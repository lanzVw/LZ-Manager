import { test, expect, _electron as electron } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execSync, execFileSync } from 'node:child_process'
import { FaultInjectingWebDavProxy, formatProxyEvent } from '../../m5-retry-gate/retry-proxy'
import type { ProxyEvent } from '../../m5-retry-gate/retry-proxy'

/**
 * M5 §6.2 真机等价门禁：HTTP 429/503 + Retry-After（真实构建产物 + 真实 OpenList 上游 + 本机故障注入代理）。
 *
 * 场景 A：Retry-After 秒数（PROPFIND 429、首次 blob PUT 503、manifest.json PUT 429，均 Retry-After=2）
 * 场景 B：无 Retry-After 指数退避（同一 blob PUT 前两次 503，观测 1s→2s 间隔，第 3 次成功）
 * 场景 C：连续 429 有界失败（最多 5 次尝试），UI toast/任务错误含固定文案；清故障后经 UI 再次归档成功
 *
 * 安全边界：
 * - 仅在内存保留真实配置非敏感原值；测试期临时修改并在退出前恢复，不读取 safeStorage、不打印 webdavUrl/用户名/密码/Authorization。
 * - 真实 APPDATA 凭据只由应用自身使用；Node 侧仅在内存中持有 webdavUrl 构造代理，日志只输出布尔/长度。
 * - 只操作本 spec 自建的 M5GUI_<runTag>_RETRY* 合成 Mod 与 /LZManagerArchive-M5fix2check 下本次归档。
 * - 不触碰真实 Mod（RabbitFX / 月纱花嫁）与真实预设；cloud-cache 先备份、finally 逐字节恢复。
 */
test.use({ trace: 'off', video: 'off' })

const WORKTREE =
  process.env.LZ_REPO_ROOT ?? path.resolve(__dirname, '..', '..', '..', '..')
const EVIDENCE_DIR =
  process.env.LZ_EVIDENCE_DIR ?? path.resolve(__dirname, '..', '..', 'evidence', 'm5')
const APP_DATA = path.join(process.env.APPDATA as string, 'LZ Manager')
const CONFIG_PATH = path.join(APP_DATA, 'config.json')
const CLOUD_CACHE_DIR = path.join(APP_DATA, 'cloud-cache')
const MANIFEST_CACHE_PATH = path.join(CLOUD_CACHE_DIR, 'zzz', 'manifest.json')
const WAL_DIR = path.join(APP_DATA, 'cloud-wal')
const MODS_ROOT = process.env.LZ_MODS_ROOT ?? path.join('F:', 'XXMI', 'ZZMI', 'Mods')
const CHAR_DIR = path.join(MODS_ROOT, '功能')
const CLOUD_TMP_DIR = path.join(MODS_ROOT, '.lz_cloud_tmp')
const NEW_REMOTE_BASE = '/LZManagerArchive-M5fix2check'
const ORIG_BASE = '/LZManagerArchive'
const ORIG_LIMIT = 2048
const GAME_ID = 'zzz'
const CHAR = '功能'
const ROOT_PREFIX = `/${NEW_REMOTE_BASE.replace(/^\/+/, '')}`
const BLOB_PREFIX = `${ROOT_PREFIX}/${GAME_ID}/blobs/`
const MANIFEST_SUFFIX = `${ROOT_PREFIX}/${GAME_ID}/manifest.json`

let logPath: string | null = null
const shotDir = EVIDENCE_DIR

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function log(message: string): void {
  const line = `[m5retry] ${new Date().toISOString()} ${message}`
  console.log(line)
  if (logPath) {
    try {
      fs.appendFileSync(logPath, line + '\n', 'utf8')
    } catch {
      /* 证据日志写失败不阻断测试 */
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isMainWindow(page: Page): boolean {
  return !page.url().includes('overlay')
}

async function waitForMainWindow(app: ElectronApplication, timeout: number): Promise<Page> {
  const existing = app.windows().find(isMainWindow)
  if (existing) return existing
  return app.waitForEvent('window', { predicate: isMainWindow, timeout })
}

async function screenshotTo(page: Page, fileName: string): Promise<string> {
  fs.mkdirSync(shotDir, { recursive: true })
  const file = path.join(shotDir, fileName)
  await page.screenshot({ path: file, fullPage: true })
  const size = fs.statSync(file).size
  log(`截图 ${file} (${size} bytes)`)
  expect(size).toBeGreaterThan(0)
  return file
}

interface FileEntry {
  size: number
  sha256: string
}
type Snapshot = Record<string, FileEntry>

function sha256File(abs: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex').toUpperCase()
}

function snapshotDir(root: string): Snapshot {
  const out: Snapshot = {}
  if (!fs.existsSync(root)) return out
  const walk = (absDir: string, relDir: string): void => {
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      const abs = path.join(absDir, ent.name)
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name
      if (ent.isDirectory()) walk(abs, rel)
      else if (ent.isFile()) out[rel] = { size: fs.statSync(abs).size, sha256: sha256File(abs) }
    }
  }
  walk(root, '')
  return out
}

/** 恢复前后逐字节比较的文件快照：mod.json 由归档/恢复改写云元数据，按需求排除 */
function contentSnapshot(root: string): Snapshot {
  const snap = snapshotDir(root)
  delete snap['mod.json']
  return snap
}

function snapshotKey(snap: Snapshot): string {
  return JSON.stringify(
    Object.keys(snap)
      .sort()
      .map((k) => [k, snap[k].size, snap[k].sha256])
  )
}

function sameSnapshot(a: Snapshot, b: Snapshot): boolean {
  return snapshotKey(a) === snapshotKey(b)
}

interface DirResolution {
  matches: string[]
  dirName: string | null
  fullPath: string | null
  disabled: boolean
  enabled: boolean
}

function resolveModDir(modRoot: string, modName: string): DirResolution {
  const entries = fs.existsSync(modRoot) ? fs.readdirSync(modRoot) : []
  const matches = entries.filter((n) => n.replace(/^DISABLED_/, '') === modName)
  return {
    matches,
    dirName: matches[0] ?? null,
    fullPath: matches[0] ? path.join(modRoot, matches[0]) : null,
    disabled: matches.some((n) => n.startsWith('DISABLED_')),
    enabled: matches.some((n) => !n.startsWith('DISABLED_'))
  }
}

function readModJson(dir: string): any | null {
  const p = path.join(dir, 'mod.json')
  if (!fs.existsSync(p)) return null
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

function logCloudMeta(tag: string, dir: string): any | null {
  const j = readModJson(dir)
  const meta = j?.cloudArchive ?? null
  log(
    `[${tag}] ${dir} mod.json.cloudArchive=${JSON.stringify(meta)} keys=${j ? Object.keys(j).join(',') : '(无 mod.json)'}`
  )
  return meta
}

async function toastTexts(win: Page): Promise<string[]> {
  // role=status 是唯一的 toast 容器；多条同时存在时按 toast 子节点分别取文本
  return (await win.locator('[role="status"] > div').allInnerTexts()).map(normalize).filter(Boolean)
}

async function waitForToast(win: Page, substr: string, timeoutMs: number): Promise<string> {
  const start = Date.now()
  let last: string[] = []
  while (Date.now() - start < timeoutMs) {
    try {
      const texts = await toastTexts(win)
      last = texts
      const hit = texts.find((t) => t.includes(substr))
      if (hit) {
        log(`toast 命中 "${substr}": ${hit}`)
        return hit
      }
    } catch {
      /* 瞬时读取失败忽略 */
    }
    await win.waitForTimeout(120)
  }
  throw new Error(
    `等待 toast 超时（${timeoutMs}ms）: 期望包含 "${substr}"，当前 toast=${JSON.stringify(last)}`
  )
}

async function pollUntil<T>(
  fn: () => Promise<T> | T,
  pred: (value: T) => boolean,
  timeoutMs: number,
  label: string,
  intervalMs = 250
): Promise<T> {
  const start = Date.now()
  let last: any
  while (Date.now() - start < timeoutMs) {
    try {
      last = await fn()
      if (pred(last)) return last as T
    } catch (err) {
      last = err
    }
    await sleep(intervalMs)
  }
  throw new Error(`轮询超时（${timeoutMs}ms）: ${label}，最后值=${JSON.stringify(last)}`)
}

function tasklist(name: string): string {
  try {
    return execSync(`tasklist /FI "IMAGENAME eq ${name}" /FO CSV /NH`, {
      encoding: 'utf8',
      windowsHide: true
    })
  } catch (err) {
    return `(tasklist 失败: ${String(err)})`
  }
}

function isProcessAbsent(output: string, exe: string): boolean {
  if (!new RegExp(exe.replace('.', '\\.'), 'i').test(output)) return true
  return /INFO:|信息:|没有运行/.test(output)
}

interface SafeConfig {
  activeGameId: string
  enabled: boolean
  backendProfile: string
  remoteBasePath: string
  uploadLimitKBps: number
  pauseWhenGameRunning: boolean
  webdavUrl: string
  compressionLevel: number
}

function readDiskConfigSafe(): {
  activeGameId?: string
  enabled?: boolean
  backendProfile?: string
  remoteBasePath?: string
  uploadLimitKBps?: number
  pauseWhenGameRunning?: boolean
  webdavUrl?: string
  error?: string
} {
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
    const ca = c?.cloudArchive || {}
    return {
      activeGameId: c?.activeGameId,
      enabled: ca.enabled,
      backendProfile: ca.backendProfile,
      remoteBasePath: ca.remoteBasePath,
      uploadLimitKBps: ca.uploadLimitKBps,
      pauseWhenGameRunning: ca.pauseWhenGameRunning,
      webdavUrl: typeof ca.webdavUrl === 'string' ? ca.webdavUrl : ''
    }
  } catch (err) {
    return { error: String(err) }
  }
}

function readManifestEntry(modName: string): any | null {
  if (!fs.existsSync(MANIFEST_CACHE_PATH)) return null
  try {
    const m = JSON.parse(fs.readFileSync(MANIFEST_CACHE_PATH, 'utf8'))
    return m?.entries?.[`${CHAR}::${modName}`] ?? null
  } catch {
    return null
  }
}

function summarizeManifestEntry(entry: any): any {
  if (!entry) return null
  return {
    archiveId: entry.archiveId,
    archiveSha256: typeof entry.archiveSha256 === 'string' ? entry.archiveSha256.slice(0, 12) + '…' : undefined,
    archiveSize: entry.archiveSize,
    deleted: entry.deleted === true,
    deletedAt: entry.deletedAt ?? null,
    characterName: entry.characterName,
    folderName: entry.folderName
  }
}

interface QueueTask {
  taskId: string
  modId: string
  modName: string
  characterName: string
  type: string
  phase: string
  percent: number
  errorCode?: string
  errorMessage?: string
  createdAt: string
  updatedAt?: string
}

async function getQueueState(win: Page): Promise<any> {
  return win.evaluate(async () => {
    const res = await (window as any).lz.cloud.getQueueState({ gameId: 'zzz' })
    return res
  })
}

async function waitForTaskTerminal(
  win: Page,
  taskId: string,
  timeoutMs: number,
  tag: string
): Promise<QueueTask> {
  const start = Date.now()
  let lastPhase = ''
  while (Date.now() - start < timeoutMs) {
    const state = await getQueueState(win)
    if (state?.ok) {
      const t = (state.data.tasks as QueueTask[]).find((x) => x.taskId === taskId)
      if (t) {
        if (t.phase !== lastPhase) {
          log(
            `[${tag}] task=${taskId} phase=${t.phase}${t.errorCode ? ` errorCode=${t.errorCode}` : ''}${t.errorMessage ? ` errorMessage=${t.errorMessage}` : ''}`
          )
          lastPhase = t.phase
        }
        if (['completed', 'failed', 'cancelled'].includes(t.phase)) return t
      }
    }
    await sleep(300)
  }
  throw new Error(`等待云任务终态超时（${timeoutMs}ms）taskId=${taskId}`)
}

async function waitForNewTaskForMod(
  win: Page,
  modId: string,
  excludeIds: Set<string>,
  timeoutMs: number,
  tag: string
): Promise<string> {
  const start = Date.now()
  let last: any = null
  while (Date.now() - start < timeoutMs) {
    const state = await getQueueState(win)
    if (state?.ok) {
      const tasks = state.data.tasks as QueueTask[]
      last = tasks.map((t) => `${t.taskId}:${t.modId}:${t.type}:${t.phase}`)
      const hit = tasks.find(
        (t) => t.modId === modId && t.type === 'archive' && !excludeIds.has(t.taskId)
      )
      if (hit) {
        log(`[${tag}] 发现新任务 taskId=${hit.taskId} modId=${hit.modId} phase=${hit.phase}`)
        return hit.taskId
      }
    }
    await sleep(150)
  }
  throw new Error(
    `等待新云任务入队超时（${timeoutMs}ms）modId=${modId} tasks=${JSON.stringify(last)}`
  )
}

async function archiveModViaIpc(
  win: Page,
  modId: string,
  tag: string,
  ownTaskIds: string[]
): Promise<{ taskId: string; task: QueueTask }> {
  const res = await win.evaluate(async ({ id }) => {
    const r = await (window as any).lz.cloud.archiveMod({
      gameId: 'zzz',
      modId: id,
      forceReupload: false
    })
    return r
  }, { id: modId })
  if (!res?.ok) {
    log(`[${tag}] archiveMod 返回失败: code=${res?.code} message=${res?.message}`)
  }
  expect(res?.ok, `${tag} archiveMod 应成功入队`).toBe(true)
  const taskId: string = res.data.taskId
  ownTaskIds.push(taskId)
  log(`[${tag}] archiveMod 入队 taskId=${taskId} modId=${modId}`)
  const task = await waitForTaskTerminal(win, taskId, 180_000, tag)
  expect(task.phase, `${tag} 归档任务应 completed`).toBe('completed')
  return { taskId, task }
}

async function restoreModViaIpc(
  win: Page,
  modId: string,
  tag: string,
  ownTaskIds: string[]
): Promise<{ taskId: string; task: QueueTask }> {
  const res = await win.evaluate(async ({ id }) => {
    const r = await (window as any).lz.cloud.restoreMod({ gameId: 'zzz', modId: id })
    return r
  }, { id: modId })
  if (!res?.ok) {
    log(`[${tag}] restoreMod 返回失败: code=${res?.code} message=${res?.message}`)
  }
  expect(res?.ok, `${tag} restoreMod 应成功入队`).toBe(true)
  const taskId: string = res.data.taskId
  ownTaskIds.push(taskId)
  log(`[${tag}] restoreMod 入队 taskId=${taskId} modId=${modId}`)
  const task = await waitForTaskTerminal(win, taskId, 180_000, tag)
  expect(task.phase, `${tag} 恢复任务应 completed`).toBe('completed')
  return { taskId, task }
}

async function openModDetailFromList(win: Page, modName: string): Promise<void> {
  await win.getByRole('tab', { name: '角色库', exact: true }).click()
  const charEntry = win.locator('aside').getByText(CHAR, { exact: true }).first()
  await expect(charEntry).toBeVisible({ timeout: 20_000 })
  await charEntry.click()
  const heading = win.getByRole('heading', { name: modName, exact: true }).first()
  await expect(heading).toBeVisible({ timeout: 20_000 })
  await heading.click()
  await expect(win.getByRole('button', { name: '云端归档', exact: true })).toBeVisible({
    timeout: 20_000
  })
  await win.waitForTimeout(400)
}

interface ProgressEntry {
  taskId: string
  modId: string
  type: string
  phase: string
  errorCode: string | null
  errorMessage: string | null
  at: number
}

async function attachProgressHistory(win: Page): Promise<void> {
  await win.evaluate(() => {
    const w = window as any
    w.__m5retryProgress = []
    try {
      w.__m5retryProgressOff = w.lz.cloud.onProgress((task: any) => {
        try {
          w.__m5retryProgress.push({
            taskId: task.taskId,
            modId: task.modId,
            type: task.type,
            phase: task.phase,
            errorCode: task.errorCode ?? null,
            errorMessage: task.errorMessage ?? null,
            at: Date.now()
          })
          if (w.__m5retryProgress.length > 5000) w.__m5retryProgress.splice(0, 1000)
        } catch {
          /* ignore */
        }
      })
    } catch (err) {
      w.__m5retryProgressError = String(err)
    }
  })
}

async function getProgressHistory(win: Page, taskId: string): Promise<ProgressEntry[]> {
  return win.evaluate(async ({ id }) => {
    const w = window as any
    const list = Array.isArray(w.__m5retryProgress) ? w.__m5retryProgress : []
    return list
      .filter((e: any) => e.taskId === id)
      .map((e: any) => ({
        taskId: e.taskId,
        modId: e.modId,
        type: e.type,
        phase: e.phase,
        errorCode: e.errorCode ?? null,
        errorMessage: e.errorMessage ?? null,
        at: e.at
      }))
  }, { id: taskId })
}

function uniquePhases(entries: ProgressEntry[]): string[] {
  const out: string[] = []
  for (const e of entries) {
    if (out[out.length - 1] !== e.phase) out.push(e.phase)
  }
  return out
}

function proxyEventsOf(
  proxy: FaultInjectingWebDavProxy,
  method: string,
  pathIncludes: string,
  pathEndsWith?: string
): ProxyEvent[] {
  return proxy
    .getEvents()
    .filter(
      (e) =>
        e.method === method &&
        e.path.includes(pathIncludes) &&
        (pathEndsWith === undefined || e.path.endsWith(pathEndsWith))
    )
}

function logProxyEvents(tag: string, events: ProxyEvent[]): void {
  if (events.length === 0) {
    log(`[proxy:${tag}] (无匹配事件)`)
    return
  }
  for (const e of events) log(`[proxy:${tag}] ${formatProxyEvent(e)}`)
}

function writeSyntheticMod(modName: string): string {
  const dir = path.join(CHAR_DIR, `DISABLED_${modName}`)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const iso = new Date().toISOString()
  fs.writeFileSync(
    path.join(dir, 'mod.ini'),
    `; M5RETRY synthetic fixture ${modName}\n[Constants]\nname = ${modName}\n`,
    'utf8'
  )
  fs.writeFileSync(path.join(dir, 'texture.dds'), crypto.randomBytes(48 * 1024))
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'sub', 'data.bin'), crypto.randomBytes(16 * 1024))
  const meta = {
    name: modName,
    author: 'M5RETRY Test Fixture',
    version: '1.0.0',
    description: `M5RETRY synthetic retry gate fixture ${modName}`,
    createdAt: iso,
    updatedAt: iso
  }
  fs.writeFileSync(path.join(dir, 'mod.json'), JSON.stringify(meta, null, 2), 'utf8')
  return dir
}

test('M5 §6.2 429/503 + Retry-After 真机等价门禁', async () => {
  test.setTimeout(1_200_000)
  const runTag = `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`
  const prefix = `M5GUI_${runTag}_`
  const names = {
    a: `${prefix}RETRYA`,
    b: `${prefix}RETRYB`,
    c: `${prefix}RETRYC`
  }
  const allNames = [names.a, names.b, names.c]

  logPath = path.join(EVIDENCE_DIR, 'evidence-m5-retry-gate.log')
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true })
  fs.writeFileSync(logPath, '', 'utf8')
  const backupRoot = path.join(EVIDENCE_DIR, `m5retry-backup-${runTag}`)

  const ownTaskIds: string[] = []
  const ownDirs = new Set<string>()
  for (const n of allNames) {
    ownDirs.add(path.join(CHAR_DIR, n))
    ownDirs.add(path.join(CHAR_DIR, `DISABLED_${n}`))
  }
  const archivedOnce = new Set<string>()
  const remoteDeletedNames = new Set<string>()
  const archiveIds: Record<string, string> = {}
  const cleanupIssues: string[] = []
  const preContentSnapshots: Record<string, Snapshot> = {}
  const preFullSnapshots: Record<string, Snapshot> = {}
  const preExistingWalFiles: string[] = []

  let app: ElectronApplication | null = null
  let win: Page | null = null
  let proxy: FaultInjectingWebDavProxy | null = null
  let originalCfg: SafeConfig | null = null
  let testConfigApplied = false
  let configRestoredViaIpc = false
  let origCacheExisted = false
  let cacheBackupDir = ''
  let origCacheSnap: Snapshot = {}
  let cacheBackupTaken = false
  let failure: unknown = null
  let realModHashesBefore: Record<string, { file: string; sha: string; size: number }> = {}
  let realEnabledBefore: string[] = []

  try {
    log(`================ M5 §6.2 retry gate 开始 runTag=${runTag} ================`)
    log(`worktree=${WORKTREE}`)
    log(`证据目录=${EVIDENCE_DIR} 内部日志=${logPath}`)
    log(`合成 Mod 名称=${JSON.stringify(names)} 专用远端根=${NEW_REMOTE_BASE}`)

    // ================= 步骤 0：环境只读检查 + 基线 =================
    const electronList = tasklist('electron.exe')
    log(`[前置] tasklist electron.exe:\n${electronList.trim()}`)
    expect(isProcessAbsent(electronList, 'electron.exe'), '启动前不应有 electron 残留进程').toBe(true)

    const gitHead = execSync('git rev-parse HEAD', { cwd: WORKTREE, encoding: 'utf8' }).trim()
    const gitStatusBefore = execSync('git status --short', { cwd: WORKTREE, encoding: 'utf8' }).trim()
    log(`[前置] HEAD=${gitHead} git status --short=${JSON.stringify(gitStatusBefore)}`)
    expect(gitStatusBefore, '测试前 worktree 必须干净（控制侧先提交并重建 dist）').toBe('')
    const expectedHead = process.env.LZ_EXPECTED_HEAD
    if (expectedHead) {
      expect(gitHead.startsWith(expectedHead), `worktree HEAD 应以 ${expectedHead} 开头`).toBe(true)
    }
    const mainEntry = path.join(WORKTREE, 'dist', 'main', 'index.cjs')
    const electronExe = path.join(WORKTREE, 'node_modules', 'electron', 'dist', 'electron.exe')
    expect(fs.existsSync(electronExe), `electron.exe 不存在: ${electronExe}`).toBe(true)
    expect(fs.existsSync(mainEntry), `dist/main/index.cjs 不存在: ${mainEntry}`).toBe(true)
    const mainBundle = fs.readFileSync(mainEntry, 'utf8')
    expect(
      mainBundle.includes('已重试') && mainBundle.includes('服务端限流') && mainBundle.includes('服务暂不可用'),
      'dist/main/index.cjs 应包含 §6.2 重试错误文案（控制侧先重建 dist）'
    ).toBe(true)
    log(
      `[前置] dist/main/index.cjs size=${fs.statSync(mainEntry).size} mtime=${fs.statSync(mainEntry).mtime.toISOString()} sha256=${sha256File(mainEntry)}`
    )

    // 真实 Mod mod.json 基线（只读）
    const realMods: Array<{ key: string; file: string }> = [
      {
        key: 'ZZMI RabbitFX',
        file: path.join(CHAR_DIR, 'DISABLED_ZZMI RabbitFX - Glow FX + Censor Remover', 'mod.json')
      },
      {
        key: '月纱花嫁',
        file: path.join(MODS_ROOT, '维琳娜', 'DISABLED_维琳娜-月纱花嫁-1.2版', 'mod.json')
      }
    ]
    for (const rm of realMods) {
      expect(fs.existsSync(rm.file), `真实 Mod mod.json 应存在: ${rm.file}`).toBe(true)
      realModHashesBefore[rm.key] = {
        file: rm.file,
        sha: sha256File(rm.file),
        size: fs.statSync(rm.file).size
      }
    }
    log(
      `[前置] 真实 Mod mod.json 基线: ${JSON.stringify(
        Object.fromEntries(
          Object.entries(realModHashesBefore).map(([k, v]) => [k, { size: v.size, sha: v.sha }])
        )
      )}`
    )

    const enabledReal: string[] = []
    for (const entry of fs.readdirSync(MODS_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('__')) continue
      const charDir = path.join(MODS_ROOT, entry.name)
      for (const m of fs.readdirSync(charDir, { withFileTypes: true })) {
        if (!m.isDirectory()) continue
        if (m.name.startsWith('.') || m.name.startsWith('DISABLED_')) continue
        enabledReal.push(`${entry.name}::${m.name}`)
      }
    }
    enabledReal.sort()
    log(`[前置] 当前真实已启用 Mod: ${JSON.stringify(enabledReal)}`)
    expect(enabledReal.length, '当前应能读到真实已启用 Mod').toBeGreaterThan(0)
    realEnabledBefore = enabledReal

    // cloud-wal 现有文件（绝不触碰非本次文件）
    fs.mkdirSync(WAL_DIR, { recursive: true })
    for (const f of fs.readdirSync(WAL_DIR)) preExistingWalFiles.push(f)
    log(`[前置] cloud-wal 现有文件: ${JSON.stringify(preExistingWalFiles)}`)
    for (const f of preExistingWalFiles) {
      expect(f.includes(runTag), 'cloud-wal 不应有本次 runTag 残留').toBe(false)
    }

    // 备份 cloud-cache（测试会读取测试根 manifest 并重写缓存，结束时逐字节还原）
    origCacheExisted = fs.existsSync(CLOUD_CACHE_DIR)
    if (origCacheExisted) {
      fs.mkdirSync(backupRoot, { recursive: true })
      cacheBackupDir = path.join(backupRoot, 'cloud-cache')
      fs.cpSync(CLOUD_CACHE_DIR, cacheBackupDir, { recursive: true, preserveTimestamps: true })
      origCacheSnap = snapshotDir(CLOUD_CACHE_DIR)
      cacheBackupTaken = true
      log(
        `[备份] cloud-cache 文件数=${Object.keys(origCacheSnap).length} manifestSha=${fs.existsSync(MANIFEST_CACHE_PATH) ? sha256File(MANIFEST_CACHE_PATH) : '(无)'}`
      )
    } else {
      log('[备份] cloud-cache 目录不存在')
    }
    if (fs.existsSync(MANIFEST_CACHE_PATH)) {
      const oldManifest = JSON.parse(fs.readFileSync(MANIFEST_CACHE_PATH, 'utf8'))
      log(
        `[前置] 测试前 manifest 缓存 revision=${oldManifest.revision} entries=${Object.keys(oldManifest.entries || {}).length}`
      )
    }

    // ================= 步骤 1：创建合成 Mod 并记录快照 =================
    for (const n of allNames) {
      const dir = writeSyntheticMod(n)
      preContentSnapshots[n] = contentSnapshot(dir)
      preFullSnapshots[n] = snapshotDir(dir)
      ownDirs.add(dir)
      log(
        `[fixture] ${n} dir=${dir} 文件=${JSON.stringify(Object.keys(preFullSnapshots[n]))} 内容sha短摘要=${snapshotKey(preContentSnapshots[n]).length}`
      )
    }

    // ================= 步骤 2：启动 Electron =================
    log('[launch] 启动 Electron（worktree 构建产物）')
    app = await electron.launch({
      executablePath: electronExe,
      args: [mainEntry],
      cwd: WORKTREE,
      timeout: 30_000
    })
    log(`[launch] _electron.launch 成功 pid=${app.process().pid}`)
    const appInfo = await app.evaluate(({ app: electronApp }) => ({
      version: electronApp.getVersion(),
      appPath: electronApp.getAppPath(),
      resourcesPath: process.resourcesPath,
      execPath: process.execPath
    }))
    log(`[launch] 应用信息: ${JSON.stringify(appInfo)}`)
    win = await waitForMainWindow(app, 30_000)
    await win.waitForLoadState('domcontentloaded')
    log(`[launch] 主窗口: title=${await win.title()}`)
    await expect(win.getByRole('tab', { name: '角色库', exact: true })).toBeVisible({ timeout: 20_000 })

    // 捕获原始配置（webdavUrl 只保存在内存，绝不打印）
    const cfg = await win.evaluate(async () => {
      const cfg = await (window as any).lz.getConfig()
      const ca = cfg?.cloudArchive || {}
      return {
        activeGameId: cfg?.activeGameId,
        enabled: ca.enabled,
        backendProfile: ca.backendProfile,
        remoteBasePath: ca.remoteBasePath,
        uploadLimitKBps: ca.uploadLimitKBps,
        pauseWhenGameRunning: ca.pauseWhenGameRunning,
        webdavUrl: typeof ca.webdavUrl === 'string' ? ca.webdavUrl : '',
        compressionLevel: ca.compressionLevel
      }
    })
    originalCfg = cfg as SafeConfig
    log(
      `[config] 原始非敏感配置: activeGameId=${cfg.activeGameId} enabled=${cfg.enabled} backendProfile=${cfg.backendProfile} remoteBasePath=${cfg.remoteBasePath} uploadLimitKBps=${cfg.uploadLimitKBps} pauseWhenGameRunning=${cfg.pauseWhenGameRunning} compressionLevel=${cfg.compressionLevel} webdavUrlLen=${String(cfg.webdavUrl || '').length}`
    )
    expect(cfg.activeGameId).toBe(GAME_ID)
    expect(cfg.enabled, '云归档应已启用').toBe(true)
    expect(cfg.backendProfile).toBe('standard_webdav')
    expect(cfg.remoteBasePath, '远端根原值应为 /LZManagerArchive').toBe(ORIG_BASE)
    expect(cfg.uploadLimitKBps, '上传限速原值应为 2048').toBe(ORIG_LIMIT)
    expect(typeof cfg.pauseWhenGameRunning, 'pauseWhenGameRunning 原值应为布尔值').toBe('boolean')
    expect(String(cfg.webdavUrl || '').length, '真实配置应有 webdavUrl').toBeGreaterThan(0)

    await attachProgressHistory(win)

    // ================= 步骤 3：启动故障代理并临时改配置 =================
    const startedProxy = new FaultInjectingWebDavProxy(originalCfg.webdavUrl)
    proxy = startedProxy
    const started = await startedProxy.start()
    const proxyUrl = started.url
    log(`[proxy] 已监听 127.0.0.1:${started.port}（上游地址仅保存在内存）`)

    log(`[config] 临时切换: remoteBasePath=${NEW_REMOTE_BASE} webdavUrl=代理回环地址 pauseWhenGameRunning=false`)
    const patchRes = await win.evaluate(
      async ({ base, url }) => {
        const lz = (window as any).lz
        const res = await lz.updateAppConfig({
          cloudArchive: {
            remoteBasePath: base,
            webdavUrl: url,
            pauseWhenGameRunning: false
          }
        })
        const cfg = await lz.getConfig()
        const ca = cfg?.cloudArchive || {}
        return {
          success: res?.success === true,
          readback: {
            remoteBasePath: ca.remoteBasePath,
            uploadLimitKBps: ca.uploadLimitKBps,
            pauseWhenGameRunning: ca.pauseWhenGameRunning,
            webdavUrlMatchesProxy: ca.webdavUrl === url
          }
        }
      },
      { base: NEW_REMOTE_BASE, url: proxyUrl }
    )
    log(`[config] updateAppConfig 返回/回读: ${JSON.stringify(patchRes)}`)
    expect(patchRes.success, 'config:updateApp 应返回 success').toBe(true)
    expect(patchRes.readback.remoteBasePath).toBe(NEW_REMOTE_BASE)
    expect(patchRes.readback.uploadLimitKBps).toBe(ORIG_LIMIT)
    expect(patchRes.readback.pauseWhenGameRunning).toBe(false)
    expect(patchRes.readback.webdavUrlMatchesProxy, '应用应临时指向本地故障代理').toBe(true)
    testConfigApplied = true

    // ================= 场景 A：Retry-After 秒数 =================
    log('================ 场景 A：Retry-After 秒数 ================')
    log('[A:propfind] 规则: PROPFIND nth=1 -> 429 + Retry-After=2；通过 cleanupOrphanBlobs(dryRun) 触发')
    startedProxy.clearRules()
    startedProxy.clearEvents()
    startedProxy.addRule({
      method: 'PROPFIND',
      pathIncludes: `${ROOT_PREFIX}/${GAME_ID}/blobs`,
      nth: 1,
      status: 429,
      retryAfter: 2
    })
    const cleanupRes = await win.evaluate(async () => {
      const res = await (window as any).lz.cloud.cleanupOrphanBlobs({
        gameId: 'zzz',
        dryRun: true,
        ignoreGraceWindow: true
      })
      if (!res?.ok) return { ok: false, code: res?.code, message: res?.message }
      const d = res.data || {}
      return {
        ok: true,
        data: {
          scannedCount: d.scannedCount,
          orphanCount: d.orphanCount,
          deletedCount: d.deletedCount,
          skippedRecentCount: d.skippedRecentCount,
          freedBytes: d.freedBytes,
          errors: d.errors
        }
      }
    })
    log(`[A:propfind] cleanupOrphanBlobs(dryRun) 返回: ${JSON.stringify(cleanupRes)}`)
    expect(cleanupRes?.ok, 'cleanupOrphanBlobs dryRun 应在重试后成功').toBe(true)
    const pfEvents = proxyEventsOf(startedProxy, 'PROPFIND', `${ROOT_PREFIX}/${GAME_ID}/blobs`)
    logProxyEvents('A:propfind', pfEvents)
    expect(pfEvents.length, 'PROPFIND 应恰好 2 次（1 次注入 + 1 次重试）').toBe(2)
    expect(pfEvents[0].injected).toBe(true)
    expect(pfEvents[0].status).toBe(429)
    expect(pfEvents[0].retryAfter).toBe('2')
    expect(pfEvents[0].upstreamStatus).toBeNull()
    expect(pfEvents[0].attempt).toBe(1)
    expect(pfEvents[1].injected).toBe(false)
    expect([200, 207, 404]).toContain(pfEvents[1].status)
    expect(pfEvents[1].upstreamStatus).toBe(pfEvents[1].status)
    expect(pfEvents[1].attempt).toBe(2)
    const pfGap = pfEvents[1].at - pfEvents[0].at
    log(`[A:propfind] Retry-After=2 实测到达间隔=${pfGap}ms`)
    expect(pfGap, 'PROPFIND 应按 Retry-After=2 等待后重试').toBeGreaterThanOrEqual(1900)
    expect(pfGap, 'PROPFIND 重试间隔不应异常偏大').toBeLessThan(8000)

    log('[A:archive] 规则: 首次 blob PUT -> 503 + Retry-After=2；首次 manifest.json PUT -> 429 + Retry-After=2')
    startedProxy.clearRules()
    startedProxy.clearEvents()
    const blobRuleA = startedProxy.addRule({
      method: 'PUT',
      pathIncludes: BLOB_PREFIX,
      pathEndsWith: '.7z',
      nth: 1,
      status: 503,
      retryAfter: 2
    })
    const manifestRuleA = startedProxy.addRule({
      method: 'PUT',
      pathEndsWith: MANIFEST_SUFFIX,
      nth: 1,
      status: 429,
      retryAfter: 2
    })
    log(`[A:archive] 规则 id: blob=${blobRuleA} manifest=${manifestRuleA}`)
    const aArch = await archiveModViaIpc(win, `${CHAR}::${names.a}`, 'A:archive', ownTaskIds)
    expect(aArch.task.phase).toBe('completed')
    const aArchived = await pollUntil(
      () => {
        const r = resolveModDir(CHAR_DIR, names.a)
        if (!r.fullPath) return null
        const j = readModJson(r.fullPath)
        return j?.cloudArchive?.status === 'archived' ? { ...r, json: j } : null
      },
      (v) => v !== null,
      15_000,
      `等待 ${names.a} mod.json.cloudArchive.status=archived`
    )
    const aMeta = logCloudMeta('A:archived', aArchived.fullPath as string)
    const aSkelSnap = snapshotDir(aArchived.fullPath as string)
    log(`[A:archived] 目录解析=${JSON.stringify(aArchived.matches)} 骨架文件=${JSON.stringify(Object.keys(aSkelSnap))}`)
    expect(aArchived.matches.length).toBe(1)
    expect(aArchived.dirName).toBe(`DISABLED_${names.a}`)
    expect(Object.keys(aSkelSnap).sort()).toEqual(['mod.json'])
    expect(aMeta.status).toBe('archived')
    expect(typeof aMeta.archiveId).toBe('string')
    expect(String(aMeta.archiveId).length).toBeGreaterThan(0)
    expect(String(aMeta.archiveSha256)).toMatch(/^[0-9a-f]{64}$/i)
    expect(aMeta.archiveSize).toBeGreaterThan(0)
    expect(aMeta.unpackedFileCount).toBeGreaterThanOrEqual(3)
    archiveIds[names.a] = aMeta.archiveId
    archivedOnce.add(names.a)

    const aBlobEvents = proxyEventsOf(startedProxy, 'PUT', BLOB_PREFIX, '.7z')
    const aManifestEvents = proxyEventsOf(startedProxy, 'PUT', '', MANIFEST_SUFFIX)
    logProxyEvents('A:blob', aBlobEvents)
    logProxyEvents('A:manifest', aManifestEvents)
    expect(aBlobEvents.length, 'A blob PUT 应恰好 2 次').toBe(2)
    expect(aBlobEvents[0].path).toBe(aBlobEvents[1].path)
    expect(aBlobEvents[0].injected).toBe(true)
    expect(aBlobEvents[0].status).toBe(503)
    expect(aBlobEvents[0].retryAfter).toBe('2')
    expect(aBlobEvents[0].upstreamStatus).toBeNull()
    expect(aBlobEvents[0].attempt).toBe(1)
    expect(aBlobEvents[0].ruleId).toBe(blobRuleA)
    expect(aBlobEvents[0].ruleMatch).toBe(1)
    expect(aBlobEvents[1].injected).toBe(false)
    expect(aBlobEvents[1].status).toBeGreaterThanOrEqual(200)
    expect(aBlobEvents[1].status).toBeLessThan(300)
    expect(aBlobEvents[1].upstreamStatus).toBe(aBlobEvents[1].status)
    expect(aBlobEvents[1].attempt).toBe(2)
    expect(aBlobEvents[1].requestBytes).toBeGreaterThan(0)
    expect(aBlobEvents[1].requestBytes).toBe(aBlobEvents[1].requestContentLength)
    const aBlobGap = aBlobEvents[1].at - aBlobEvents[0].at
    log(`[A:blob] Retry-After=2 实测到达间隔=${aBlobGap}ms 转发字节=${aBlobEvents[1].requestBytes}`)
    expect(aBlobGap).toBeGreaterThanOrEqual(1900)
    expect(aBlobGap).toBeLessThan(8000)
    const aBlobIdFromPath = path.basename(aBlobEvents[1].path, '.7z')
    expect(aBlobIdFromPath, 'blob 路径 archiveId 应与骨架 mod.json 一致').toBe(aMeta.archiveId)

    expect(aManifestEvents.length, 'A manifest.json PUT 应恰好 2 次').toBe(2)
    expect(aManifestEvents[0].injected).toBe(true)
    expect(aManifestEvents[0].status).toBe(429)
    expect(aManifestEvents[0].retryAfter).toBe('2')
    expect(aManifestEvents[0].upstreamStatus).toBeNull()
    expect(aManifestEvents[0].attempt).toBe(1)
    expect(aManifestEvents[0].ruleId).toBe(manifestRuleA)
    expect(aManifestEvents[1].injected).toBe(false)
    expect(aManifestEvents[1].status).toBeGreaterThanOrEqual(200)
    expect(aManifestEvents[1].status).toBeLessThan(300)
    expect(aManifestEvents[1].upstreamStatus).toBe(aManifestEvents[1].status)
    expect(aManifestEvents[1].attempt).toBe(2)
    expect(aManifestEvents[1].requestBytes).toBeGreaterThan(0)
    const aManifestGap = aManifestEvents[1].at - aManifestEvents[0].at
    log(`[A:manifest] Retry-After=2 实测到达间隔=${aManifestGap}ms 转发字节=${aManifestEvents[1].requestBytes}`)
    expect(aManifestGap).toBeGreaterThanOrEqual(1900)
    expect(aManifestGap).toBeLessThan(8000)

    const aEntry = readManifestEntry(names.a)
    log(`[A:manifest-entry] ${JSON.stringify(summarizeManifestEntry(aEntry))}`)
    expect(aEntry, 'manifest 缓存应包含 A 条目').toBeTruthy()
    expect(aEntry.deleted === true).toBe(false)
    expect(aEntry.archiveId).toBe(aMeta.archiveId)
    expect(aEntry.archiveSha256).toBe(aMeta.archiveSha256)
    expect(aEntry.archiveSize).toBe(aMeta.archiveSize)
    expect(aEntry.characterName).toBe(CHAR)
    expect(aEntry.folderName).toBe(names.a)

    const aHist = await getProgressHistory(win, aArch.taskId)
    const aPhases = uniquePhases(aHist)
    log(`[A:progress] phases=${JSON.stringify(aPhases)}`)
    expect(aPhases).toContain('uploading')
    expect(aPhases).toContain('finalizing')
    expect(aPhases).toContain('committing_manifest')
    expect(aPhases[aPhases.length - 1]).toBe('completed')
    await screenshotTo(win, 'm5retry-A-archived.png')

    // 场景 A 恢复：验证逐字节内容
    log('[A:restore] 触发恢复并校验内容逐字节一致')
    startedProxy.clearRules()
    startedProxy.clearEvents()
    const aRest = await restoreModViaIpc(win, `${CHAR}::${names.a}`, 'A:restore', ownTaskIds)
    const aRestored = await pollUntil(
      () => {
        const r = resolveModDir(CHAR_DIR, names.a)
        if (!r.fullPath) return null
        const j = readModJson(r.fullPath)
        return j?.cloudArchive?.status === 'local_synced' ? { ...r, json: j } : null
      },
      (v) => v !== null,
      15_000,
      `等待 ${names.a} 恢复为 local_synced`
    )
    const aRestoredSnap = contentSnapshot(aRestored.fullPath as string)
    const aContentSame = sameSnapshot(aRestoredSnap, preContentSnapshots[names.a])
    log(
      `[A:restored] dir=${aRestored.dirName} 文件=${JSON.stringify(Object.keys(aRestoredSnap))} 内容(除mod.json)逐字节一致=${aContentSame} archiveId保留=${aRestored.json.cloudArchive.archiveId === aMeta.archiveId}`
    )
    expect(aContentSame, 'A 恢复后的文件内容（除 mod.json）应与归档前逐字节一致').toBe(true)
    expect(aRestored.json.cloudArchive.archiveId).toBe(aMeta.archiveId)
    const aEntryAfterRestore = readManifestEntry(names.a)
    log(`[A:manifest-entry-after-restore] ${JSON.stringify(summarizeManifestEntry(aEntryAfterRestore))}`)
    expect(aEntryAfterRestore).toBeTruthy()
    expect(aEntryAfterRestore.deleted === true).toBe(false)
    expect(aEntryAfterRestore.archiveId).toBe(aMeta.archiveId)
    const aRestHist = await getProgressHistory(win, aRest.taskId)
    const aRestPhases = uniquePhases(aRestHist)
    log(`[A:restore:progress] phases=${JSON.stringify(aRestPhases)}`)
    expect(aRestPhases).toContain('downloading')
    expect(aRestPhases).toContain('verifying')
    expect(aRestHist[aRestHist.length - 1]?.phase).toBe('completed')
    await screenshotTo(win, 'm5retry-A-restored.png')
    log('================ 场景 A PASS ================')

    // ================= 场景 B：无 Retry-After 指数退避 =================
    log('================ 场景 B：无 Retry-After 指数退避 ================')
    startedProxy.clearRules()
    startedProxy.clearEvents()
    const blobRuleB = startedProxy.addRule({
      method: 'PUT',
      pathIncludes: BLOB_PREFIX,
      pathEndsWith: '.7z',
      nth: [1, 2],
      status: 503
    })
    log(`[B:archive] 规则 id=${blobRuleB} nth=[1,2] status=503 无 Retry-After`)
    const bArch = await archiveModViaIpc(win, `${CHAR}::${names.b}`, 'B:archive', ownTaskIds)
    expect(bArch.task.phase).toBe('completed')
    const bArchived = await pollUntil(
      () => {
        const r = resolveModDir(CHAR_DIR, names.b)
        if (!r.fullPath) return null
        const j = readModJson(r.fullPath)
        return j?.cloudArchive?.status === 'archived' ? { ...r, json: j } : null
      },
      (v) => v !== null,
      15_000,
      `等待 ${names.b} mod.json.cloudArchive.status=archived`
    )
    const bMeta = logCloudMeta('B:archived', bArchived.fullPath as string)
    expect(bMeta.status).toBe('archived')
    expect(String(bMeta.archiveSha256)).toMatch(/^[0-9a-f]{64}$/i)
    expect(bMeta.archiveSize).toBeGreaterThan(0)
    archiveIds[names.b] = bMeta.archiveId
    archivedOnce.add(names.b)

    const bBlobEvents = proxyEventsOf(startedProxy, 'PUT', BLOB_PREFIX, '.7z')
    logProxyEvents('B:blob', bBlobEvents)
    expect(bBlobEvents.length, 'B blob PUT 应恰好 3 次（两次 503 + 一次成功）').toBe(3)
    expect(bBlobEvents[0].path).toBe(bBlobEvents[1].path)
    expect(bBlobEvents[1].path).toBe(bBlobEvents[2].path)
    expect(bBlobEvents.map((e) => e.attempt)).toEqual([1, 2, 3])
    expect(bBlobEvents.map((e) => e.injected)).toEqual([true, true, false])
    expect(bBlobEvents[0].status).toBe(503)
    expect(bBlobEvents[0].retryAfter).toBeNull()
    expect(bBlobEvents[0].upstreamStatus).toBeNull()
    expect(bBlobEvents[0].ruleId).toBe(blobRuleB)
    expect(bBlobEvents[0].ruleMatch).toBe(1)
    expect(bBlobEvents[1].status).toBe(503)
    expect(bBlobEvents[1].retryAfter).toBeNull()
    expect(bBlobEvents[1].upstreamStatus).toBeNull()
    expect(bBlobEvents[1].ruleMatch).toBe(2)
    expect(bBlobEvents[2].injected).toBe(false)
    expect(bBlobEvents[2].status).toBeGreaterThanOrEqual(200)
    expect(bBlobEvents[2].status).toBeLessThan(300)
    expect(bBlobEvents[2].upstreamStatus).toBe(bBlobEvents[2].status)
    expect(bBlobEvents[2].requestBytes).toBeGreaterThan(0)
    expect(path.basename(bBlobEvents[2].path, '.7z')).toBe(bMeta.archiveId)
    const gap1 = bBlobEvents[1].at - bBlobEvents[0].at
    const gap2 = bBlobEvents[2].at - bBlobEvents[1].at
    log(
      `[B:backoff] 到达时间戳=${JSON.stringify(bBlobEvents.map((e) => e.at))} gap1=${gap1}ms gap2=${gap2}ms gap2/gap1=${(gap2 / gap1).toFixed(2)}`
    )
    expect(gap1, '第 1 次退避应约 1s（+0..250ms 抖动）').toBeGreaterThanOrEqual(900)
    expect(gap1, '第 1 次退避应约 1s（+0..250ms 抖动）').toBeLessThanOrEqual(1500)
    expect(gap2, '第 2 次退避应约 2s（+0..250ms 抖动）').toBeGreaterThanOrEqual(1800)
    expect(gap2, '第 2 次退避应约 2s（+0..250ms 抖动）').toBeLessThanOrEqual(2900)
    expect(gap2, '指数退避第二轮应明显大于第一轮').toBeGreaterThan(gap1 * 1.4)

    const bEntry = readManifestEntry(names.b)
    log(`[B:manifest-entry] ${JSON.stringify(summarizeManifestEntry(bEntry))}`)
    expect(bEntry).toBeTruthy()
    expect(bEntry.deleted === true).toBe(false)
    expect(bEntry.archiveId).toBe(bMeta.archiveId)
    expect(bEntry.archiveSha256).toBe(bMeta.archiveSha256)
    const bHist = await getProgressHistory(win, bArch.taskId)
    const bPhases = uniquePhases(bHist)
    log(`[B:progress] phases=${JSON.stringify(bPhases)}`)
    expect(bPhases).toContain('uploading')
    expect(bPhases[bPhases.length - 1]).toBe('completed')
    await screenshotTo(win, 'm5retry-B-backoff-archived.png')

    log('[B:restore] 触发恢复并校验内容逐字节一致')
    startedProxy.clearRules()
    startedProxy.clearEvents()
    const bRest = await restoreModViaIpc(win, `${CHAR}::${names.b}`, 'B:restore', ownTaskIds)
    const bRestored = await pollUntil(
      () => {
        const r = resolveModDir(CHAR_DIR, names.b)
        if (!r.fullPath) return null
        const j = readModJson(r.fullPath)
        return j?.cloudArchive?.status === 'local_synced' ? { ...r, json: j } : null
      },
      (v) => v !== null,
      15_000,
      `等待 ${names.b} 恢复为 local_synced`
    )
    const bRestoredSnap = contentSnapshot(bRestored.fullPath as string)
    const bContentSame = sameSnapshot(bRestoredSnap, preContentSnapshots[names.b])
    log(
      `[B:restored] dir=${bRestored.dirName} 文件=${JSON.stringify(Object.keys(bRestoredSnap))} 内容(除mod.json)逐字节一致=${bContentSame}`
    )
    expect(bContentSame, 'B 恢复后的文件内容（除 mod.json）应与归档前逐字节一致').toBe(true)
    expect(bRestored.json.cloudArchive.archiveId).toBe(bMeta.archiveId)
    const bRestHist = await getProgressHistory(win, bRest.taskId)
    log(`[B:restore:progress] phases=${JSON.stringify(uniquePhases(bRestHist))}`)
    expect(bRestHist[bRestHist.length - 1]?.phase).toBe('completed')
    log('================ 场景 B PASS ================')

    // ================= 场景 C：连续失败有界 + UI 可重试错误 =================
    log('================ 场景 C：连续失败有界 + UI 可重试错误 ================')
    startedProxy.clearRules()
    startedProxy.clearEvents()
    const blobRuleC = startedProxy.addRule({
      method: 'PUT',
      pathIncludes: BLOB_PREFIX,
      pathEndsWith: '.7z',
      status: 429,
      retryAfter: 1
    })
    log(`[C:fail] 持续规则 id=${blobRuleC} status=429 retryAfter=1；打开 ${names.c} 详情页由 UI 触发归档`)
    await openModDetailFromList(win, names.c)
    await screenshotTo(win, 'm5retry-C-detail-before.png')
    const excludeBeforeC = new Set(ownTaskIds)
    const archiveBtnC = win.getByRole('button', { name: '云端归档', exact: true })
    await expect(archiveBtnC).toBeEnabled({ timeout: 10_000 })
    await archiveBtnC.click()
    const cFailTaskId = await waitForNewTaskForMod(
      win,
      `${CHAR}::${names.c}`,
      excludeBeforeC,
      15_000,
      'C:fail:enqueue'
    )
    ownTaskIds.push(cFailTaskId)
    const cFailToast = await waitForToast(win, '已重试 4 次仍未恢复', 30_000)
    log(`[C:fail] 失败 toast 原文: ${cFailToast}`)
    await screenshotTo(win, 'm5retry-C-fail-toast.png')
    expect(cFailToast).toContain('云端归档失败')
    expect(cFailToast).toContain('HTTP 429')
    expect(cFailToast).toContain('服务端限流')
    expect(cFailToast).toContain('已重试 4 次仍未恢复')
    const cFailTask = await waitForTaskTerminal(win, cFailTaskId, 30_000, 'C:fail')
    expect(cFailTask.phase).toBe('failed')
    expect(cFailTask.errorCode).toBe('CLOUD_WEBDAV_HTTP_ERROR')
    log(`[C:fail] 终态 errorMessage=${cFailTask.errorMessage}`)
    expect(cFailTask.errorMessage || '').toContain('HTTP 429')
    expect(cFailTask.errorMessage || '').toContain('服务端限流')
    expect(cFailTask.errorMessage || '').toContain('已重试 4 次仍未恢复')

    const cFailBlobEvents = proxyEventsOf(startedProxy, 'PUT', BLOB_PREFIX, '.7z')
    logProxyEvents('C:fail:blob', cFailBlobEvents)
    expect(cFailBlobEvents.length, '持续 429 下应恰好尝试 5 次（首次 + 4 次重试）').toBe(5)
    expect(new Set(cFailBlobEvents.map((e) => e.path)).size).toBe(1)
    expect(cFailBlobEvents.map((e) => e.attempt)).toEqual([1, 2, 3, 4, 5])
    for (const ev of cFailBlobEvents) {
      expect(ev.injected).toBe(true)
      expect(ev.status).toBe(429)
      expect(ev.retryAfter).toBe('1')
      expect(ev.upstreamStatus).toBeNull()
      expect(ev.ruleId).toBe(blobRuleC)
    }
    const cGaps: number[] = []
    for (let i = 1; i < cFailBlobEvents.length; i += 1) {
      cGaps.push(cFailBlobEvents[i].at - cFailBlobEvents[i - 1].at)
    }
    log(`[C:fail] 5 次尝试到达间隔=${JSON.stringify(cGaps)}ms`)
    for (const gap of cGaps) {
      expect(gap, '每次重试应按 Retry-After=1 约 1s').toBeGreaterThanOrEqual(900)
      expect(gap).toBeLessThan(5000)
    }
    await sleep(1500)
    const cAfterWait = proxyEventsOf(startedProxy, 'PUT', BLOB_PREFIX, '.7z')
    log(`[C:fail] 任务失败后再等 1.5s 的 blob PUT 次数=${cAfterWait.length}（应仍为 5，不无限重试）`)
    expect(cAfterWait.length, '失败后不得继续重试（有界）').toBe(5)

    const cDirNow = resolveModDir(CHAR_DIR, names.c)
    expect(cDirNow.fullPath).not.toBeNull()
    expect(cDirNow.dirName).toBe(`DISABLED_${names.c}`)
    expect(cDirNow.matches.length).toBe(1)
    const cFullSnapNow = snapshotDir(cDirNow.fullPath as string)
    const cLocalIntact = sameSnapshot(cFullSnapNow, preFullSnapshots[names.c])
    log(
      `[C:fail] 失败后本地快照与初始一致=${cLocalIntact} 文件=${JSON.stringify(Object.keys(cFullSnapNow))} cloudArchive=${JSON.stringify(readModJson(cDirNow.fullPath as string)?.cloudArchive ?? null)}`
    )
    expect(cLocalIntact, '上传阶段失败后本地合成 Mod 应保持完整未变').toBe(true)
    expect(readModJson(cDirNow.fullPath as string)?.cloudArchive?.status).toBeUndefined()
    expect(fs.existsSync(path.join(WAL_DIR, `tx-${cFailTaskId}.json`)), '上传阶段失败不应留下 WAL').toBe(false)
    expect(readManifestEntry(names.c), '失败任务不应写入 manifest 条目').toBeFalsy()
    const cFailHist = await getProgressHistory(win, cFailTaskId)
    const cFailPhases = uniquePhases(cFailHist)
    log(`[C:fail:progress] phases=${JSON.stringify(cFailPhases)}`)
    expect(cFailPhases).toContain('uploading')
    expect(cFailPhases).toContain('failed')
    expect(cFailPhases).not.toContain('completed')

    log('[C:retry] 清除故障规则，通过 UI 再次点击「云端归档」')
    startedProxy.clearRules()
    startedProxy.clearEvents()
    const excludeBeforeRetry = new Set(ownTaskIds)
    const retryBtnC = win.getByRole('button', { name: '云端归档', exact: true })
    await expect(retryBtnC).toBeEnabled({ timeout: 15_000 })
    await retryBtnC.click()
    const cRetryTaskId = await waitForNewTaskForMod(
      win,
      `${CHAR}::${names.c}`,
      excludeBeforeRetry,
      15_000,
      'C:retry:enqueue'
    )
    ownTaskIds.push(cRetryTaskId)
    const cRetryTask = await waitForTaskTerminal(win, cRetryTaskId, 180_000, 'C:retry')
    expect(cRetryTask.phase).toBe('completed')
    const cArchived = await pollUntil(
      () => {
        const r = resolveModDir(CHAR_DIR, names.c)
        if (!r.fullPath) return null
        const j = readModJson(r.fullPath)
        return j?.cloudArchive?.status === 'archived' ? { ...r, json: j } : null
      },
      (v) => v !== null,
      15_000,
      `等待 ${names.c} 重新归档为 archived`
    )
    const cMeta = logCloudMeta('C:archived', cArchived.fullPath as string)
    expect(cMeta.status).toBe('archived')
    archiveIds[names.c] = cMeta.archiveId
    archivedOnce.add(names.c)
    await expect(win.getByRole('button', { name: '从云端恢复', exact: true })).toBeVisible({
      timeout: 20_000
    })
    await screenshotTo(win, 'm5retry-C-retry-success.png')
    const cRetryBlobEvents = proxyEventsOf(startedProxy, 'PUT', BLOB_PREFIX, '.7z')
    logProxyEvents('C:retry:blob', cRetryBlobEvents)
    expect(cRetryBlobEvents.length, '清除故障后一次归档只应转发 1 次 blob PUT').toBe(1)
    expect(cRetryBlobEvents[0].injected).toBe(false)
    expect(cRetryBlobEvents[0].status).toBeGreaterThanOrEqual(200)
    expect(cRetryBlobEvents[0].status).toBeLessThan(300)
    expect(cRetryBlobEvents[0].upstreamStatus).toBe(cRetryBlobEvents[0].status)
    expect(cRetryBlobEvents[0].requestBytes).toBeGreaterThan(0)
    expect(path.basename(cRetryBlobEvents[0].path, '.7z')).toBe(cMeta.archiveId)
    const cRetryEntry = readManifestEntry(names.c)
    log(`[C:manifest-entry] ${JSON.stringify(summarizeManifestEntry(cRetryEntry))}`)
    expect(cRetryEntry).toBeTruthy()
    expect(cRetryEntry.deleted === true).toBe(false)
    expect(cRetryEntry.archiveId).toBe(cMeta.archiveId)
    expect(cRetryEntry.archiveSha256).toBe(cMeta.archiveSha256)
    const cRetryHist = await getProgressHistory(win, cRetryTaskId)
    const cRetryPhases = uniquePhases(cRetryHist)
    log(`[C:retry:progress] phases=${JSON.stringify(cRetryPhases)}`)
    expect(cRetryPhases).toContain('uploading')
    expect(cRetryPhases[cRetryPhases.length - 1]).toBe('completed')

    log('[C:restore] 触发恢复并校验内容逐字节一致')
    startedProxy.clearRules()
    startedProxy.clearEvents()
    const cRest = await restoreModViaIpc(win, `${CHAR}::${names.c}`, 'C:restore', ownTaskIds)
    const cRestored = await pollUntil(
      () => {
        const r = resolveModDir(CHAR_DIR, names.c)
        if (!r.fullPath) return null
        const j = readModJson(r.fullPath)
        return j?.cloudArchive?.status === 'local_synced' ? { ...r, json: j } : null
      },
      (v) => v !== null,
      15_000,
      `等待 ${names.c} 恢复为 local_synced`
    )
    const cRestoredSnap = contentSnapshot(cRestored.fullPath as string)
    const cContentSame = sameSnapshot(cRestoredSnap, preContentSnapshots[names.c])
    log(
      `[C:restored] dir=${cRestored.dirName} 文件=${JSON.stringify(Object.keys(cRestoredSnap))} 内容(除mod.json)逐字节一致=${cContentSame}`
    )
    expect(cContentSame, 'C 恢复后的文件内容（除 mod.json）应与归档前逐字节一致').toBe(true)
    expect(cRestored.json.cloudArchive.archiveId).toBe(cMeta.archiveId)
    expect(cRest.task.phase).toBe('completed')
    await screenshotTo(win, 'm5retry-C-restored.png')
    log('================ 场景 C PASS ================')
    log('================ 测试主体全部通过 ================')
  } catch (err: any) {
    failure = err
    log(`[异常] 测试主体中断: ${err instanceof Error ? err.stack || err.message : String(err)}`)
  } finally {
    log('================ finally 恢复与清理 开始 ================')
    // 0) 先清空故障规则，保证清理请求不被注入
    try {
      if (proxy) proxy.clearRules()
    } catch {
      /* ignore */
    }

    // 1) 应用仍在运行且配置指向测试根时：先取消未终态自有任务、删本轮自有远端归档，再恢复原配置
    if (win && app && originalCfg) {
      if (proxy && testConfigApplied) {
        let ownTasksDrained = true
        try {
          const qs0 = await getQueueState(win)
          if (!qs0?.ok) {
            ownTasksDrained = false
            cleanupIssues.push('取消前无法读取队列状态，跳过远端清理')
          } else {
            const running = (qs0.data.tasks as QueueTask[]).filter(
              (t) => ownTaskIds.includes(t.taskId) && !['completed', 'failed', 'cancelled'].includes(t.phase)
            )
            if (running.length > 0) {
              log(`[finally:cancel] 取消未终态自有任务: ${running.map((t) => `${t.taskId}:${t.phase}`).join(',')}`)
              for (const t of running) {
                try {
                  await win.evaluate(async ({ id }) => {
                    const r = await (window as any).lz.cloud.cancelTask({ taskId: id })
                    return r?.ok === true
                  }, { id: t.taskId })
                } catch {
                  /* ignore */
                }
              }
              let still: QueueTask[] = running
              for (let i = 0; i < 60; i += 1) {
                await sleep(500)
                const q = await getQueueState(win)
                still = ((q?.data?.tasks as QueueTask[]) || []).filter(
                  (t) => ownTaskIds.includes(t.taskId) && !['completed', 'failed', 'cancelled'].includes(t.phase)
                )
                if (still.length === 0) break
              }
              if (still.length > 0) {
                ownTasksDrained = false
                cleanupIssues.push(`自有任务 30s 内未到终态，跳过远端清理: ${still.map((t) => `${t.taskId}:${t.phase}`).join(',')}`)
              }
            }
          }
        } catch (e) {
          ownTasksDrained = false
          cleanupIssues.push(`取消前读取自有任务状态异常，跳过远端清理: ${String(e).slice(0, 200)}`)
          log(`[finally:cancel] 异常: ${String(e).slice(0, 200)}`)
        }

        proxy.clearRules()
        log('[finally:ownRemote] 在恢复原配置前，经代理从测试根删除本轮合成 Mod 的远端归档')
        for (const name of allNames) {
          if (remoteDeletedNames.has(name)) continue
          if (!ownTasksDrained) {
            log(`[finally:ownRemote] 自有任务未终止，跳过 ${name}`)
            continue
          }
          try {
            const r = await win.evaluate(async ({ modId, expectedRoot }) => {
              const lz = (window as any).lz
              const cfg = await lz.getConfig()
              if (cfg?.cloudArchive?.remoteBasePath !== expectedRoot) {
                return { ok: false, code: 'CLEANUP_TEST_ROOT_NOT_CONFIRMED' }
              }
              const res = await lz.cloud.deleteRemoteArchive({
                gameId: 'zzz',
                modId,
                deleteLocalSkeleton: false
              })
              if (!res?.ok) return { ok: false, code: res?.code, message: res?.message }
              return {
                ok: true,
                data: {
                  deleted: res.data?.deleted,
                  manifestEntryFound: res.data?.manifestEntryFound,
                  localDeleted: res.data?.localDeleted
                }
              }
            }, { modId: `${CHAR}::${name}`, expectedRoot: NEW_REMOTE_BASE })
            log(`[finally:ownRemote] ${name}: ${JSON.stringify(r)}`)
            if (r?.ok && r.data?.deleted) {
              remoteDeletedNames.add(name)
              if (archivedOnce.has(name) && r.data.manifestEntryFound !== true) {
                cleanupIssues.push(`清理自有远端归档 ${name} 时远端 manifest 未找到条目`)
              }
            } else {
              cleanupIssues.push(`清理自有远端归档失败 ${name}: ${JSON.stringify(r)}`)
            }
          } catch (e) {
            cleanupIssues.push(`清理自有远端归档异常 ${name}: ${String(e).slice(0, 200)}`)
            log(`[finally:ownRemote] ${name} 异常: ${String(e).slice(0, 200)}`)
          }
        }
        for (const name of allNames) {
          try {
            log(`[finally:manifest-cache] ${name}: ${JSON.stringify(summarizeManifestEntry(readManifestEntry(name)))}`)
          } catch {
            /* ignore */
          }
        }
      }

      try {
        const res = await win.evaluate(async (orig: any) => {
          const lz = (window as any).lz
          const r = await lz.updateAppConfig({
            cloudArchive: {
              remoteBasePath: orig.remoteBasePath,
              uploadLimitKBps: orig.uploadLimitKBps,
              pauseWhenGameRunning: orig.pauseWhenGameRunning,
              webdavUrl: orig.webdavUrl
            }
          })
          const cfg = await lz.getConfig()
          const ca = cfg?.cloudArchive || {}
          return {
            success: r?.success === true,
            readback: {
              activeGameId: cfg?.activeGameId,
              enabled: ca.enabled,
              backendProfile: ca.backendProfile,
              remoteBasePath: ca.remoteBasePath,
              uploadLimitKBps: ca.uploadLimitKBps,
              pauseWhenGameRunning: ca.pauseWhenGameRunning,
              webdavUrlMatchesOriginal: ca.webdavUrl === orig.webdavUrl
            }
          }
        }, originalCfg)
        configRestoredViaIpc = res.success === true
        log(`[finally:config] IPC 恢复结果: ${JSON.stringify(res)}`)
        if (
          !res.success ||
          res.readback.activeGameId !== originalCfg.activeGameId ||
          res.readback.enabled !== originalCfg.enabled ||
          res.readback.backendProfile !== originalCfg.backendProfile ||
          res.readback.remoteBasePath !== originalCfg.remoteBasePath ||
          res.readback.uploadLimitKBps !== originalCfg.uploadLimitKBps ||
          res.readback.pauseWhenGameRunning !== originalCfg.pauseWhenGameRunning ||
          !res.readback.webdavUrlMatchesOriginal
        ) {
          cleanupIssues.push(`配置 IPC 恢复回读不一致: ${JSON.stringify(res)}`)
        }
      } catch (e) {
        cleanupIssues.push(`配置 IPC 恢复异常: ${String(e)}`)
        log(`[finally:config] IPC 恢复异常: ${String(e)}`)
      }
    } else {
      log('[finally:config] 未启动应用或未捕获原始配置，跳过 IPC 恢复')
    }

    // 2) 关闭自己启动的 Electron 实例（仅兜底强杀本次 pid 进程树）
    if (app) {
      const proc = app.process()
      const pid = proc.pid
      let exited = proc.exitCode !== null
      proc.once('exit', (code, signal) => {
        exited = true
        log(`[finally:exit] 进程 ${pid} exit 事件: code=${code} signal=${signal}`)
      })
      log(`[finally:exit] 关闭本测试启动的 Electron pid=${pid}（app.exit(0)）`)
      try {
        const r = await Promise.race([
          app
            .evaluate(({ app: electronApp }) => electronApp.exit(0))
            .then(() => 'app.exit(0) evaluate 已返回')
            .catch((err) => `app.exit(0) evaluate 异常: ${String(err)}`),
          sleep(10_000).then(() => 'app.exit(0) evaluate 等待超时')
        ])
        log(`[finally:exit] ${r}`)
      } catch (err) {
        log(`[finally:exit] app.exit(0) 异常: ${String(err)}`)
      }
      for (let i = 0; i < 50 && !exited; i += 1) await sleep(100)
      if (!exited) {
        log('[finally:exit] 进程 5s 内未退出，尝试 app.close()')
        try {
          const r = await Promise.race([
            app
              .close()
              .then(() => 'app.close() 已返回')
              .catch((err) => `app.close() 异常: ${String(err)}`),
            sleep(8_000).then(() => 'app.close() 等待超时')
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
          log(`[finally:exit] taskkill 输出: ${normalize(out).slice(0, 300)}`)
        } catch (err: any) {
          log(`[finally:exit] taskkill 异常: ${String(err?.message || err).slice(0, 300)}`)
        }
        for (let i = 0; i < 30 && !exited; i += 1) await sleep(100)
      }
      log(`[finally:exit] 应用关闭流程完成 exited=${exited} exitCode=${proc.exitCode}`)
    }

    // 3) 记录代理尾部事件并关闭代理
    if (proxy) {
      try {
        const evs = proxy.getEvents()
        log(`[finally:proxy] 累计事件数=${evs.length} stats=${JSON.stringify(proxy.stats())}`)
        for (const e of evs.slice(-40)) log(`[finally:proxy:tail] ${formatProxyEvent(e)}`)
      } catch {
        /* ignore */
      }
      try {
        await proxy.close()
        log(
          `[finally:proxy] 代理已关闭 isClosed=${proxy.isClosed} activeSocketCount=${proxy.activeSocketCount}`
        )
        if (!proxy.isClosed) cleanupIssues.push('代理未进入关闭状态')
        if (proxy.activeSocketCount !== 0) cleanupIssues.push(`代理关闭后仍有 ${proxy.activeSocketCount} 个活动 socket`)
      } catch (err) {
        cleanupIssues.push(`关闭代理异常: ${String(err)}`)
        log(`[finally:proxy] 关闭代理异常: ${String(err)}`)
      }
    }

    // 4) 清理本次合成目录 / 兄弟 stage|bak / WAL / 临时包（只清本次 runTag 或 ownTaskIds 相关）
    try {
      const removedDirs: string[] = []
      if (fs.existsSync(CHAR_DIR)) {
        for (const n of fs.readdirSync(CHAR_DIR)) {
          const abs = path.join(CHAR_DIR, n)
          const isOwn =
            ownDirs.has(abs) ||
            n.includes(runTag) ||
            (n.startsWith('.__lzt_') && ownTaskIds.some((id) => n.includes(id)))
          if (isOwn) {
            fs.rmSync(abs, { recursive: true, force: true })
            removedDirs.push(abs)
          }
        }
      }
      log(`[finally:dirs] 删除自身合成/阶段/备份目录 ${removedDirs.length} 个: ${JSON.stringify(removedDirs)}`)

      const removedWals: string[] = []
      if (fs.existsSync(WAL_DIR)) {
        for (const n of fs.readdirSync(WAL_DIR)) {
          if (n.includes(runTag) || ownTaskIds.some((id) => n.includes(id))) {
            fs.rmSync(path.join(WAL_DIR, n), { recursive: true, force: true })
            removedWals.push(n)
          }
        }
      }
      log(`[finally:wal] 删除自身 WAL 文件: ${JSON.stringify(removedWals)}`)

      if (fs.existsSync(CLOUD_TMP_DIR)) {
        const tmpRemoved: string[] = []
        for (const n of fs.readdirSync(CLOUD_TMP_DIR)) {
          if (n.includes(runTag) || ownTaskIds.some((id) => n.includes(id))) {
            fs.rmSync(path.join(CLOUD_TMP_DIR, n), { recursive: true, force: true })
            tmpRemoved.push(n)
          }
        }
        log(
          `[finally:tmp] .lz_cloud_tmp 清理自身 taskId 临时文件: ${JSON.stringify(tmpRemoved)}；当前剩余=${JSON.stringify(fs.readdirSync(CLOUD_TMP_DIR))}`
        )
      } else {
        log('[finally:tmp] .lz_cloud_tmp 不存在')
      }
    } catch (err) {
      cleanupIssues.push(`清理合成目录/WAL 异常: ${String(err)}`)
      log(`[finally:dirs] 清理异常: ${String(err)}`)
    }

    // 5) 还原 cloud-cache（应用已退出）
    try {
      if (cacheBackupTaken) {
        fs.rmSync(CLOUD_CACHE_DIR, { recursive: true, force: true })
        fs.cpSync(cacheBackupDir, CLOUD_CACHE_DIR, { recursive: true, preserveTimestamps: true })
        const nowSnap = snapshotDir(CLOUD_CACHE_DIR)
        const same = sameSnapshot(nowSnap, origCacheSnap)
        log(
          `[finally:cache] 已恢复 cloud-cache 快照一致=${same}（当前文件数=${Object.keys(nowSnap).length} 原=${Object.keys(origCacheSnap).length}）`
        )
        if (!same) cleanupIssues.push('cloud-cache 恢复后快照不一致')
      } else if (!origCacheExisted && testConfigApplied && fs.existsSync(CLOUD_CACHE_DIR)) {
        fs.rmSync(CLOUD_CACHE_DIR, { recursive: true, force: true })
        log('[finally:cache] 测试前无 cloud-cache，已移除测试期间创建目录')
      }
    } catch (err) {
      cleanupIssues.push(`恢复 cloud-cache 异常: ${String(err)}`)
      log(`[finally:cache] 异常: ${String(err)}`)
    }

    // 6) 复核：真实 Mod、真实已启用集合、残留、磁盘配置、git 状态
    try {
      for (const [key, before] of Object.entries(realModHashesBefore)) {
        const exists = fs.existsSync(before.file)
        const sha = exists ? sha256File(before.file) : '(missing)'
        const ok = exists && sha === before.sha
        log(`[finally:verify] 真实 Mod ${key} mod.json 未改动=${ok} sha=${sha}`)
        if (!ok) cleanupIssues.push(`真实 Mod ${key} mod.json 发生变化`)
      }
      const enabledRealAfter: string[] = []
      for (const entry of fs.readdirSync(MODS_ROOT, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('__')) continue
        const charDir = path.join(MODS_ROOT, entry.name)
        for (const m of fs.readdirSync(charDir, { withFileTypes: true })) {
          if (!m.isDirectory()) continue
          if (m.name.startsWith('.') || m.name.startsWith('DISABLED_')) continue
          enabledRealAfter.push(`${entry.name}::${m.name}`)
        }
      }
      enabledRealAfter.sort()
      const realEnabledUnchanged = JSON.stringify(enabledRealAfter) === JSON.stringify(realEnabledBefore)
      log(
        `[finally:verify] 真实已启用 Mod 集合未变=${realEnabledUnchanged} 当前=${JSON.stringify(enabledRealAfter)}`
      )
      if (!realEnabledUnchanged) cleanupIssues.push('真实已启用 Mod 集合发生变化')

      const ownResidues = fs.existsSync(CHAR_DIR)
        ? fs.readdirSync(CHAR_DIR).filter((n) => n.includes(runTag))
        : []
      const walResidues = fs.existsSync(WAL_DIR)
        ? fs.readdirSync(WAL_DIR).filter(
            (n) => n.includes(runTag) || ownTaskIds.some((id) => n.includes(id))
          )
        : []
      const tmpResidues = fs.existsSync(CLOUD_TMP_DIR)
        ? fs.readdirSync(CLOUD_TMP_DIR).filter(
            (n) => n.includes(runTag) || ownTaskIds.some((id) => n.includes(id))
          )
        : []
      log(
        `[finally:verify] 本次前缀残留: 功能目录=${JSON.stringify(ownResidues)} cloud-wal=${JSON.stringify(walResidues)} cloud_tmp=${JSON.stringify(tmpResidues)}`
      )
      if (ownResidues.length > 0 || walResidues.length > 0 || tmpResidues.length > 0) {
        cleanupIssues.push(
          `仍有本次前缀残留: dirs=${JSON.stringify(ownResidues)} wal=${JSON.stringify(walResidues)} tmp=${JSON.stringify(tmpResidues)}`
        )
      }

      const diskCfg = readDiskConfigSafe()
      if (diskCfg.error) {
        cleanupIssues.push(`读取磁盘 config.json 非敏感字段异常: ${diskCfg.error}`)
      } else {
        const webdavMatches =
          typeof diskCfg.webdavUrl === 'string' &&
          originalCfg !== null &&
          diskCfg.webdavUrl === originalCfg.webdavUrl
        log(
          `[finally:verify] 磁盘 config.json 非敏感字段: activeGameId=${diskCfg.activeGameId} enabled=${diskCfg.enabled} backendProfile=${diskCfg.backendProfile} remoteBasePath=${diskCfg.remoteBasePath} uploadLimitKBps=${diskCfg.uploadLimitKBps} pauseWhenGameRunning=${diskCfg.pauseWhenGameRunning} webdavUrl 与测试前原值一致=${webdavMatches}`
        )
        const expectedBase = originalCfg ? originalCfg.remoteBasePath : ORIG_BASE
        const expectedLimit = originalCfg ? originalCfg.uploadLimitKBps : ORIG_LIMIT
        const expectedPause = originalCfg ? originalCfg.pauseWhenGameRunning : false
        if (
          diskCfg.activeGameId !== originalCfg?.activeGameId ||
          diskCfg.enabled !== originalCfg?.enabled ||
          diskCfg.backendProfile !== originalCfg?.backendProfile ||
          diskCfg.remoteBasePath !== expectedBase ||
          diskCfg.uploadLimitKBps !== expectedLimit ||
          diskCfg.pauseWhenGameRunning !== expectedPause ||
          !webdavMatches
        ) {
          cleanupIssues.push(
            `磁盘配置未恢复到原值: ${JSON.stringify({ ...diskCfg, webdavUrl: undefined })}`
          )
        }
      }
      const gitStatusAfter = execSync('git status --short', { cwd: WORKTREE, encoding: 'utf8' }).trim()
      log(`[finally:verify] worktree git status --short=${JSON.stringify(gitStatusAfter)}`)
      if (gitStatusAfter !== '') cleanupIssues.push(`worktree 出现未提交改动: ${gitStatusAfter}`)
    } catch (err) {
      cleanupIssues.push(`finally 复核异常: ${String(err)}`)
      log(`[finally:verify] 异常: ${String(err)}`)
    }

    log(`[finally] configRestoredViaIpc=${configRestoredViaIpc} 问题列表（${cleanupIssues.length}）: ${JSON.stringify(cleanupIssues)}`)
    log('================ finally 恢复与清理 结束 ================')
  }

  if (failure) throw failure
  expect(cleanupIssues, `finally 清理/恢复存在问题: ${cleanupIssues.join('；')}`).toEqual([])
})

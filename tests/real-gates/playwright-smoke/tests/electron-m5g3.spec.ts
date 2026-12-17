import { test, expect, _electron as electron } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execSync, execFileSync } from 'node:child_process'

/**
 * M5 云端冷归档 GUI 门禁 G3 完整复跑（真机 Electron，真实用户数据）。
 *
 * 覆盖：
 *  1) 启用态普通合成 Mod 点「云端归档」→ 应用先规范停用（rename 为 DISABLED_）再打包/归档；
 *  2) 进度阶段中文文案/百分比与任务 phase 一致、顺序合理，完成后不残留进行中 UI；
 *  3) 上传中经 UI 进度区「取消」→ 任务 cancelled、toast 反馈、本地目录/文件逐字节完整、无骨架/无临时残留；
 *  4) 另一合成 Mod 成功归档 → 任务 completed/100%、骨架元数据、业务 payload 移出、清单与 UI 投影正确。
 *
 * 红线：
 *  - 不读取/打印/重建任何密码或 safeStorage 内容；不直接写 config.json；webdavUrl/用户名/密码永不出现在日志。
 *  - 只通过 window.lz.getConfig()/updateAppConfig() 读写非敏感配置；finally 恢复原值并回读 + 读磁盘非敏感字段核对。
 *  - 只操作本次唯一前缀 M5GUI_<runTag>_G3* 的合成 Mod（位于 F:\XXMI\ZZMI\Mods\功能\），真实 Mod/预设只读不动。
 *  - 远端只写专用测试根 /LZManagerArchive-M5fix2check；清理只针对本次自己的合成归档（deleteRemoteArchive）。
 *  - 仅在本文件测试主体中启动真实 Electron；R12 断言取消后按钮刷新与 task_cancelled 事件。
 */
test.use({ trace: 'off', video: 'off' })

const WORKTREE =
  process.env.LZ_REPO_ROOT ?? path.resolve(__dirname, '..', '..', '..', '..')
const EVIDENCE_DIR =
  process.env.LZ_EVIDENCE_DIR ?? path.resolve(__dirname, '..', '..', 'evidence', 'm5')
const EXPECTED_HEAD = process.env.LZ_EXPECTED_HEAD ?? ''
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

// 随机不可压缩 payload：2048KB/s 限速下让 uploading 持续数秒，便于观察 UI 与点击取消
const OK_BIG_BYTES = 10 * 1024 * 1024
const CANCEL_BIG_BYTES = 14 * 1024 * 1024
const SUB_BYTES = 256 * 1024
const NESTED_BYTES = 64 * 1024

const PHASE_LABELS: Record<string, string> = {
  queued: '排队中',
  paused_by_game: '游戏运行中已暂停',
  preflight: '预检查中',
  packing: '打包中',
  uploading: '上传中',
  finalizing: '收尾中',
  downloading: '下载中',
  verifying: '校验中',
  extracting: '解压中',
  swapping: '交换中',
  committing_manifest: '提交清单',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消'
}

const LABEL_TO_PHASE: Record<string, string> = Object.fromEntries(
  Object.entries(PHASE_LABELS).map(([phase, label]) => [label, phase])
)

// 源码 cloud-archive-service.ts 中 updatePhase 的固定百分比 / reportTransferProgress 区间
const PHASE_PERCENT_RANGE: Record<string, [number, number]> = {
  queued: [0, 0],
  paused_by_game: [0, 0],
  preflight: [2, 2],
  packing: [20, 20],
  uploading: [42, 72],
  finalizing: [76, 82],
  downloading: [10, 60],
  verifying: [64, 64],
  extracting: [76, 76],
  swapping: [88, 88],
  committing_manifest: [94, 94],
  completed: [100, 100],
  failed: [0, 100],
  cancelled: [0, 100]
}

const ARCHIVE_ACTIVE_PHASE_ORDER = [
  'queued',
  'paused_by_game',
  'preflight',
  'packing',
  'uploading',
  'finalizing',
  'swapping',
  'committing_manifest',
  'completed'
]

const PROGRESS_RE =
  /(游戏运行中已暂停|提交清单|预检查中|排队中|打包中|上传中|收尾中|下载中|校验中|解压中|交换中|已完成|失败|已取消)\s+(\d+)\s*%/g

let logPath: string | null = null
const shotDir = EVIDENCE_DIR

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function log(message: string): void {
  const line = `[m5g3] ${new Date().toISOString()} ${message}`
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
  // role=status 是唯一的 toast 容器，多条同时存在时必须按每个 toast 子节点分别取文本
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

interface QueueTask {
  taskId: string
  gameId?: string
  modId: string
  modName: string
  characterName: string
  type: string
  phase: string
  percent: number
  bytesTransferred?: number
  totalBytes?: number
  speedBps?: number
  instantArchive?: boolean
  cancelDeferred?: boolean
  errorCode?: string
  errorMessage?: string
  createdAt: string
  updatedAt?: string
}

interface ProgressEvent {
  t: number
  taskId: string
  gameId?: string
  modId?: string
  modName?: string
  characterName?: string
  type?: string
  phase: string
  percent: number
  bytesTransferred?: number
  totalBytes?: number
  speedBps?: number
  instantArchive?: boolean
  cancelDeferred?: boolean
  errorCode?: string
  errorMessage?: string
  createdAt?: string
  updatedAt?: string
}

async function getQueueState(win: Page): Promise<any> {
  return win.evaluate(async () => {
    const res = await (window as any).lz.cloud.getQueueState({ gameId: 'zzz' })
    return res
  })
}

async function readProjection(win: Page, charName: string, modName: string): Promise<any | null> {
  return win.evaluate(
    async ({ c, m }) => {
      const mods = await (window as any).lz.scanMods()
      const list = (mods?.[c] as any[]) || []
      const hit = list.find((x) => x.name === m)
      if (!hit) return null
      return {
        name: hit.name,
        fullPath: hit.fullPath,
        enabled: hit.enabled,
        cloudStatus: hit.cloudStatus ?? null,
        cloudArchivedSize: hit.cloudArchivedSize,
        cloudArchiveId: hit.cloudArchiveId
      }
    },
    { c: charName, m: modName }
  )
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

/**
 * 只读磁盘 config.json 的非敏感字段用于核对；webdavUrl 仅保存在内存做相等比较，
 * 绝不打印；不返回 username/密码/deviceId。
 */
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

function readManifestCache(): any {
  return JSON.parse(fs.readFileSync(MANIFEST_CACHE_PATH, 'utf8'))
}

function manifestEntryOf(modName: string): any | undefined {
  if (!fs.existsSync(MANIFEST_CACHE_PATH)) return undefined
  const m = readManifestCache()
  return m?.entries?.[`${CHAR}::${modName}`]
}

function summarizeManifestEntry(entry: any): any {
  if (!entry) return null
  return {
    archiveId: entry.archiveId,
    archiveSha256: typeof entry.archiveSha256 === 'string' ? entry.archiveSha256.slice(0, 12) + '…' : undefined,
    archiveSize: entry.archiveSize,
    unpackedSize: entry.unpackedSize,
    unpackedFileCount: entry.unpackedFileCount,
    deleted: entry.deleted === true,
    deletedAt: entry.deletedAt ?? null,
    characterName: entry.characterName,
    folderName: entry.folderName
  }
}

interface OrphanScan {
  scannedCount: number
  orphanCount: number
  deletedCount: number
  skippedRecentCount: number
  freedBytes: number
  errors: string[]
}

async function scanOrphans(win: Page): Promise<OrphanScan> {
  const res = await win.evaluate(async () => {
    const cloud = (window as any).lz?.cloud
    if (!cloud?.cleanupOrphanBlobs) return { error: 'window.lz.cloud.cleanupOrphanBlobs 不存在' }
    try {
      const r = await cloud.cleanupOrphanBlobs({ gameId: 'zzz', dryRun: true, ignoreGraceWindow: true })
      return { r }
    } catch (err: any) {
      return { error: err?.message || String(err) }
    }
  })
  if (res.error) throw new Error(`孤儿扫描调用失败: ${JSON.stringify(res)}`)
  if (!res.r?.ok) throw new Error(`孤儿扫描返回失败: ${JSON.stringify(res.r)}`)
  const d = res.r.data || {}
  return {
    scannedCount: Number(d.scannedCount ?? 0),
    orphanCount: Number(d.orphanCount ?? 0),
    deletedCount: Number(d.deletedCount ?? 0),
    skippedRecentCount: Number(d.skippedRecentCount ?? 0),
    freedBytes: Number(d.freedBytes ?? 0),
    errors: Array.isArray(d.errors) ? d.errors.map(String) : []
  }
}

async function installProgressObservers(win: Page): Promise<void> {
  await win.evaluate(() => {
    const w = window as any
    if (!w.__m5g3) {
      w.__m5g3 = { events: [], stateEvents: [], uiLog: [], uiObservers: {}, uiTimers: {} }
    }
    if (!w.__m5g3.subscribed) {
      w.__m5g3.subscribed = true
      w.__m5g3.offProgress = w.lz.cloud.onProgress((task: any) => {
        try {
          w.__m5g3.events.push({ t: Date.now(), ...task })
        } catch {
          /* 忽略观测异常 */
        }
      })
      w.__m5g3.offState = w.lz.cloud.onStateChanged((ev: any) => {
        try {
          w.__m5g3.stateEvents.push({ t: Date.now(), ...ev })
        } catch {
          /* 忽略观测异常 */
        }
      })
    }
  })
}

async function getProgressEvents(win: Page, taskId: string): Promise<ProgressEvent[]> {
  const raw = await win.evaluate((id: string) => {
    const g = (window as any).__m5g3
    if (!g) return []
    return g.events.filter((e: any) => e && e.taskId === id)
  }, taskId)
  return (raw || []) as ProgressEvent[]
}

async function getStateEvents(win: Page): Promise<any[]> {
  const raw = await win.evaluate(() => {
    const g = (window as any).__m5g3
    return g ? g.stateEvents || [] : []
  })
  return (raw || []) as any[]
}

async function waitForTaskIdFromEvents(win: Page, modId: string, timeoutMs: number): Promise<string> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const hit = await win.evaluate((id: string) => {
      const g = (window as any).__m5g3
      if (!g) return null
      const ev = (g.events as any[]).find(
        (e) => e && e.modId === id && e.type === 'archive' && typeof e.taskId === 'string' && e.taskId.length > 0
      )
      return ev ? { taskId: ev.taskId as string } : null
    }, modId)
    if (hit?.taskId) return hit.taskId
    await sleep(25)
  }
  throw new Error(`等待 ${modId} 的 archive 进度事件（携带 taskId）超时（${timeoutMs}ms）`)
}

/**
 * 在页面内挂 MutationObserver + 30ms 轮询，记录目标 Mod 卡片 innerText 的每次变化，
 * 用于核对 UI 实际渲染的阶段文案与百分比（短瞬态也不依赖 Node 轮询节奏）。
 */
async function observeModCard(win: Page, modName: string): Promise<void> {
  await win.evaluate((name: string) => {
    const w = window as any
    const g = w.__m5g3
    if (!g) return
    const doc = (globalThis as any).document
    const MO = (globalThis as any).MutationObserver
    const norm = (s: any) => String(s || '').replace(/\s+/g, ' ').trim()
    const findCard = (): any => {
      if (!doc) return null
      const hs = Array.from(doc.querySelectorAll('h3')) as any[]
      const h = hs.find((el) => norm(el.textContent) === name)
      if (!h) return null
      return h.closest('div.group') || h.closest('[class*="rounded-card"]') || null
    }
    if (g.uiObservers[name]) {
      try {
        g.uiObservers[name].disconnect()
      } catch {
        /* ignore */
      }
    }
    if (g.uiTimers[name]) {
      try {
        ;(globalThis as any).clearInterval(g.uiTimers[name])
      } catch {
        /* ignore */
      }
    }
    let attached: any = null
    let last = ''
    const snap = (): void => {
      const card = findCard()
      if (!card) return
      if (card !== attached) {
        try {
          mo.disconnect()
        } catch {
          /* ignore */
        }
        mo.observe(card, { subtree: true, childList: true, characterData: true })
        attached = card
      }
      const text = norm(card.innerText || '')
      if (!text || text === last) return
      last = text
      g.uiLog.push({ t: Date.now(), mod: name, text })
    }
    const mo = new MO(snap)
    const card0 = findCard()
    if (card0) {
      mo.observe(card0, { subtree: true, childList: true, characterData: true })
      attached = card0
    }
    g.uiObservers[name] = mo
    snap()
    g.uiTimers[name] = (globalThis as any).setInterval(snap, 30)
  }, modName)
}

async function getUiLog(win: Page, modName: string): Promise<Array<{ t: number; mod: string; text: string }>> {
  const raw = await win.evaluate((name: string) => {
    const g = (window as any).__m5g3
    if (!g) return []
    return (g.uiLog as any[]).filter((e) => e && e.mod === name)
  }, modName)
  return (raw || []) as Array<{ t: number; mod: string; text: string }>
}

interface CardInfo {
  found: boolean
  text: string
  buttons: string[]
}

async function readCardInfo(win: Page, modName: string): Promise<CardInfo> {
  return win.evaluate((name: string) => {
    const doc = (globalThis as any).document
    const norm = (s: any) => String(s || '').replace(/\s+/g, ' ').trim()
    if (!doc) return { found: false, text: '', buttons: [] }
    const hs = Array.from(doc.querySelectorAll('h3')) as any[]
    const h = hs.find((el) => norm(el.textContent) === name)
    if (!h) return { found: false, text: '', buttons: [] }
    const card = h.closest('div.group') || h.closest('[class*="rounded-card"]')
    if (!card) return { found: false, text: '', buttons: [] }
    const buttons = (Array.from(card.querySelectorAll('button')) as any[])
      .map((b) => norm(b.textContent))
      .filter(Boolean)
    return { found: true, text: norm(card.innerText || ''), buttons }
  }, modName)
}

function parseProgress(text: string): Array<{ label: string; percent: number }> {
  const out: Array<{ label: string; percent: number }> = []
  const re = new RegExp(PROGRESS_RE.source, 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    out.push({ label: m[1], percent: Number(m[2]) })
  }
  return out
}

async function selectCharacterAndCard(win: Page, charName: string, modName: string): Promise<any> {
  await win.getByRole('tab', { name: '角色库', exact: true }).click()
  const charEntry = win.locator('aside').getByText(charName, { exact: true }).first()
  await expect(charEntry).toBeVisible({ timeout: 20_000 })
  await charEntry.click()
  const heading = win.getByRole('heading', { name: modName, exact: true }).first()
  await expect(heading).toBeVisible({ timeout: 20_000 })
  const card = heading.locator(
    'xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " group ")][1]'
  )
  await expect(card.first()).toBeVisible({ timeout: 10_000 })
  return card.first()
}

async function clickArchiveContextMenu(win: Page, modName: string, label: string): Promise<void> {
  const heading = win.getByRole('heading', { name: modName, exact: true }).first()
  await expect(heading).toBeVisible({ timeout: 10_000 })
  await heading.click({ button: 'right' })
  const menu = win.getByRole('menu')
  await expect(menu).toBeVisible({ timeout: 10_000 })
  const items = (await menu.getByRole('menuitem').allInnerTexts()).map(normalize)
  log(`[menu] ${modName} 右键菜单项: ${JSON.stringify(items)}`)
  const item = menu.getByRole('menuitem', { name: label, exact: true })
  await expect(item).toBeVisible({ timeout: 10_000 })
  await expect(item).toBeEnabled()
  await item.click()
  await expect(menu).toHaveCount(0, { timeout: 5_000 })
}

async function openModDetailFromList(win: Page, modName: string): Promise<void> {
  await win.getByRole('tab', { name: '角色库', exact: true }).click()
  const charEntry = win.locator('aside').getByText(CHAR, { exact: true }).first()
  await expect(charEntry).toBeVisible({ timeout: 20_000 })
  await charEntry.click()
  const heading = win.getByRole('heading', { name: modName, exact: true }).first()
  await expect(heading).toBeVisible({ timeout: 20_000 })
  await heading.click()
  await expect(win.getByRole('button', { name: '删除模组', exact: true })).toBeVisible({
    timeout: 20_000
  })
  await win.waitForTimeout(400)
}

function writeG3SyntheticMod(modName: string, bigBytes: number): string {
  const dir = path.join(CHAR_DIR, modName)
  if (fs.existsSync(dir)) throw new Error(`合成 Mod 目录已存在，拒绝覆盖: ${dir}`)
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'nested', 'deep'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'mod.ini'),
    `; M5G3 synthetic fixture ${modName}\n[Constants]\nname = ${modName}\n`,
    'utf8'
  )
  fs.writeFileSync(path.join(dir, 'texture.dds'), crypto.randomBytes(bigBytes))
  fs.writeFileSync(path.join(dir, 'sub', 'data.bin'), crypto.randomBytes(SUB_BYTES))
  fs.writeFileSync(path.join(dir, 'nested', 'deep', 'extra.bin'), crypto.randomBytes(NESTED_BYTES))
  const iso = new Date().toISOString()
  const meta = {
    name: modName,
    author: 'M5G3 Test Fixture',
    version: '1.0.0',
    description: `M5G3 synthetic enabled mod ${modName}`,
    createdAt: iso,
    updatedAt: iso
  }
  fs.writeFileSync(path.join(dir, 'mod.json'), JSON.stringify(meta, null, 2), 'utf8')
  return dir
}

interface ExpectedPayload {
  relPaths: string[]
  bytes: number
  count: number
}

function computeExpectedPayload(snap: Snapshot): ExpectedPayload {
  const preserve = new Set(['mod.json'])
  const relPaths = Object.keys(snap)
    .filter((rel) => !preserve.has(rel))
    .sort()
  const bytes = relPaths.reduce((sum, rel) => sum + snap[rel].size, 0)
  return { relPaths, bytes, count: relPaths.length }
}

interface FsDuringTask {
  enabledExists: boolean
  disabledExists: boolean
  sameAsPreArchive: boolean
  fileCount: number
  payloadBytes: number
  modJsonCloudArchive: any
}

function inspectFsDuringTask(enabledDir: string, disabledDir: string, preSnap: Snapshot): FsDuringTask {
  const enabledExists = fs.existsSync(enabledDir)
  const disabledExists = fs.existsSync(disabledDir)
  let sameAsPreArchive = false
  let fileCount = 0
  let payloadBytes = 0
  let modJsonCloudArchive: any = null
  if (disabledExists) {
    const snap = snapshotDir(disabledDir)
    sameAsPreArchive = sameSnapshot(snap, preSnap)
    fileCount = Object.keys(snap).length
    payloadBytes = Object.values(snap).reduce((sum, f) => sum + f.size, 0)
    modJsonCloudArchive = readModJson(disabledDir)?.cloudArchive ?? null
  }
  return {
    enabledExists,
    disabledExists,
    sameAsPreArchive,
    fileCount,
    payloadBytes,
    modJsonCloudArchive
  }
}

function summarizeRuns(events: ProgressEvent[]): Array<{ phase: string; percents: number[] }> {
  const runs: Array<{ phase: string; percents: number[] }> = []
  for (const ev of events) {
    const last = runs[runs.length - 1]
    if (!last || last.phase !== ev.phase) runs.push({ phase: ev.phase, percents: [ev.percent] })
    else last.percents.push(ev.percent)
  }
  return runs
}

interface UiProgressSnapshot {
  t: number
  label: string
  percent: number
  phase: string
  text: string
}

function collectUiProgress(
  uiLog: Array<{ t: number; mod: string; text: string }>
): UiProgressSnapshot[] {
  const out: UiProgressSnapshot[] = []
  for (const entry of uiLog) {
    for (const m of parseProgress(entry.text)) {
      out.push({
        t: entry.t,
        label: m.label,
        percent: m.percent,
        phase: LABEL_TO_PHASE[m.label] || '',
        text: entry.text
      })
    }
  }
  return out
}

function validateUiProgress(
  tag: string,
  snapshots: UiProgressSnapshot[],
  taskEvents: ProgressEvent[],
  phaseOrder: string[]
): void {
  log(`[${tag}:uiProgress] 观测到进度文案快照(${snapshots.length}): ${JSON.stringify(snapshots.map((x) => `${x.label} ${x.percent}%`))}`)
  expect(snapshots.length, `${tag} 应观测到卡片进度文案`).toBeGreaterThan(0)
  const eventPhases = new Set(taskEvents.map((e) => e.phase))
  let lastIdx = -1
  let lastPercent = -1
  for (const snap of snapshots) {
    expect(snap.phase, `${tag} UI 文案「${snap.label}」应映射到已知阶段`).not.toBe('')
    expect(eventPhases.has(snap.phase), `${tag} UI 展示阶段 ${snap.phase}（${snap.label}）应真实出现在任务进度事件中`).toBe(true)
    const range = PHASE_PERCENT_RANGE[snap.phase]
    expect(range, `${tag} 阶段 ${snap.phase} 应有百分比范围定义`).toBeTruthy()
    expect(
      snap.percent,
      `${tag} UI「${snap.label} ${snap.percent}%」应在阶段 ${snap.phase} 的百分比区间 ${range[0]}-${range[1]}%`
    ).toBeGreaterThanOrEqual(range[0])
    expect(snap.percent).toBeLessThanOrEqual(range[1])
    const idx = phaseOrder.indexOf(snap.phase)
    expect(idx, `${tag} UI 阶段 ${snap.phase} 不在预期顺序表 ${JSON.stringify(phaseOrder)} 中`).toBeGreaterThanOrEqual(0)
    expect(idx, `${tag} UI 阶段顺序应单调不回退（当前 ${snap.phase}，上一阶段索引 ${lastIdx}）`).toBeGreaterThanOrEqual(lastIdx)
    expect(snap.percent, `${tag} UI 百分比应单调不回退（当前 ${snap.percent}%，上一 ${lastPercent}%）`).toBeGreaterThanOrEqual(lastPercent)
    lastIdx = idx
    lastPercent = snap.percent
  }
  log(`[${tag}:uiProgress] UI 实际观测到的阶段集合: ${JSON.stringify([...new Set(snapshots.map((x) => x.phase))])}`)
}

test('M5G3 G3 完整复跑：启用态普通 Mod 规范停用→阶段文案→取消完整→成功骨架（真机）', async () => {
  test.setTimeout(600_000)
  const runTag = `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`
  const okName = `M5GUI_${runTag}_G3OK`
  const cancelName = `M5GUI_${runTag}_G3CANCEL`
  const okModId = `${CHAR}::${okName}`
  const cancelModId = `${CHAR}::${cancelName}`
  const okEnabledDir = path.join(CHAR_DIR, okName)
  const okDisabledDir = path.join(CHAR_DIR, `DISABLED_${okName}`)
  const cancelEnabledDir = path.join(CHAR_DIR, cancelName)
  const cancelDisabledDir = path.join(CHAR_DIR, `DISABLED_${cancelName}`)
  const backupRoot = path.join(EVIDENCE_DIR, `m5g3-backup-${runTag}`)

  logPath = path.join(EVIDENCE_DIR, 'evidence-m5g3.log')
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true })
  fs.writeFileSync(logPath, '', 'utf8')

  const ownTaskIds: string[] = []
  const observations: string[] = []
  const cleanupIssues: string[] = []
  const preexistingWalFiles: string[] = []
  const preexistingLztEntries: string[] = []
  const preexistingTmpEntries: string[] = []
  let baselineScan: OrphanScan | null = null

  let app: ElectronApplication | null = null
  let win: Page | null = null
  let failure: unknown = null
  let originalCfg: SafeConfig | null = null
  let remoteBasePatched = false
  let configRestoredViaIpc = false
  let origCacheExisted = false
  let origCacheSnap: Snapshot = {}
  let cacheBackupDir = ''
  let cacheSnapshotTaken = false
  let realModHashesBefore: Record<string, { file: string; sha: string; size: number }> = {}
  let realEnabledBefore: string[] = []

  try {
    log(`================ M5G3 开始 runTag=${runTag} ================`)
    log(`worktree=${WORKTREE}`)
    log(`证据目录=${EVIDENCE_DIR} 内部日志=${logPath}`)
    log(`合成 Mod 计划: G3OK=${okName}（启用目录，payload≈10MiB+320KiB 随机） G3CANCEL=${cancelName}（启用目录，payload≈14MiB+320KiB 随机）`)

    // ================= 步骤 0：环境只读检查 + 基线 =================
    const electronList = tasklist('electron.exe')
    log(`[前置] tasklist electron.exe:\n${electronList.trim()}`)
    expect(isProcessAbsent(electronList, 'electron.exe'), '启动前不应有 electron 残留进程').toBe(true)

    const gitHead = execSync('git rev-parse HEAD', { cwd: WORKTREE, encoding: 'utf8' }).trim()
    const gitStatusBefore = execSync('git status --short', { cwd: WORKTREE, encoding: 'utf8' }).trim()
    const mainEntry = path.join(WORKTREE, 'dist', 'main', 'index.cjs')
    const electronExe = path.join(WORKTREE, 'node_modules', 'electron', 'dist', 'electron.exe')
    if (EXPECTED_HEAD) {
      expect(gitHead.startsWith(EXPECTED_HEAD), `worktree HEAD 应以 ${EXPECTED_HEAD} 开头`).toBe(true)
    }
    expect(gitStatusBefore, '测试前 worktree 必须干净（由控制侧保证）').toBe('')
    expect(fs.existsSync(electronExe), `electron.exe 不存在: ${electronExe}`).toBe(true)
    expect(fs.existsSync(mainEntry), `dist/main/index.cjs 不存在: ${mainEntry}`).toBe(true)
    log(
      `[前置] HEAD=${gitHead} git status=空 dist/main/index.cjs size=${fs.statSync(mainEntry).size} mtime=${fs.statSync(mainEntry).mtime.toISOString()} sha256=${sha256File(mainEntry)}`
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

    // 真实已启用 Mod 集合（在创建本次合成 Mod 之前采样）
    const enabledReal: Array<{ characterName: string; modName: string; enabled: boolean }> = []
    for (const entry of fs.readdirSync(MODS_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('__')) continue
      const charDir = path.join(MODS_ROOT, entry.name)
      for (const m of fs.readdirSync(charDir, { withFileTypes: true })) {
        if (!m.isDirectory()) continue
        if (m.name.startsWith('.') || m.name.startsWith('DISABLED_')) continue
        enabledReal.push({ characterName: entry.name, modName: m.name, enabled: true })
      }
    }
    realEnabledBefore = enabledReal.map((r) => `${r.characterName}::${r.modName}`).sort()
    log(`[前置] 真实已启用 Mod 集合基线（${realEnabledBefore.length}）: ${JSON.stringify(realEnabledBefore)}`)
    expect(realEnabledBefore.length, '当前应能读到真实已启用 Mod').toBeGreaterThan(0)

    // cloud-wal / .__lzt_ / .lz_cloud_tmp 现有条目（只读记录，绝不删除非本次条目）
    fs.mkdirSync(WAL_DIR, { recursive: true })
    for (const f of fs.readdirSync(WAL_DIR)) preexistingWalFiles.push(f)
    log(`[前置] cloud-wal 现有文件: ${JSON.stringify(preexistingWalFiles)}`)
    for (const f of preexistingWalFiles) {
      expect(f.includes(runTag), 'cloud-wal 不应有本次 runTag 的旧残留').toBe(false)
    }
    if (fs.existsSync(CHAR_DIR)) {
      for (const n of fs.readdirSync(CHAR_DIR)) {
        if (n.startsWith('.__lzt_')) preexistingLztEntries.push(n)
      }
    }
    log(`[前置] 功能目录现有 .__lzt_ 条目: ${JSON.stringify(preexistingLztEntries)}`)
    if (fs.existsSync(CLOUD_TMP_DIR)) {
      for (const n of fs.readdirSync(CLOUD_TMP_DIR)) preexistingTmpEntries.push(n)
    }
    log(`[前置] .lz_cloud_tmp 现有条目: ${JSON.stringify(preexistingTmpEntries)}`)

    // 备份 cloud-cache（清单缓存），finally 还原
    origCacheExisted = fs.existsSync(CLOUD_CACHE_DIR)
    if (origCacheExisted) {
      cacheBackupDir = path.join(backupRoot, 'cloud-cache')
      fs.mkdirSync(backupRoot, { recursive: true })
      fs.cpSync(CLOUD_CACHE_DIR, cacheBackupDir, { recursive: true, preserveTimestamps: true })
      origCacheSnap = snapshotDir(CLOUD_CACHE_DIR)
      cacheSnapshotTaken = true
      log(
        `[备份] cloud-cache 快照文件数=${Object.keys(origCacheSnap).length} manifestSha=${fs.existsSync(MANIFEST_CACHE_PATH) ? sha256File(MANIFEST_CACHE_PATH) : '(无)'}`
      )
    } else {
      log('[备份] cloud-cache 目录测试前不存在')
    }
    if (fs.existsSync(MANIFEST_CACHE_PATH)) {
      try {
        const oldManifest = readManifestCache()
        log(
          `[前置] 测试前 manifest 缓存 revision=${oldManifest.revision} entries=${Object.keys(oldManifest.entries || {}).length} keys=${JSON.stringify(Object.keys(oldManifest.entries || {}))}`
        )
      } catch (err) {
        log(`[前置] manifest 缓存读取异常（仅记录）: ${String(err)}`)
      }
    }

    // ================= 步骤 1：创建本次唯一前缀的合成启用态 Mod =================
    expect(fs.existsSync(okEnabledDir), `G3OK 启用目录不应预先存在: ${okEnabledDir}`).toBe(false)
    expect(fs.existsSync(okDisabledDir), `G3OK 停用目录不应预先存在: ${okDisabledDir}`).toBe(false)
    expect(fs.existsSync(cancelEnabledDir), `G3CANCEL 启用目录不应预先存在: ${cancelEnabledDir}`).toBe(false)
    expect(fs.existsSync(cancelDisabledDir), `G3CANCEL 停用目录不应预先存在: ${cancelDisabledDir}`).toBe(false)

    writeG3SyntheticMod(okName, OK_BIG_BYTES)
    writeG3SyntheticMod(cancelName, CANCEL_BIG_BYTES)
    const okPreSnap = snapshotDir(okEnabledDir)
    const cancelPreSnap = snapshotDir(cancelEnabledDir)
    const okExpected = computeExpectedPayload(okPreSnap)
    const cancelExpected = computeExpectedPayload(cancelPreSnap)
    log(`[fixture:G3OK] 目录=${okEnabledDir}（无 DISABLED_ 前缀=启用态） 文件=${JSON.stringify(okPreSnap)}`)
    log(`[fixture:G3OK] 预期业务 payload: count=${okExpected.count} bytes=${okExpected.bytes} relPaths=${JSON.stringify(okExpected.relPaths)}`)
    log(`[fixture:G3CANCEL] 目录=${cancelEnabledDir}（无 DISABLED_ 前缀=启用态） 文件=${JSON.stringify(cancelPreSnap)}`)
    log(`[fixture:G3CANCEL] 预期业务 payload: count=${cancelExpected.count} bytes=${cancelExpected.bytes} relPaths=${JSON.stringify(cancelExpected.relPaths)}`)
    expect(okExpected.relPaths).toEqual(['mod.ini', 'nested/deep/extra.bin', 'sub/data.bin', 'texture.dds'])
    expect(cancelExpected.relPaths).toEqual(['mod.ini', 'nested/deep/extra.bin', 'sub/data.bin', 'texture.dds'])
    expect(readModJson(okEnabledDir)?.cloudArchive).toBeUndefined()
    expect(readModJson(cancelEnabledDir)?.cloudArchive).toBeUndefined()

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
      resourcesPath: (process as any).resourcesPath,
      execPath: process.execPath
    }))
    log(`[launch] 应用信息: ${JSON.stringify(appInfo)}`)
    win = await waitForMainWindow(app, 30_000)
    await win.waitForLoadState('domcontentloaded')
    log(`[launch] 主窗口: url=${win.url()} title=${await win.title()}`)
    await expect(win.getByRole('tab', { name: '角色库', exact: true })).toBeVisible({ timeout: 20_000 })

    // 捕获原始配置（webdavUrl 只保存在 Node 内存用于相等比较，绝不打印）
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
      `[config] 原始非敏感配置: activeGameId=${cfg.activeGameId} enabled=${cfg.enabled} backendProfile=${cfg.backendProfile} remoteBasePath=${cfg.remoteBasePath} uploadLimitKBps=${cfg.uploadLimitKBps} pauseWhenGameRunning=${cfg.pauseWhenGameRunning} compressionLevel=${cfg.compressionLevel} webdavUrlPresent=${String(cfg.webdavUrl || '').length > 0}`
    )
    expect(cfg.activeGameId).toBe(GAME_ID)
    expect(cfg.enabled, '云归档应已启用').toBe(true)
    expect(cfg.backendProfile).toBe('standard_webdav')
    expect(cfg.remoteBasePath, '远端根原值应为 /LZManagerArchive').toBe(ORIG_BASE)
    expect(cfg.uploadLimitKBps, '上传限速原值应为 2048').toBe(ORIG_LIMIT)
    expect(typeof cfg.pauseWhenGameRunning, 'pauseWhenGameRunning 原值应为布尔').toBe('boolean')
    expect(String(cfg.webdavUrl || '').length, '真实配置应有 webdavUrl').toBeGreaterThan(0)

    const secretStatus = await win.evaluate(async () => {
      const r = await (window as any).lz.cloud.getSecretStatus()
      return r
    })
    log(`[config] 凭据状态（仅布尔）: ${JSON.stringify(secretStatus?.ok ? secretStatus.data : secretStatus)}`)
    expect(secretStatus?.ok, 'cloud:getSecretStatus 应返回 ok').toBe(true)
    expect(secretStatus.data.hasWebdavPassword, 'WebDAV 密码应已保存（只检查布尔）').toBe(true)
    expect(secretStatus.data.hasArchivePassword, '归档密码应已保存（只检查布尔）').toBe(true)

    // 临时把 remoteBasePath 切到专用测试根；uploadLimitKBps/pauseWhenGameRunning 保持当前原值，避免为测试改变暂停策略
    log(`[config] 临时切换配置: remoteBasePath=${NEW_REMOTE_BASE}（uploadLimitKBps=${originalCfg.uploadLimitKBps}、pauseWhenGameRunning=${originalCfg.pauseWhenGameRunning} 保持原值）`)
    const patchRes = await win.evaluate(
      async ({ base, limit, pause, origUrl }) => {
        const lz = (window as any).lz
        const res = await lz.updateAppConfig({
          cloudArchive: {
            remoteBasePath: base,
            uploadLimitKBps: limit,
            pauseWhenGameRunning: pause
          }
        })
        const cur = await lz.getConfig()
        const ca = cur?.cloudArchive || {}
        return {
          success: res?.success === true,
          readback: {
            remoteBasePath: ca.remoteBasePath,
            uploadLimitKBps: ca.uploadLimitKBps,
            pauseWhenGameRunning: ca.pauseWhenGameRunning,
            enabled: ca.enabled,
            backendProfile: ca.backendProfile,
            webdavUrlMatchesOriginal: ca.webdavUrl === origUrl
          }
        }
      },
      {
        base: NEW_REMOTE_BASE,
        limit: originalCfg.uploadLimitKBps,
        pause: originalCfg.pauseWhenGameRunning,
        origUrl: originalCfg.webdavUrl
      }
    )
    log(`[config] updateAppConfig 返回/回读: ${JSON.stringify(patchRes)}`)
    expect(patchRes.success, 'config:updateApp 应返回 success').toBe(true)
    expect(patchRes.readback.remoteBasePath).toBe(NEW_REMOTE_BASE)
    expect(patchRes.readback.uploadLimitKBps).toBe(ORIG_LIMIT)
    expect(patchRes.readback.pauseWhenGameRunning).toBe(originalCfg.pauseWhenGameRunning)
    expect(patchRes.readback.enabled).toBe(true)
    expect(patchRes.readback.backendProfile).toBe('standard_webdav')
    expect(patchRes.readback.webdavUrlMatchesOriginal, 'webdavUrl 不应被改动').toBe(true)
    remoteBasePatched = true

    // 进度/状态观测器 + 远端基线 dryRun
    await installProgressObservers(win)
    baselineScan = await scanOrphans(win)
    log(`[orphan] 归档前基线 dryRun: ${JSON.stringify(baselineScan)}`)

    // ================= G3OK：启用态普通 Mod 成功归档 =================
    log('================ G3 成功归档分支 G3OK 开始 ================')
    const okCard = await selectCharacterAndCard(win, CHAR, okName)
    await expect(okCard.getByRole('button', { name: '停用模组', exact: true })).toBeVisible({ timeout: 15_000 })
    const okInfoBefore = await readCardInfo(win, okName)
    log(`[G3OK:before] 卡片原文=${okInfoBefore.text} buttons=${JSON.stringify(okInfoBefore.buttons)}`)
    expect(okInfoBefore.text, '归档前卡片应显示启用态（停用模组）').toContain('停用模组')
    expect(parseProgress(okInfoBefore.text), '归档前不应有进度文案').toEqual([])
    expect(fs.existsSync(okEnabledDir), '归档前启用目录应存在').toBe(true)
    expect(fs.existsSync(okDisabledDir), '归档前不应有 DISABLED_ 目录').toBe(false)
    expect(readModJson(okEnabledDir)?.cloudArchive, '归档前 mod.json 不应有 cloudArchive').toBeUndefined()
    await screenshotTo(win, 'm5g3-ok-before.png')
    await observeModCard(win, okName)

    log('[G3OK] 右键卡片 → 点击「云端归档」')
    await clickArchiveContextMenu(win, okName, '云端归档')
    const okStartToast = await waitForToast(win, '已开始云端归档', 20_000)
    log(`[G3OK] 开始 toast 原文: ${okStartToast}`)
    expect(okStartToast).toBe(normalize('已开始云端归档'))
    const okTaskId = await waitForTaskIdFromEvents(win, okModId, 20_000)
    ownTaskIds.push(okTaskId)
    log(`[G3OK] taskId=${okTaskId} modId=${okModId}`)

    const okMon = {
      renameSeenAt: null as number | null,
      enabledReappeared: false,
      fsAtFirstPacking: null as any,
      fsAtFirstUploading: null as any,
      terminalEvent: null as ProgressEvent | null,
      screenshotUploading: false,
      seenCount: 0
    }
    const okLoopStart = Date.now()
    while (Date.now() - okLoopStart < 180_000) {
      const events = await getProgressEvents(win, okTaskId)
      for (const ev of events.slice(okMon.seenCount)) {
        log(
          `[G3OK:progress] t=${ev.t} phase=${ev.phase} percent=${ev.percent} bytes=${ev.bytesTransferred ?? 0}/${ev.totalBytes ?? 0} speedBps=${ev.speedBps ?? 0}${ev.instantArchive ? ' instantArchive' : ''}${ev.errorCode ? ` errorCode=${ev.errorCode}` : ''}${ev.errorMessage ? ` errorMessage=${ev.errorMessage}` : ''}`
        )
        if (ev.phase === 'packing' && !okMon.fsAtFirstPacking) {
          okMon.fsAtFirstPacking = {
            observedAt: Date.now(),
            eventT: ev.t,
            ...inspectFsDuringTask(okEnabledDir, okDisabledDir, okPreSnap)
          }
          log(`[G3OK:normalize] 首次观测到 packing(20%) 时磁盘态: ${JSON.stringify(okMon.fsAtFirstPacking)}`)
        }
        if (ev.phase === 'uploading' && !okMon.fsAtFirstUploading) {
          okMon.fsAtFirstUploading = {
            observedAt: Date.now(),
            eventT: ev.t,
            ...inspectFsDuringTask(okEnabledDir, okDisabledDir, okPreSnap)
          }
          log(`[G3OK:normalize] 首次观测到 uploading 时磁盘态: ${JSON.stringify(okMon.fsAtFirstUploading)}`)
        }
        if (['completed', 'failed', 'cancelled'].includes(ev.phase)) okMon.terminalEvent = ev
      }
      okMon.seenCount = events.length

      const enabledNow = fs.existsSync(okEnabledDir)
      const disabledNow = fs.existsSync(okDisabledDir)
      if (okMon.renameSeenAt === null && disabledNow && !enabledNow) okMon.renameSeenAt = Date.now()
      if (okMon.renameSeenAt !== null && enabledNow) okMon.enabledReappeared = true

      if (!okMon.screenshotUploading && okMon.fsAtFirstUploading) {
        okMon.screenshotUploading = true
        try {
          const seen = await pollUntil(
            async () => {
              const ci = await readCardInfo(win as Page, okName)
              const parsed = parseProgress(ci.text)
              return { ci, parsed, hit: parsed.some((x) => x.label === '上传中') }
            },
            (v) => v.hit,
            8_000,
            'G3OK 等待卡片显示「上传中」',
            30
          )
          log(`[G3OK:ui@uploading] 卡片原文=${seen.ci.text} 解析=${JSON.stringify(seen.parsed)}`)
          await screenshotTo(win as Page, 'm5g3-ok-uploading.png')
        } catch (e) {
          log(`[G3OK:ui@uploading] 等待上传中文案异常: ${String(e)}`)
        }
      }
      if (okMon.terminalEvent) break
      await sleep(30)
    }

    expect(okMon.terminalEvent, 'G3OK 应在 180s 内收到终态进度事件').toBeTruthy()
    const okTerminalEv = okMon.terminalEvent as ProgressEvent
    expect(
      okTerminalEv.phase,
      `G3OK 终态应为 completed（实际 ${okTerminalEv.phase}${okTerminalEv.errorCode ? ` errorCode=${okTerminalEv.errorCode}` : ''}${okTerminalEv.errorMessage ? ` errorMessage=${okTerminalEv.errorMessage}` : ''}）`
    ).toBe('completed')
    const okEvents = await getProgressEvents(win, okTaskId)
    log(`[G3OK] 完整进度事件序列(phase@percent): ${JSON.stringify(okEvents.map((e) => `${e.phase}@${e.percent}`))}`)
    log(
      `[G3OK:progress] 任务态已到达终态 completed / 100%（onProgress 已广播）；注意：renderer 的 taskForMod 会过滤终态（useCloudModActions.ts TERMINAL_PHASES），卡片进度区不渲染“已完成 100%”，完成态由卡片「已归档」徽标与骨架元数据体现`
    )

    const okTask = await pollUntil(
      async () => {
        const qs = await getQueueState(win)
        if (!qs?.ok) return null
        return ((qs.data.tasks as QueueTask[]) || []).find((t) => t.taskId === okTaskId) || null
      },
      (t) => t !== null && t.phase === 'completed',
      15_000,
      '等待 G3OK 队列终态 completed',
      150
    )
    log(`[G3OK:queue] 终态任务: ${JSON.stringify(okTask)}`)
    expect(okTask.phase).toBe('completed')
    expect(okTask.type).toBe('archive')
    expect(okTask.modId).toBe(okModId)
    expect(okTask.percent).toBe(100)
    expect(okTask.errorCode).toBeUndefined()
    expect(okTask.errorMessage).toBeUndefined()
    expect(Number(okTask.totalBytes)).toBeGreaterThan(0)
    expect(okTask.bytesTransferred).toBe(okTask.totalBytes)

    // 进度事件阶段序列与百分比（源码固定值）
    const okRuns = summarizeRuns(okEvents)
    log(`[G3OK] 阶段 runs: ${JSON.stringify(okRuns)}`)
    expect(
      okRuns.map((r) => r.phase),
      'G3OK 进度事件阶段序列应与源码归档流程一致'
    ).toEqual([
      'queued',
      'preflight',
      'packing',
      'uploading',
      'finalizing',
      'swapping',
      'committing_manifest',
      'completed'
    ])
    for (let i = 1; i < okEvents.length; i += 1) {
      expect(
        okEvents[i].percent,
        `G3OK 进度事件百分比应单调不回退（事件 ${i}: ${okEvents[i].phase}@${okEvents[i].percent}%，上一 ${okEvents[i - 1].phase}@${okEvents[i - 1].percent}%）`
      ).toBeGreaterThanOrEqual(okEvents[i - 1].percent)
    }
    const okRunOf = (phase: string) => okRuns.find((r) => r.phase === phase)!
    expect(okRunOf('queued').percents.every((p) => p === 0), 'queued 应为 0%').toBe(true)
    expect(okRunOf('preflight').percents, 'preflight 应为 2%').toEqual([2])
    expect(okRunOf('packing').percents, 'packing 应为 20%').toEqual([20])
    expect(okRunOf('uploading').percents[0], 'uploading 起始应为 42%').toBe(42)
    expect(okRunOf('uploading').percents.every((p) => p >= 42 && p <= 72), 'uploading 百分比应在 42-72%').toBe(true)
    expect(okRunOf('finalizing').percents[0], 'finalizing 首值应为 76%').toBe(76)
    expect(okRunOf('finalizing').percents[okRunOf('finalizing').percents.length - 1], 'finalizing 末值应为 82%').toBe(82)
    expect(okRunOf('finalizing').percents.every((p) => p >= 76 && p <= 82), 'finalizing 百分比应在 76-82%').toBe(true)
    expect(okRunOf('swapping').percents, 'swapping 应为 88%').toEqual([88])
    expect(okRunOf('committing_manifest').percents, 'committing_manifest 应为 94%').toEqual([94])
    expect(okRunOf('completed').percents, 'completed 应为 100%').toEqual([100])
    expect(okEvents[okEvents.length - 1].phase).toBe('completed')
    expect(okEvents[okEvents.length - 1].percent).toBe(100)

    // 规范化停用发生在打包之前（packing 事件出现时磁盘已是 DISABLED_ 且内容完整未变）
    expect(okMon.renameSeenAt, '监控应观测到启用目录改名为 DISABLED_').not.toBeNull()
    expect(okMon.enabledReappeared, '归档过程中启用目录不应重新出现').toBe(false)
    expect(okMon.fsAtFirstPacking, '应捕获到 packing 阶段磁盘态').toBeTruthy()
    log(
      `[G3OK:normalize] 时序对照: 首次观测到 DISABLED_ 目录 t=${okMon.renameSeenAt}；packing 事件 t=${okMon.fsAtFirstPacking.eventT}；uploading 事件 t=${okMon.fsAtFirstUploading?.eventT}`
    )
    expect(okMon.fsAtFirstPacking.enabledExists, 'packing 阶段启用目录应已不存在').toBe(false)
    expect(okMon.fsAtFirstPacking.disabledExists, 'packing 阶段 DISABLED_ 目录应已存在').toBe(true)
    expect(okMon.fsAtFirstPacking.sameAsPreArchive, 'packing 阶段 DISABLED_ 目录内容应与归档前逐字节一致').toBe(true)
    expect(okMon.fsAtFirstPacking.modJsonCloudArchive, 'packing 阶段尚未写入 cloudArchive').toBeNull()
    expect(okMon.fsAtFirstUploading, '应捕获到 uploading 阶段磁盘态').toBeTruthy()
    expect(okMon.fsAtFirstUploading.enabledExists, 'uploading 阶段启用目录应不存在').toBe(false)
    expect(okMon.fsAtFirstUploading.disabledExists, 'uploading 阶段 DISABLED_ 目录应存在').toBe(true)
    expect(okMon.fsAtFirstUploading.sameAsPreArchive, 'uploading 阶段 DISABLED_ 目录内容应仍与归档前逐字节一致').toBe(true)

    // UI 卡片进度文案观测（MutationObserver + 轮询）
    const okUiLog = await getUiLog(win, okName)
    log(`[G3OK:uiLog] 共 ${okUiLog.length} 条卡片文本变化: ${JSON.stringify(okUiLog.map((e) => ({ t: e.t, text: e.text })))}`)
    const okUiProgress = collectUiProgress(okUiLog)
    validateUiProgress('G3OK', okUiProgress, okEvents, ARCHIVE_ACTIVE_PHASE_ORDER)
    expect(okUiProgress.some((x) => x.phase === 'uploading'), 'G3OK UI 应实际观测到「上传中」文案').toBe(true)

    // 等待 UI 刷新为已归档投影
    const okCardAfter = win.getByRole('heading', { name: okName, exact: true }).first().locator(
      'xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " group ")][1]'
    )
    await expect(okCardAfter.getByText('已归档', { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(okCardAfter.getByRole('button', { name: '启用模组', exact: true })).toBeVisible({ timeout: 10_000 })
    await expect(okCardAfter.getByRole('button', { name: '停用模组', exact: true })).toHaveCount(0)
    await expect(okCardAfter.getByRole('button', { name: '取消', exact: true })).toHaveCount(0)
    const okCardInfoAfter = await readCardInfo(win, okName)
    log(`[G3OK:uiAfter] 卡片原文=${okCardInfoAfter.text} buttons=${JSON.stringify(okCardInfoAfter.buttons)}`)
    expect(okCardInfoAfter.text).toContain('已归档')
    expect(parseProgress(okCardInfoAfter.text), '完成后卡片不应再显示任何进度阶段/百分比').toEqual([])
    const okUiLogFinal = await pollUntil(
      async () => await getUiLog(win, okName),
      (logArr) => {
        const last = logArr[logArr.length - 1]
        return Boolean(last && last.text.includes('已归档'))
      },
      5_000,
      '等待 G3OK uiLog 最终快照含「已归档」',
      50
    )
    const lastOkUi = okUiLogFinal[okUiLogFinal.length - 1]
    log(`[G3OK:uiAfter] uiLog 最后一条: ${JSON.stringify(lastOkUi)}`)
    expect(lastOkUi?.text || '').toContain('已归档')
    expect(parseProgress(lastOkUi?.text || ''), '完成后最终 UI 快照不应含进度文案').toEqual([])
    await screenshotTo(win, 'm5g3-ok-completed.png')

    // 骨架元数据与本地业务 payload 移出
    await pollUntil(
      () => {
        const j = readModJson(okDisabledDir)
        return j?.cloudArchive?.status === 'archived' ? j : null
      },
      (v) => v !== null,
      10_000,
      '等待 G3OK 骨架 mod.json 落盘'
    )
    expect(fs.existsSync(okEnabledDir), 'G3OK 成功后不应存在启用目录').toBe(false)
    expect(fs.existsSync(okDisabledDir), 'G3OK 骨架应位于 DISABLED_ 目录').toBe(true)
    const okSkelSnap = snapshotDir(okDisabledDir)
    log(`[G3OK:skeleton] 文件清单与 SHA: ${JSON.stringify(okSkelSnap)}`)
    expect(Object.keys(okSkelSnap).sort(), 'G3OK 骨架应只保留 mod.json（业务 payload 已移出）').toEqual(['mod.json'])
    for (const rel of ['mod.ini', 'texture.dds', 'sub/data.bin', 'nested/deep/extra.bin']) {
      const abs = path.join(okDisabledDir, ...rel.split('/'))
      expect(fs.existsSync(abs), `骨架不应保留业务文件 ${rel}`).toBe(false)
    }
    expect(fs.existsSync(path.join(okDisabledDir, 'sub')), '骨架不应保留业务子目录 sub').toBe(false)
    expect(fs.existsSync(path.join(okDisabledDir, 'nested')), '骨架不应保留业务子目录 nested').toBe(false)

    const okJson = readModJson(okDisabledDir)
    log(`[G3OK:skeleton] mod.json=${JSON.stringify(okJson)}`)
    expect(okJson?.name).toBe(okName)
    expect(okJson?.author).toBe('M5G3 Test Fixture')
    expect(okJson?.version).toBe('1.0.0')
    expect(okJson?.description).toBe(`M5G3 synthetic enabled mod ${okName}`)
    const okMetaBefore = readModJson(okEnabledDir)
    expect(okMetaBefore).toBeNull()
    const okMeta = okJson?.cloudArchive
    expect(okMeta, '骨架应写入 cloudArchive').toBeTruthy()
    expect(okMeta.schemaVersion).toBe(1)
    expect(okMeta.status).toBe('archived')
    expect(typeof okMeta.archiveId).toBe('string')
    expect(String(okMeta.archiveId).length).toBeGreaterThan(0)
    expect(okMeta.archiveSha256).toMatch(/^[0-9a-f]{64}$/i)
    expect(okMeta.contentFingerprint).toMatch(/^[0-9a-f]{64}$/i)
    expect(typeof okMeta.archiveSize).toBe('number')
    expect(okMeta.archiveSize).toBeGreaterThan(0)
    expect(okMeta.unpackedSize, 'unpackedSize 应等于业务 payload 原始总字节').toBe(okExpected.bytes)
    expect(okMeta.unpackedFileCount, 'unpackedFileCount 应等于业务 payload 文件数').toBe(okExpected.count)
    expect(okMeta.archiveSize).toBeGreaterThanOrEqual(Math.floor(okExpected.bytes * 0.9))
    expect(okMeta.archiveSize).toBeLessThanOrEqual(okExpected.bytes + 8 * 1024 * 1024)
    expect(Number.isNaN(Date.parse(okMeta.archivedAt)), 'archivedAt 应为可解析 ISO 时间').toBe(false)
    expect(Number.isNaN(Date.parse(okMeta.metaUpdatedAt)), 'metaUpdatedAt 应为可解析 ISO 时间').toBe(false)
    expect(okMeta.metaDirty).toBe(false)
    expect(okMeta.pendingKeyMigrationFrom).toBeUndefined()
    log(
      `[G3OK:skeleton] 元数据摘要: archiveId=${okMeta.archiveId} archiveSha256=${okMeta.archiveSha256} archiveSize=${okMeta.archiveSize} unpackedSize=${okMeta.unpackedSize} unpackedFileCount=${okMeta.unpackedFileCount} contentFingerprint=${okMeta.contentFingerprint} archivedAt=${okMeta.archivedAt} metaUpdatedAt=${okMeta.metaUpdatedAt} metaDirty=${okMeta.metaDirty}`
    )

    // 远端清单缓存条目与骨架一致
    const okManifestEntry = manifestEntryOf(okName)
    log(
      `[G3OK:manifest] 条目摘要=${JSON.stringify(summarizeManifestEntry(okManifestEntry))} displayName=${okManifestEntry?.displayName} contentFingerprint=${okManifestEntry?.contentFingerprint} metaSnapshot=${JSON.stringify(okManifestEntry?.metaSnapshot)}`
    )
    expect(okManifestEntry, '远端清单缓存应包含 G3OK 条目').toBeTruthy()
    expect(okManifestEntry.modKey).toBe(okModId)
    expect(okManifestEntry.characterName).toBe(CHAR)
    expect(okManifestEntry.folderName).toBe(okName)
    expect(okManifestEntry.displayName).toBe(okName)
    expect(okManifestEntry.archiveId).toBe(okMeta.archiveId)
    expect(okManifestEntry.archiveSha256).toBe(okMeta.archiveSha256)
    expect(okManifestEntry.archiveSize).toBe(okMeta.archiveSize)
    expect(okManifestEntry.unpackedSize).toBe(okMeta.unpackedSize)
    expect(okManifestEntry.unpackedFileCount).toBe(okMeta.unpackedFileCount)
    expect(okManifestEntry.contentFingerprint).toBe(okMeta.contentFingerprint)
    expect(okManifestEntry.deleted === true, 'G3OK 清单条目不应为墓碑').toBe(false)
    expect(okManifestEntry.metaSnapshot?.name).toBe(okName)
    expect(okManifestEntry.metaSnapshot?.author).toBe('M5G3 Test Fixture')
    expect(okManifestEntry.metaSnapshot?.version).toBe('1.0.0')
    expect(okManifestEntry.metaSnapshot?.description).toBe(`M5G3 synthetic enabled mod ${okName}`)

    // 主进程 IPC 投影（scanMods）
    const okProj = await readProjection(win, CHAR, okName)
    log(`[G3OK:projection] ${JSON.stringify(okProj)}`)
    expect(okProj?.enabled).toBe(false)
    expect(okProj?.cloudStatus).toBe('archived')
    expect(okProj?.cloudArchiveId).toBe(okMeta.archiveId)
    expect(okProj?.cloudArchivedSize).toBe(okMeta.unpackedSize)
    expect(okProj?.fullPath).toBe(okDisabledDir)

    // 主进程完成广播
    const stateEventsAfterOk = await getStateEvents(win)
    log(`[G3OK:stateEvents] ${JSON.stringify(stateEventsAfterOk)}`)
    const archivedEv = stateEventsAfterOk.find(
      (e) =>
        e?.reason === 'archived' &&
        e?.gameId === GAME_ID &&
        Array.isArray(e?.affectedModIds) &&
        e.affectedModIds.includes(okModId)
    )
    expect(archivedEv, '主进程应在归档完成后广播 cloud:stateChanged archived 事件').toBeTruthy()

    // 详情页云端面板投影
    log('[G3OK:detail] 打开详情页核对云端面板')
    // 真实上游完成归档后，先只读测量详情加载涉及的 IPC 耗时并采集渲染层错误，不改变待测 UI 流程。
    const detailConsole: string[] = []
    win.on('console', (m) => detailConsole.push(`[${m.type()}] ${m.text()}`.slice(0, 500)))
    win.on('pageerror', (e) => detailConsole.push(`[pageerror] ${String(e?.message || e)}`.slice(0, 500)))
    const detailProbe = await win.evaluate(async ({ fullPath, char }) => {
      const lz = (window as any).lz
      const timed = async (fn: () => Promise<any>) => {
        const t0 = performance.now()
        let timer: any
        try {
          const winner: any = await Promise.race([
            Promise.resolve().then(fn).then((v) => ({ state: 'resolved', v })),
            new Promise((resolve) => { timer = setTimeout(() => resolve({ state: 'timeout' }), 35_000) })
          ])
          clearTimeout(timer)
          const elapsedMs = Math.round(performance.now() - t0)
          if (winner.state !== 'resolved') return { state: winner.state, elapsedMs }
          const v = winner.v
          if (Array.isArray(v)) return { state: 'resolved', elapsedMs, arrayLen: v.length }
          if (v && typeof v === 'object') {
            const out: any = { state: 'resolved', elapsedMs, keys: Object.keys(v).slice(0, 12) }
            for (const k of ['ok', 'success', 'enabled', 'name', 'characterName', 'cloudStatus', 'error', 'code', 'message']) if (k in v) out[k] = typeof v[k] === 'string' ? String(v[k]).slice(0, 160) : v[k]
            if (v.data && typeof v.data === 'object') for (const k of ['ok', 'error', 'code', 'message']) if (k in v.data) out['data.' + k] = typeof v.data[k] === 'string' ? String(v.data[k]).slice(0, 160) : v.data[k]
            return out
          }
          return { state: 'resolved', elapsedMs, value: typeof v === 'string' ? v.slice(0, 120) : v }
        } catch (e: any) {
          clearTimeout(timer)
          return { state: 'rejected', elapsedMs: Math.round(performance.now() - t0), error: String(e?.message || e).slice(0, 240) }
        }
      }
      const probes: Record<string, any> = {}
      await Promise.all([
        timed(() => lz.getModDetails(fullPath)).then((r) => { probes.getModDetails = r }),
        timed(() => lz.getAppearanceSections(char)).then((r) => { probes.getAppearanceSections = r }),
        timed(() => lz.detectConflicts(char)).then((r) => { probes.detectConflicts = r })
      ])
      return probes
    }, { fullPath: okDisabledDir, char: CHAR })
    log(`[G3OK:detailProbe] ${JSON.stringify(detailProbe)}`)
    try {
      await openModDetailFromList(win, okName)
    } finally {
      log(`[G3OK:detailConsole] ${JSON.stringify(detailConsole)}`)
    }
    await expect(win.getByText('已归档', { exact: true }).first()).toBeVisible({ timeout: 15_000 })
    const okPanel = normalize(
      await win
        .locator('xpath=(//h3[contains(normalize-space(.), "云端冷归档")]/ancestor::div[contains(@class,"rounded-card")][1])[1]')
        .innerText()
    )
    log(`[G3OK:detail] 云端面板原文: ${okPanel}`)
    expect(okPanel).toContain('已归档')
    expect(okPanel).toContain('本地仅保留轻量骨架，完整文件保存在云端，需要时可直接恢复。')
    expect(okPanel).toContain('从云端恢复')
    expect(okPanel).toContain('删除云端归档')
    expect(okPanel).not.toContain('云端任务进行中')
    await screenshotTo(win, 'm5g3-ok-detail-archived.png')
    await win.getByRole('button', { name: '返回角色库', exact: true }).first().click()
    await expect(win.getByRole('tab', { name: '角色库', exact: true })).toBeVisible({ timeout: 20_000 })

    const afterOkScan = await scanOrphans(win)
    log(`[orphan] G3OK 归档后 dryRun: ${JSON.stringify(afterOkScan)}`)
    expect(afterOkScan.scannedCount, 'G3OK 归档后远端 blob 数应比基线 +1').toBe(
      (baselineScan as OrphanScan).scannedCount + 1
    )
    expect(afterOkScan.orphanCount, 'G3OK 归档后不应新增孤儿 blob').toBe(
      (baselineScan as OrphanScan).orphanCount
    )
    log('[G3OK] PASS')
    log('================ G3 成功归档分支 G3OK PASS ================')

    // ================= G3CANCEL：上传中经 UI 取消 =================
    log('================ G3 取消分支 G3CANCEL 开始 ================')
    const manifestShaBeforeCancel = fs.existsSync(MANIFEST_CACHE_PATH) ? sha256File(MANIFEST_CACHE_PATH) : ''
    log(`[G3CANCEL:manifest] 取消前清单缓存 sha=${manifestShaBeforeCancel || '(无)'}`)
    expect(manifestShaBeforeCancel, 'G3OK 完成后应存在 manifest 缓存文件').not.toBe('')

    const cancelCard = await selectCharacterAndCard(win, CHAR, cancelName)
    await expect(cancelCard.getByRole('button', { name: '停用模组', exact: true })).toBeVisible({ timeout: 15_000 })
    const cancelInfoBefore = await readCardInfo(win, cancelName)
    log(`[G3CANCEL:before] 卡片原文=${cancelInfoBefore.text} buttons=${JSON.stringify(cancelInfoBefore.buttons)}`)
    expect(cancelInfoBefore.text).toContain('停用模组')
    expect(parseProgress(cancelInfoBefore.text)).toEqual([])
    expect(fs.existsSync(cancelEnabledDir), '取消分支归档前启用目录应存在').toBe(true)
    expect(fs.existsSync(cancelDisabledDir), '取消分支归档前不应有 DISABLED_ 目录').toBe(false)
    expect(readModJson(cancelEnabledDir)?.cloudArchive).toBeUndefined()
    await screenshotTo(win, 'm5g3-cancel-before.png')
    await observeModCard(win, cancelName)

    log('[G3CANCEL] 右键卡片 → 点击「云端归档」')
    await clickArchiveContextMenu(win, cancelName, '云端归档')
    const cancelStartToast = await waitForToast(win, '已开始云端归档', 20_000)
    log(`[G3CANCEL] 开始 toast 原文: ${cancelStartToast}`)
    expect(cancelStartToast).toBe(normalize('已开始云端归档'))
    const cancelTaskId = await waitForTaskIdFromEvents(win, cancelModId, 20_000)
    ownTaskIds.push(cancelTaskId)
    log(`[G3CANCEL] taskId=${cancelTaskId} modId=${cancelModId}`)

    let cancelSeen = 0
    let cancelLatest: ProgressEvent | null = null
    let cancelFsAtPacking: any = null
    let cancelFsAtUploading: any = null
    let cancelRenameSeenAt: number | null = null
    let cancelEnabledReappeared = false
    let cancelEarlyTerminal: ProgressEvent | null = null
    let cancelPreUi: { t: number; text: string; parsed: Array<{ label: string; percent: number }>; hasCancel: boolean; buttons: string[] } | null = null

    const cancelLoopStart = Date.now()
    while (Date.now() - cancelLoopStart < 90_000) {
      const events = await getProgressEvents(win, cancelTaskId)
      for (const ev of events.slice(cancelSeen)) {
        log(
          `[G3CANCEL:progress] t=${ev.t} phase=${ev.phase} percent=${ev.percent} bytes=${ev.bytesTransferred ?? 0}/${ev.totalBytes ?? 0} speedBps=${ev.speedBps ?? 0}${ev.errorCode ? ` errorCode=${ev.errorCode}` : ''}${ev.errorMessage ? ` errorMessage=${ev.errorMessage}` : ''}`
        )
        if (ev.phase === 'packing' && !cancelFsAtPacking) {
          cancelFsAtPacking = {
            observedAt: Date.now(),
            eventT: ev.t,
            ...inspectFsDuringTask(cancelEnabledDir, cancelDisabledDir, cancelPreSnap)
          }
          log(`[G3CANCEL:normalize] 首次观测到 packing(20%) 时磁盘态: ${JSON.stringify(cancelFsAtPacking)}`)
        }
        if (ev.phase === 'uploading' && !cancelFsAtUploading) {
          cancelFsAtUploading = {
            observedAt: Date.now(),
            eventT: ev.t,
            ...inspectFsDuringTask(cancelEnabledDir, cancelDisabledDir, cancelPreSnap)
          }
          log(`[G3CANCEL:normalize] 首次观测到 uploading 时磁盘态: ${JSON.stringify(cancelFsAtUploading)}`)
        }
        if (['completed', 'failed', 'cancelled'].includes(ev.phase)) cancelEarlyTerminal = ev
      }
      cancelSeen = events.length
      cancelLatest = events.length > 0 ? events[events.length - 1] : null

      const enabledNow = fs.existsSync(cancelEnabledDir)
      const disabledNow = fs.existsSync(cancelDisabledDir)
      if (cancelRenameSeenAt === null && disabledNow && !enabledNow) cancelRenameSeenAt = Date.now()
      if (cancelRenameSeenAt !== null && enabledNow) cancelEnabledReappeared = true

      if (cancelEarlyTerminal) break
      const ci = await readCardInfo(win, cancelName)
      const parsed = parseProgress(ci.text)
      const up = parsed.find((x) => x.label === '上传中')
      if (up && up.percent >= 44 && up.percent <= 70 && cancelLatest?.phase === 'uploading') {
        cancelPreUi = {
          t: Date.now(),
          text: ci.text,
          parsed,
          hasCancel: ci.buttons.includes('取消'),
          buttons: ci.buttons
        }
        break
      }
      await sleep(25)
    }

    expect(
      cancelEarlyTerminal,
      `G3CANCEL 不应在点击取消前进入终态: ${JSON.stringify(cancelEarlyTerminal)}`
    ).toBeNull()
    expect(cancelPreUi, '应在上传中（≥44%）观测到卡片进度文案与「取消」按钮').toBeTruthy()
    const cancelPre = cancelPreUi as NonNullable<typeof cancelPreUi>
    expect(cancelPre.hasCancel, '上传中卡片进度区应有「取消」按钮').toBe(true)
    expect(cancelLatest?.phase, '点击取消前任务应处于 uploading').toBe('uploading')
    expect(cancelLatest!.percent).toBeGreaterThanOrEqual(42)
    expect(cancelLatest!.percent).toBeLessThanOrEqual(72)
    log(
      `[G3CANCEL:beforeClick] t=${cancelPre.t} UI 卡片原文=${cancelPre.text} 解析=${JSON.stringify(cancelPre.parsed)} 最新任务态=${JSON.stringify(cancelLatest)}`
    )
    const cancelFsBeforeClick = inspectFsDuringTask(cancelEnabledDir, cancelDisabledDir, cancelPreSnap)
    log(`[G3CANCEL:beforeClick] 磁盘态: ${JSON.stringify(cancelFsBeforeClick)}`)
    expect(cancelFsBeforeClick.enabledExists, '取消点击前启用目录应已不存在').toBe(false)
    expect(cancelFsBeforeClick.disabledExists, '取消点击前 DISABLED_ 目录应已存在').toBe(true)
    expect(cancelFsBeforeClick.sameAsPreArchive, '取消点击前 DISABLED_ 目录内容应与归档前逐字节一致').toBe(true)
    await screenshotTo(win, 'm5g3-cancel-uploading.png')

    const cancelClickAt = Date.now()
    await cancelCard.getByRole('button', { name: '取消', exact: true }).click()
    log(
      `[G3CANCEL:click] 已点击卡片进度区「取消」 t=${cancelClickAt}（点击前任务 phase=${cancelLatest!.phase} percent=${cancelLatest!.percent} bytes=${cancelLatest!.bytesTransferred ?? 0}/${cancelLatest!.totalBytes ?? 0}）`
    )
    const cancelToast = await waitForToast(win, '已请求取消云端任务', 15_000)
    log(`[G3CANCEL] 取消 toast 原文: ${cancelToast}`)
    expect(cancelToast).toBe(normalize('已请求取消云端任务'))

    const cancelTerminal = await pollUntil(
      async () => {
        const qs = await getQueueState(win)
        if (!qs?.ok) return null
        return ((qs.data.tasks as QueueTask[]) || []).find((t) => t.taskId === cancelTaskId) || null
      },
      (t) => t !== null && ['completed', 'failed', 'cancelled'].includes(t.phase),
      30_000,
      '等待 G3CANCEL 队列终态',
      100
    )
    log(`[G3CANCEL:queue] 终态任务: ${JSON.stringify(cancelTerminal)}`)
    expect(cancelTerminal.phase, '取消后任务终态应为 cancelled').toBe('cancelled')
    expect(cancelTerminal.cancelDeferred === true, '取消不应被延后到交换窗口').toBe(false)
    expect(cancelTerminal.errorCode).toBeUndefined()
    expect(cancelTerminal.errorMessage).toBeUndefined()
    expect(cancelTerminal.percent).toBeGreaterThanOrEqual(42)
    expect(cancelTerminal.percent).toBeLessThanOrEqual(72)

    const cancelEvents = await pollUntil(
      async () => await getProgressEvents(win, cancelTaskId),
      (evs) => evs.length > 0 && evs[evs.length - 1].phase === 'cancelled',
      8_000,
      '等待 G3CANCEL cancelled 进度事件到达渲染层',
      50
    )
    log(`[G3CANCEL] 完整进度事件序列(phase@percent): ${JSON.stringify(cancelEvents.map((e) => `${e.phase}@${e.percent}`))}`)
    const cancelPhases = cancelEvents.map((e) => e.phase)
    expect(cancelEvents.length, '取消任务应至少收到 queued/preflight/packing/uploading/cancelled 事件').toBeGreaterThanOrEqual(5)
    expect(cancelEvents[cancelEvents.length - 1]?.phase, '取消任务最后一个进度事件应为 cancelled').toBe('cancelled')
    expect(cancelPhases, '取消任务不应出现 completed 事件').not.toContain('completed')
    expect(cancelPhases, '取消任务不应出现 failed 事件').not.toContain('failed')
    const cancelRuns = summarizeRuns(cancelEvents)
    log(`[G3CANCEL] 阶段 runs: ${JSON.stringify(cancelRuns)}`)
    expect(
      cancelRuns.map((r) => r.phase),
      'G3CANCEL 取消前阶段序列应为 queued→preflight→packing→uploading→cancelled'
    ).toEqual(['queued', 'preflight', 'packing', 'uploading', 'cancelled'])
    expect(cancelRuns.find((r) => r.phase === 'preflight')!.percents).toEqual([2])
    expect(cancelRuns.find((r) => r.phase === 'packing')!.percents).toEqual([20])
    const cancelUploadingPercents = cancelRuns.find((r) => r.phase === 'uploading')!.percents
    expect(cancelUploadingPercents[0], 'uploading 起始应为 42%').toBe(42)
    expect(cancelUploadingPercents.every((p) => p >= 42 && p <= 72), 'uploading 百分比应在 42-72%').toBe(true)
    for (let i = 1; i < cancelEvents.length; i += 1) {
      expect(cancelEvents[i].percent).toBeGreaterThanOrEqual(cancelEvents[i - 1].percent)
    }

    expect(cancelRenameSeenAt, '取消分支监控应观测到启用目录改名为 DISABLED_').not.toBeNull()
    expect(cancelEnabledReappeared, '取消分支归档过程中启用目录不应重新出现').toBe(false)
    expect(cancelFsAtPacking, '取消分支应捕获到 packing 阶段磁盘态').toBeTruthy()
    expect(cancelFsAtPacking.enabledExists, '取消分支 packing 阶段启用目录应已不存在').toBe(false)
    expect(cancelFsAtPacking.disabledExists, '取消分支 packing 阶段 DISABLED_ 目录应已存在').toBe(true)
    expect(cancelFsAtPacking.sameAsPreArchive, '取消分支 packing 阶段 DISABLED_ 目录内容应与归档前逐字节一致').toBe(true)
    expect(cancelFsAtUploading, '取消分支应捕获到 uploading 阶段磁盘态').toBeTruthy()
    expect(cancelFsAtUploading.enabledExists, '取消分支 uploading 阶段启用目录应不存在').toBe(false)
    expect(cancelFsAtUploading.disabledExists, '取消分支 uploading 阶段 DISABLED_ 目录应存在').toBe(true)
    expect(cancelFsAtUploading.sameAsPreArchive, '取消分支 uploading 阶段 DISABLED_ 目录内容应与归档前逐字节一致').toBe(true)
    log(
      `[G3CANCEL:normalize] 时序对照: 首次观测到 DISABLED_ 目录 t=${cancelRenameSeenAt}；packing 事件 t=${cancelFsAtPacking.eventT}；uploading 事件 t=${cancelFsAtUploading.eventT}；取消点击 t=${cancelClickAt}`
    )

    // R12：取消不仅清掉进度区，还必须触发列表重扫，使卡片按钮与磁盘上的 DISABLED_ 一致
    await pollUntil(
      async () => readCardInfo(win, cancelName),
      (ci) =>
        ci.found &&
        parseProgress(ci.text).length === 0 &&
        !ci.buttons.includes('取消') &&
        ci.buttons.includes('启用模组') &&
        !ci.buttons.includes('停用模组'),
      15_000,
      '等待取消后卡片进度区消失且按钮刷新为启用模组',
      100
    )
    const cancelCardAfter = await readCardInfo(win, cancelName)
    log(
      `[G3CANCEL:uiAfter] t=${Date.now()} 距点击取消 ${Date.now() - cancelClickAt}ms 卡片原文=${cancelCardAfter.text} buttons=${JSON.stringify(cancelCardAfter.buttons)}`
    )
    expect(cancelCardAfter.buttons, 'R12：取消后卡片按钮应立即与磁盘停用态一致').toContain('启用模组')
    expect(cancelCardAfter.buttons, 'R12：取消后卡片不应残留旧的停用模组按钮').not.toContain('停用模组')
    expect(parseProgress(cancelCardAfter.text), '取消后卡片不应残留进度阶段/百分比').toEqual([])
    await screenshotTo(win, 'm5g3-cancel-cancelled.png')

    const cancelUiLog = await pollUntil(
      async () => await getUiLog(win, cancelName),
      (logArr) => {
        const last = logArr[logArr.length - 1]
        return Boolean(last && parseProgress(last.text).length === 0)
      },
      5_000,
      '等待 G3CANCEL uiLog 最终快照不含进度文案',
      50
    )
    log(`[G3CANCEL:uiLog] 共 ${cancelUiLog.length} 条卡片文本变化: ${JSON.stringify(cancelUiLog.map((e) => ({ t: e.t, text: e.text })))}`)
    const cancelUiProgress = collectUiProgress(cancelUiLog)
    validateUiProgress('G3CANCEL', cancelUiProgress, cancelEvents, [
      'queued',
      'preflight',
      'packing',
      'uploading',
      'cancelled'
    ])
    expect(cancelUiProgress.some((x) => x.phase === 'uploading'), 'G3CANCEL UI 应实际观测到「上传中」文案').toBe(true)
    const lastCancelUi = cancelUiLog[cancelUiLog.length - 1]
    log(`[G3CANCEL:uiAfter] uiLog 最后一条: ${JSON.stringify(lastCancelUi)}`)
    expect(parseProgress(lastCancelUi?.text || ''), '取消后最终 UI 快照不应含进度文案').toEqual([])

    // 取消不应广播 archived 状态事件
    const stateEventsAfterCancel = await getStateEvents(win)
    const cancelArchivedEv = stateEventsAfterCancel.find(
      (e) =>
        e?.reason === 'archived' &&
        Array.isArray(e?.affectedModIds) &&
        e.affectedModIds.includes(cancelModId)
    )
    log(`[G3CANCEL:stateEvents] 取消后事件数=${stateEventsAfterCancel.length} 含本 Mod archived 事件=${Boolean(cancelArchivedEv)}`)
    expect(cancelArchivedEv, '取消不应广播 archived 状态事件').toBeUndefined()
    const cancelStateEv = stateEventsAfterCancel.find(
      (e) =>
        e?.reason === 'task_cancelled' &&
        Array.isArray(e?.affectedModIds) &&
        e.affectedModIds.includes(cancelModId)
    )
    log(`[G3CANCEL:stateEvents] task_cancelled=${JSON.stringify(cancelStateEv || null)}`)
    expect(cancelStateEv, 'R12：取消终态应广播 task_cancelled 驱动列表刷新').toBeTruthy()
    expect(cancelStateEv.affectedModIds, 'task_cancelled 只应点名本次取消的 Mod').toEqual([cancelModId])
    expect(cancelStateEv.gameId, 'task_cancelled 应绑定当前游戏').toBe(GAME_ID)

    // 取消后远端清单不应变化、不应有该 Mod 条目
    expect(fs.existsSync(MANIFEST_CACHE_PATH), 'manifest 缓存文件应仍存在').toBe(true)
    const manifestShaAfterCancel = sha256File(MANIFEST_CACHE_PATH)
    log(
      `[G3CANCEL:manifest] 缓存 sha 前后一致=${manifestShaBeforeCancel === manifestShaAfterCancel} cancel 条目=${JSON.stringify(summarizeManifestEntry(manifestEntryOf(cancelName)))}`
    )
    expect(manifestShaAfterCancel, '取消任务不应提交远端清单（manifest 缓存不应变化）').toBe(
      manifestShaBeforeCancel
    )
    expect(manifestEntryOf(cancelName), '取消任务不应在远端清单中留下条目').toBeUndefined()

    // 取消后本地目录/文件逐字节核对
    const cancelEnabledExistsAfter = fs.existsSync(cancelEnabledDir)
    const cancelDisabledExistsAfter = fs.existsSync(cancelDisabledDir)
    log(
      `[G3CANCEL:disk] 启用目录存在=${cancelEnabledExistsAfter} 停用目录存在=${cancelDisabledExistsAfter}（源码语义：取消不回滚目录改名，保持规范停用 DISABLED_）`
    )
    expect(cancelEnabledExistsAfter, '取消后不会回滚为启用目录（源码：停用发生在打包前，取消仅清理临时包）').toBe(false)
    expect(cancelDisabledExistsAfter, '取消后本地目录应保持在 DISABLED_ 规范停用目录').toBe(true)
    const cancelSnapAfter = snapshotDir(cancelDisabledDir)
    log(
      `[G3CANCEL:disk] 取消后文件清单与 SHA: ${JSON.stringify(cancelSnapAfter)}`
    )
    expect(
      sameSnapshot(cancelSnapAfter, cancelPreSnap),
      '取消后本地全部原始文件（含 mod.json）应与归档前逐字节一致'
    ).toBe(true)
    for (const rel of Object.keys(cancelPreSnap).sort()) {
      const before = cancelPreSnap[rel]
      const after = cancelSnapAfter[rel]
      log(
        `[G3CANCEL:disk] 逐文件核对 ${rel}: before(size=${before.size},sha=${before.sha256}) after(size=${after?.size},sha=${after?.sha256}) 一致=${Boolean(after && after.size === before.size && after.sha256 === before.sha256)}`
      )
    }
    const cancelJsonAfter = readModJson(cancelDisabledDir)
    log(`[G3CANCEL:disk] 取消后 mod.json=${JSON.stringify(cancelJsonAfter)}`)
    expect(cancelJsonAfter, '取消后 mod.json 应可读取').toBeTruthy()
    expect('cloudArchive' in (cancelJsonAfter || {}), '取消后 mod.json 不应写入 cloudArchive（未变成骨架）').toBe(false)
    expect(cancelJsonAfter.name).toBe(cancelName)
    const cancelProj = await readProjection(win, CHAR, cancelName)
    log(`[G3CANCEL:projection] ${JSON.stringify(cancelProj)}`)
    expect(cancelProj?.enabled, '磁盘投影应为停用（DISABLED_）').toBe(false)
    expect(cancelProj?.cloudStatus ?? null, '取消后列表投影不应有 cloudStatus').toBe(null)
    expect(cancelProj?.fullPath).toBe(cancelDisabledDir)

    // 取消后临时包 / WAL / stage|backup 兄弟目录核对
    const cancelTmpMain = path.join(CLOUD_TMP_DIR, `${cancelTaskId}.7z`)
    const cancelTmpList = `${cancelTmpMain}.listfile.txt`
    const tmpNow = fs.existsSync(CLOUD_TMP_DIR) ? fs.readdirSync(CLOUD_TMP_DIR) : []
    log(
      `[G3CANCEL:residue] .lz_cloud_tmp 任务临时包存在=${fs.existsSync(cancelTmpMain)} listfile存在=${fs.existsSync(cancelTmpList)} 当前内容=${JSON.stringify(tmpNow)}`
    )
    expect(fs.existsSync(cancelTmpMain), '取消后应清理 .lz_cloud_tmp 下的临时归档包').toBe(false)
    expect(fs.existsSync(cancelTmpList), '取消后应清理临时清单文件').toBe(false)
    const cancelWalFile = path.join(WAL_DIR, `tx-${cancelTaskId}.json`)
    expect(fs.existsSync(cancelWalFile), '取消（uploading 阶段）不应留下 WAL 文件').toBe(false)
    const charEntriesNow = fs.readdirSync(CHAR_DIR)
    const cancelOwnResidues = charEntriesNow.filter(
      (n) => n.includes(cancelTaskId) || n.includes(okTaskId)
    )
    const lztNow = charEntriesNow.filter((n) => n.startsWith('.__lzt_'))
    log(
      `[G3CANCEL:residue] 功能目录含本任务 taskId 条目=${JSON.stringify(cancelOwnResidues)}；当前 .__lzt_ 条目=${JSON.stringify(lztNow)}（基线=${JSON.stringify(preexistingLztEntries)}）；当前含 runTag 条目=${JSON.stringify(charEntriesNow.filter((n) => n.includes(runTag)))}`
    )
    expect(cancelOwnResidues, '功能目录不应残留本任务 taskId 相关目录').toEqual([])
    expect(
      lztNow.filter((n) => n.includes(runTag) || n.includes(cancelTaskId) || n.includes(okTaskId)),
      '功能目录不应残留本任务的 stage/backup 兄弟目录'
    ).toEqual([])
    const okTmpMain = path.join(CLOUD_TMP_DIR, `${okTaskId}.7z`)
    const okTmpList = `${okTmpMain}.listfile.txt`
    expect(fs.existsSync(okTmpMain), 'G3OK 完成后应清理 .lz_cloud_tmp 临时包').toBe(false)
    expect(fs.existsSync(okTmpList), 'G3OK 完成后应清理临时清单文件').toBe(false)
    expect(fs.existsSync(path.join(WAL_DIR, `tx-${okTaskId}.json`)), 'G3OK 完成后 WAL 应被删除').toBe(false)

    // 取消后远端只读扫描（不替应用删非本次明确拥有/无法定位的条目）
    const afterCancelScan = await scanOrphans(win)
    log(`[orphan] G3CANCEL 取消后 dryRun: ${JSON.stringify(afterCancelScan)}`)
    const scannedDelta = afterCancelScan.scannedCount - afterOkScan.scannedCount
    const orphanDelta = afterCancelScan.orphanCount - afterOkScan.orphanCount
    log(
      `[G3CANCEL:remote] 取消后相对取消前: scannedDelta=${scannedDelta} orphanDelta=${orphanDelta}（dryRun 仅统计 *.7z；源码取消路径不主动 DELETE 远端未完成 PUT，半截产物若被服务端保留会成为未引用 blob，留待应用孤儿清理 24h 保护期）`
    )
    expect(
      scannedDelta === 0 || scannedDelta === 1,
      `取消后远端 blob 数增量应可解释（0=服务端丢弃半截上传，1=留下未引用半截 blob），实际=${scannedDelta}`
    ).toBe(true)
    expect(orphanDelta >= 0 && orphanDelta <= 1, `取消后孤儿增量应在 0..1，实际=${orphanDelta}`).toBe(true)
    if (scannedDelta !== 0 || orphanDelta !== 0) {
      observations.push(
        `取消上传后远端疑似残留半截 blob：scannedDelta=${scannedDelta} orphanDelta=${orphanDelta}；应用取消路径（cloud-webdav sendOnce abort 仅销毁请求 + service 仅删本地临时包）不主动清理远端未完成 PUT，本次未替应用删除无法定位 archiveId 的孤儿 blob`
      )
    } else {
      log('[G3CANCEL:remote] 取消后远端未留下可枚举的 .7z 半截 blob（服务端丢弃了中断的 PUT）')
    }

    log('[G3CANCEL] PASS')
    log('================ G3 取消分支 G3CANCEL PASS ================')
    log('================ 测试主体全部通过 ================')
  } catch (err: any) {
    failure = err
    log(`[异常] 测试主体中断: ${err instanceof Error ? err.stack || err.message : String(err)}`)
  } finally {
    log('================ finally 恢复与清理 开始 ================')
    const page = win
    const electronApp = app
    const orig = originalCfg
    const ownModIdPrefix = `${CHAR}::M5GUI_${runTag}_G3`

    // 0) 若测试中断时有本次任务仍在跑，先经 IPC 取消并等终态，避免交换窗口/锁残留
    try {
      if (page && electronApp && orig) {
        const qs = await getQueueState(page).catch(() => null)
        const tasks: QueueTask[] = qs?.ok ? ((qs.data.tasks as QueueTask[]) || []) : []
        const ownActive = tasks.filter(
          (t) =>
            (ownTaskIds.includes(t.taskId) ||
              (typeof t.modId === 'string' && t.modId.startsWith(ownModIdPrefix))) &&
            !['completed', 'failed', 'cancelled'].includes(t.phase)
        )
        for (const t of ownActive) {
          if (!ownTaskIds.includes(t.taskId)) ownTaskIds.push(t.taskId)
          try {
            const r = await page.evaluate(async ({ taskId }: { taskId: string }) => {
              const res = await (window as any).lz.cloud.cancelTask({ taskId })
              return res?.ok ? { ok: true, cancelled: res.data?.cancelled === true } : res
            }, { taskId: t.taskId })
            log(`[finally:cancel-active] taskId=${t.taskId} phase=${t.phase} cancelTask 返回=${JSON.stringify(r)}`)
          } catch (e) {
            log(`[finally:cancel-active] taskId=${t.taskId} 异常: ${String(e)}`)
          }
        }
        if (ownActive.length > 0) {
          await pollUntil(
            async () => {
              const q = await getQueueState(page)
              if (!q?.ok) return []
              return ((q.data.tasks as QueueTask[]) || []).filter(
                (t) =>
                  ownActive.some((a) => a.taskId === t.taskId) &&
                  !['completed', 'failed', 'cancelled'].includes(t.phase)
              )
            },
            (list) => list.length === 0,
            20_000,
            '等待本次活跃任务取消完成',
            200
          ).catch((e) => log(`[finally:cancel-active] 等待终态超时: ${String(e)}`))
        }
      }
    } catch (e) {
      log(`[finally:cancel-active] 异常: ${String(e)}`)
    }

    // 1) 在恢复远端根之前，先经应用 IPC 清理本次自己的远端归档与本地骨架
    try {
      if (page && electronApp && orig) {
        const current = await page.evaluate(async () => {
          const cfg = await (window as any).lz.getConfig()
          const ca = cfg?.cloudArchive || {}
          return {
            remoteBasePath: ca.remoteBasePath,
            uploadLimitKBps: ca.uploadLimitKBps,
            pauseWhenGameRunning: ca.pauseWhenGameRunning
          }
        })
        log(
          `[finally:config] 清理前回读: remoteBasePath=${current.remoteBasePath} uploadLimitKBps=${current.uploadLimitKBps} pauseWhenGameRunning=${current.pauseWhenGameRunning}`
        )
        if (current.remoteBasePath === NEW_REMOTE_BASE) {
          for (const [label, modName] of [
            ['G3OK', okName],
            ['G3CANCEL', cancelName]
          ] as Array<[string, string]>) {
            const disabledDir = path.join(CHAR_DIR, `DISABLED_${modName}`)
            let manifestEntry: any = null
            try {
              manifestEntry = manifestEntryOf(modName)
            } catch {
              manifestEntry = null
            }
            const skelMeta = readModJson(disabledDir)?.cloudArchive
            const needCleanup =
              (manifestEntry && manifestEntry.deleted !== true) ||
              Boolean(skelMeta && typeof skelMeta.archiveId === 'string')
            if (!needCleanup) {
              log(`[finally:ownRemote] ${label} ${modName}: 无清单条目/骨架 cloudArchive，跳过 deleteRemoteArchive`)
              continue
            }
            try {
              const r = await page.evaluate(async ({ modId }: { modId: string }) => {
                const res = await (window as any).lz.cloud.deleteRemoteArchive({
                  gameId: 'zzz',
                  modId,
                  deleteLocalSkeleton: true
                })
                if (!res?.ok) return res
                return {
                  ok: true,
                  data: {
                    deleted: res.data.deleted,
                    manifestEntryFound: res.data.manifestEntryFound,
                    localDeleted: res.data.localDeleted
                  }
                }
              }, { modId: `${CHAR}::${modName}` })
              log(`[finally:ownRemote] ${label} deleteRemoteArchive(deleteLocalSkeleton=true): ${JSON.stringify(r)}`)
              if (!r?.ok) {
                cleanupIssues.push(`清理自有远端归档失败 ${label}: ${JSON.stringify(r)}`)
              } else {
                if (!r.data.deleted) cleanupIssues.push(`清理自有远端归档 ${label} 返回 deleted=false`)
                if (r.data.localDeleted !== true) {
                  cleanupIssues.push(`清理自有本地骨架 ${label} localDeleted=${JSON.stringify(r.data.localDeleted)}`)
                }
                for (const d of [disabledDir, path.join(CHAR_DIR, modName)]) {
                  if (fs.existsSync(d)) {
                    await pollUntil(() => fs.existsSync(d), (v) => !v, 15_000, `等待 ${label} 本地目录被移除: ${d}`).catch(
                      (e) => log(`[finally:ownRemote] ${label} 等待目录移除超时: ${String(e)}`)
                    )
                  }
                }
                try {
                  const entAfter = manifestEntryOf(modName)
                  log(`[finally:ownRemote] ${label} 清理后 manifest 缓存条目: ${JSON.stringify(summarizeManifestEntry(entAfter))}`)
                  if (entAfter && entAfter.deleted !== true) {
                    cleanupIssues.push(`清理后 manifest 条目未标记 deleted: ${label}`)
                  }
                } catch (e) {
                  log(`[finally:ownRemote] ${label} 读取 manifest 缓存异常: ${String(e)}`)
                }
              }
            } catch (e) {
              cleanupIssues.push(`清理自有远端归档异常 ${label}: ${String(e)}`)
              log(`[finally:ownRemote] ${label} 异常: ${String(e)}`)
            }
          }
          // 最终远端只读扫描留痕
          try {
            const finalScan = await scanOrphans(page)
            log(`[orphan] finally 清理后 dryRun: ${JSON.stringify(finalScan)}`)
            if (baselineScan) {
              if (finalScan.scannedCount > baselineScan.scannedCount) {
                observations.push(
                  `finally 远端 blob 数高于基线：scannedCount ${finalScan.scannedCount} > 基线 ${baselineScan.scannedCount}`
                )
              }
              if (finalScan.orphanCount > baselineScan.orphanCount) {
                observations.push(
                  `finally 远端孤儿 blob 数高于基线：orphanCount ${finalScan.orphanCount} > 基线 ${baselineScan.orphanCount}（若为取消上传残留半截 blob，应用取消路径未主动删除）`
                )
              }
            }
          } catch (e) {
            log(`[orphan] finally 清理后 dryRun 异常: ${String(e)}`)
          }
        } else if (remoteBasePatched) {
          log(`[finally:ownRemote] 当前 remoteBasePath 非测试根（${current.remoteBasePath}），跳过远端清理以避免误删`)
          cleanupIssues.push(`finally 时 remoteBasePath 非测试根: ${current.remoteBasePath}`)
        } else {
          log(`[finally:ownRemote] 本次未切换 remoteBasePath（当前=${current.remoteBasePath}），跳过远端清理`)
        }

        // 恢复原始非敏感配置（含 webdavUrl 原值，不打印）
        const res = await page.evaluate(
          async (o: any) => {
            const lz = (window as any).lz
            const r = await lz.updateAppConfig({
              cloudArchive: {
                remoteBasePath: o.remoteBasePath,
                uploadLimitKBps: o.uploadLimitKBps,
                pauseWhenGameRunning: o.pauseWhenGameRunning,
                webdavUrl: o.webdavUrl
              }
            })
            const cfg = await lz.getConfig()
            const ca = cfg?.cloudArchive || {}
            return {
              success: r?.success === true,
              readback: {
                remoteBasePath: ca.remoteBasePath,
                uploadLimitKBps: ca.uploadLimitKBps,
                pauseWhenGameRunning: ca.pauseWhenGameRunning,
                enabled: ca.enabled,
                backendProfile: ca.backendProfile,
                webdavUrlMatchesOriginal: ca.webdavUrl === o.webdavUrl
              }
            }
          },
          orig
        )
        configRestoredViaIpc = res.success === true
        log(`[finally:config] IPC 恢复结果: ${JSON.stringify(res)}`)
        if (
          !res.success ||
          res.readback.remoteBasePath !== orig.remoteBasePath ||
          res.readback.uploadLimitKBps !== orig.uploadLimitKBps ||
          res.readback.pauseWhenGameRunning !== orig.pauseWhenGameRunning ||
          res.readback.enabled !== orig.enabled ||
          res.readback.backendProfile !== orig.backendProfile ||
          !res.readback.webdavUrlMatchesOriginal
        ) {
          cleanupIssues.push(`配置 IPC 恢复回读不一致: ${JSON.stringify(res)}`)
        }
      } else {
        log('[finally:config] 未启动应用或未捕获原始配置，跳过 IPC 恢复/远端清理')
      }
    } catch (e) {
      cleanupIssues.push(`配置恢复/远端清理异常: ${String(e)}`)
      log(`[finally:config] 异常: ${String(e)}`)
    }

    // 2) 关闭自己启动的 Electron 实例
    if (electronApp) {
      const proc = electronApp.process()
      const pid = proc.pid
      let exited = proc.exitCode !== null
      proc.once('exit', (code, signal) => {
        exited = true
        log(`[finally:exit] 进程 ${pid} exit 事件: code=${code} signal=${signal}`)
      })
      log(`[finally:exit] 关闭本测试启动的 Electron pid=${pid}（app.exit(0)）`)
      try {
        const r = await Promise.race([
          electronApp
            .evaluate(({ app: electronAppInner }) => electronAppInner.exit(0))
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
            electronApp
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
        // 兜底只强杀本次测试自己启动的进程树，不改弱任何门禁断言；触发时在日志里如实留痕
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

    // 3) 清理本次合成目录 / 自身 taskId 的兄弟 stage|bak / WAL / 临时包
    try {
      const removedDirs: string[] = []
      const allowedBases = new Set([okName, `DISABLED_${okName}`, cancelName, `DISABLED_${cancelName}`])
      for (const dir of [okEnabledDir, okDisabledDir, cancelEnabledDir, cancelDisabledDir]) {
        const base = path.basename(dir)
        if (!allowedBases.has(base) || !base.includes(runTag)) {
          cleanupIssues.push(`拒绝清理非本次前缀目录: ${dir}`)
          continue
        }
        if (fs.existsSync(dir)) {
          fs.rmSync(dir, { recursive: true, force: true })
          removedDirs.push(dir)
        }
      }
      log(`[finally:dirs] 删除自身合成目录 ${removedDirs.length} 个: ${JSON.stringify(removedDirs)}`)

      const removedSiblings: string[] = []
      if (fs.existsSync(CHAR_DIR)) {
        for (const n of fs.readdirSync(CHAR_DIR)) {
          if (!n.startsWith('.__lzt_')) continue
          const own = ownTaskIds.some((id) => n.includes(id)) || n.includes(runTag)
          if (!own) continue
          if (!/^\.__lzt_(stage|bak)_[A-Za-z0-9_-]+$/.test(n)) {
            cleanupIssues.push(`拒绝删除非法命名的兄弟目录: ${n}`)
            continue
          }
          const abs = path.join(CHAR_DIR, n)
          fs.rmSync(abs, { recursive: true, force: true })
          removedSiblings.push(abs)
        }
      }
      log(`[finally:siblings] 删除自身 stage/backup 兄弟目录 ${removedSiblings.length} 个: ${JSON.stringify(removedSiblings)}`)

      const removedWals: string[] = []
      for (const id of ownTaskIds) {
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
          cleanupIssues.push(`非法 taskId，跳过 WAL 清理: ${id}`)
          continue
        }
        for (const fname of [`tx-${id}.json`, `tx-${id}.json.tmp`]) {
          const f = path.join(WAL_DIR, fname)
          if (fs.existsSync(f)) {
            fs.rmSync(f, { force: true })
            removedWals.push(f)
          }
        }
      }
      log(`[finally:wal] 删除自身 WAL 文件: ${JSON.stringify(removedWals)}`)

      const removedTmp: string[] = []
      if (fs.existsSync(CLOUD_TMP_DIR)) {
        for (const f of fs.readdirSync(CLOUD_TMP_DIR)) {
          if (ownTaskIds.some((id) => f === `${id}.7z` || f === `${id}.7z.listfile.txt` || f.includes(id))) {
            fs.rmSync(path.join(CLOUD_TMP_DIR, f), { recursive: true, force: true })
            removedTmp.push(f)
          }
        }
        log(
          `[finally:tmp] .lz_cloud_tmp 清理自身 taskId 临时文件: ${JSON.stringify(removedTmp)}；当前剩余=${JSON.stringify(fs.readdirSync(CLOUD_TMP_DIR))}`
        )
      } else {
        log('[finally:tmp] .lz_cloud_tmp 不存在')
      }
    } catch (err) {
      cleanupIssues.push(`清理合成目录/WAL 异常: ${String(err)}`)
      log(`[finally:dirs] 清理异常: ${String(err)}`)
    }

    // 4) 还原 cloud-cache（清单缓存）
    try {
      if (origCacheExisted && cacheSnapshotTaken && cacheBackupDir) {
        fs.rmSync(CLOUD_CACHE_DIR, { recursive: true, force: true })
        fs.cpSync(cacheBackupDir, CLOUD_CACHE_DIR, { recursive: true, preserveTimestamps: true })
        const nowSnap = snapshotDir(CLOUD_CACHE_DIR)
        const same = sameSnapshot(nowSnap, origCacheSnap)
        log(
          `[finally:cache] 已恢复 cloud-cache 快照一致=${same}（当前文件数=${Object.keys(nowSnap).length} 原=${Object.keys(origCacheSnap).length}）`
        )
        if (!same) cleanupIssues.push('cloud-cache 恢复后快照不一致')
      } else if (!origCacheExisted) {
        if (fs.existsSync(CLOUD_CACHE_DIR)) {
          fs.rmSync(CLOUD_CACHE_DIR, { recursive: true, force: true })
          log(`[finally:cache] 测试前不存在 cloud-cache，已移除本次生成目录 不存在=${!fs.existsSync(CLOUD_CACHE_DIR)}`)
        } else {
          log('[finally:cache] 测试前后均不存在 cloud-cache')
        }
      }
    } catch (err) {
      cleanupIssues.push(`恢复 cloud-cache 异常: ${String(err)}`)
      log(`[finally:cache] 异常: ${String(err)}`)
    }

    // 5) 复核：真实 Mod、启用集合、残留、磁盘配置、git 状态
    try {
      for (const [key, before] of Object.entries(realModHashesBefore)) {
        const exists = fs.existsSync(before.file)
        const sha = exists ? sha256File(before.file) : '(missing)'
        const ok = exists && sha === before.sha
        log(`[finally:verify] 真实 Mod ${key} mod.json 未改动=${ok} sha=${sha}`)
        if (!ok) cleanupIssues.push(`真实 Mod ${key} mod.json 发生变化`)
      }

      const enabledAfter: string[] = []
      for (const entry of fs.readdirSync(MODS_ROOT, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('__')) continue
        const charDir = path.join(MODS_ROOT, entry.name)
        for (const m of fs.readdirSync(charDir, { withFileTypes: true })) {
          if (!m.isDirectory()) continue
          if (m.name.startsWith('.') || m.name.startsWith('DISABLED_')) continue
          enabledAfter.push(`${entry.name}::${m.name}`)
        }
      }
      const realEnabledUnchanged =
        JSON.stringify([...enabledAfter].sort()) === JSON.stringify([...realEnabledBefore].sort())
      log(
        `[finally:verify] 真实已启用 Mod 集合未变=${realEnabledUnchanged} 当前=${JSON.stringify([...enabledAfter].sort())}`
      )
      if (!realEnabledUnchanged) cleanupIssues.push('真实已启用 Mod 集合发生变化')

      const charEntries = fs.existsSync(CHAR_DIR) ? fs.readdirSync(CHAR_DIR) : []
      const ownEntries = charEntries.filter(
        (n) => n.includes(runTag) || ownTaskIds.some((id) => n.includes(id))
      )
      const walEntries = fs.existsSync(WAL_DIR) ? fs.readdirSync(WAL_DIR) : []
      const walOwn = walEntries.filter(
        (n) => n.includes(runTag) || ownTaskIds.some((id) => n.includes(id))
      )
      const lztOwn = charEntries.filter(
        (n) => n.startsWith('.__lzt_') && (n.includes(runTag) || ownTaskIds.some((id) => n.includes(id)))
      )
      log(
        `[finally:verify] 本次前缀/taskId 残留: 功能目录=${JSON.stringify(ownEntries)} cloud-wal=${JSON.stringify(walOwn)} .__lzt_=${JSON.stringify(lztOwn)}；当前 功能 含 .__lzt_=${JSON.stringify(charEntries.filter((n) => n.startsWith('.__lzt_')))}（基线=${JSON.stringify(preexistingLztEntries)}）；cloud-wal 当前=${JSON.stringify(walEntries)}（基线=${JSON.stringify(preexistingWalFiles)}）`
      )
      if (ownEntries.length > 0 || walOwn.length > 0 || lztOwn.length > 0) {
        cleanupIssues.push(
          `仍有本次前缀/taskId 残留: dirs=${JSON.stringify(ownEntries)} wal=${JSON.stringify(walOwn)} lzt=${JSON.stringify(lztOwn)}`
        )
      }
      const tmpNow = fs.existsSync(CLOUD_TMP_DIR) ? fs.readdirSync(CLOUD_TMP_DIR) : []
      const tmpOwn = tmpNow.filter((n) => ownTaskIds.some((id) => n.includes(id)))
      log(`[finally:verify] .lz_cloud_tmp 当前=${JSON.stringify(tmpNow)} 自身残留=${JSON.stringify(tmpOwn)}`)
      if (tmpOwn.length > 0) cleanupIssues.push(`.lz_cloud_tmp 仍有自身残留: ${JSON.stringify(tmpOwn)}`)

      const diskCfg = readDiskConfigSafe()
      const webdavMatches =
        typeof diskCfg.webdavUrl === 'string' &&
        orig !== null &&
        diskCfg.webdavUrl === orig.webdavUrl
      log(
        `[finally:verify] 磁盘 config.json 非敏感字段: activeGameId=${diskCfg.activeGameId} enabled=${diskCfg.enabled} backendProfile=${diskCfg.backendProfile} remoteBasePath=${diskCfg.remoteBasePath} uploadLimitKBps=${diskCfg.uploadLimitKBps} pauseWhenGameRunning=${diskCfg.pauseWhenGameRunning} webdavUrl 与测试前原值一致=${orig ? webdavMatches : '(未捕获原值)'}`
      )
      if (
        !orig ||
        diskCfg.error ||
        diskCfg.activeGameId !== orig.activeGameId ||
        diskCfg.enabled !== orig.enabled ||
        diskCfg.backendProfile !== orig.backendProfile ||
        diskCfg.remoteBasePath !== orig.remoteBasePath ||
        diskCfg.uploadLimitKBps !== orig.uploadLimitKBps ||
        diskCfg.pauseWhenGameRunning !== orig.pauseWhenGameRunning ||
        !webdavMatches
      ) {
        cleanupIssues.push(
          `磁盘配置未恢复到原值: ${JSON.stringify({
            activeGameId: diskCfg.activeGameId,
            enabled: diskCfg.enabled,
            backendProfile: diskCfg.backendProfile,
            remoteBasePath: diskCfg.remoteBasePath,
            uploadLimitKBps: diskCfg.uploadLimitKBps,
            pauseWhenGameRunning: diskCfg.pauseWhenGameRunning,
            webdavUrlMatches: webdavMatches,
            error: diskCfg.error
          })}`
        )
      }
      const gitStatusAfter = execSync('git status --short', { cwd: WORKTREE, encoding: 'utf8' }).trim()
      log(`[finally:verify] worktree git status --short=${JSON.stringify(gitStatusAfter)}`)
      if (gitStatusAfter !== '') cleanupIssues.push(`worktree 出现未提交改动: ${gitStatusAfter}`)
    } catch (err) {
      cleanupIssues.push(`finally 复核异常: ${String(err)}`)
      log(`[finally:verify] 异常: ${String(err)}`)
    }

    log(`[finally] 观察项（${observations.length}）: ${JSON.stringify(observations)}`)
    log(`[finally] 问题列表（${cleanupIssues.length}）: ${JSON.stringify(cleanupIssues)}`)
    log('================ finally 恢复与清理 结束 ================')
  }

  if (failure) throw failure
  expect(cleanupIssues, `finally 清理/恢复存在问题: ${cleanupIssues.join('；')}`).toEqual([])
})

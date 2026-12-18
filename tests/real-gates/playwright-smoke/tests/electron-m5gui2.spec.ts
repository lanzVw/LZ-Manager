import { test, expect, _electron as electron } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execSync, execFileSync } from 'node:child_process'

/**
 * M5GUI2 真机 GUI 门禁：G6（预设应用含归档项）/ G9（人工恢复横幅）/ G10（Mod 删除二选一）/
 * G11（详情页删除云端归档，成功 + 失败路径）。
 *
 * 真实 APPDATA，不读取/打印任何密码、凭据或 webdavUrl 明文；只改白名单内非敏感云配置并在
 * finally 恢复。合成 Mod 全部建在 F:\XXMI\ZZMI\Mods\功能 下、目录名带 M5GUI_<本次唯一后缀>；
 * 真实 Mod（RabbitFX / 月纱花嫁）与真实预设只读，presets.json 与 cloud-cache 先备份、结束后还原。
 * 远端只写入/删除本次自己归档到 /LZManagerArchive-M5fix2check 的合成条目。
 */
test.use({ trace: 'off', video: 'off' })

const WORKTREE =
  process.env.LZ_REPO_ROOT ?? path.resolve(__dirname, '..', '..', '..', '..')
const EVIDENCE_DIR =
  process.env.LZ_EVIDENCE_DIR ?? path.resolve(__dirname, '..', '..', 'evidence', 'm5')
const EXPECTED_HEAD = process.env.LZ_EXPECTED_HEAD ?? ''
const APP_DATA = path.join(process.env.APPDATA as string, 'LZ Manager')
const CONFIG_PATH = path.join(APP_DATA, 'config.json')
const PRESETS_PATH = path.join(APP_DATA, 'presets.json')
const CLOUD_CACHE_DIR = path.join(APP_DATA, 'cloud-cache')
const MANIFEST_CACHE_PATH = path.join(CLOUD_CACHE_DIR, 'zzz', 'manifest.json')
const WAL_DIR = path.join(APP_DATA, 'cloud-wal')
const MODS_ROOT = process.env.LZ_MODS_ROOT ?? path.join('F:', 'XXMI', 'ZZMI', 'Mods')
const CHAR_DIR = path.join(MODS_ROOT, '功能')
const CLOUD_TMP_DIR = path.join(MODS_ROOT, '.lz_cloud_tmp')
const NEW_REMOTE_BASE = '/LZManagerArchive-M5fix2check'
const ORIG_BASE = '/LZManagerArchive'
const ORIG_LIMIT = 2048
const BAD_WEBDAV_URL = 'http://127.0.0.1:9/dav'
const GAME_ID = 'zzz'
const CHAR = '功能'

let logPath: string | null = null
const shotDir = EVIDENCE_DIR

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function log(message: string): void {
  const line = `[m5gui2] ${new Date().toISOString()} ${message}`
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
  const m = readManifestCache()
  return m?.entries?.[`${CHAR}::${modName}`]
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

const KNOWN_CLOUD_KEYS = new Set([
  'getSecretStatus',
  'setSecrets',
  'testConnection',
  'archiveMod',
  'restoreMod',
  'deleteRemoteArchive',
  'pullManifest',
  'syncDirtyMeta',
  'retryManualRecovery',
  'getQueueState',
  'cancelTask',
  'onProgress',
  'onStateChanged'
])

async function scanOrphans(win: Page): Promise<any> {
  const res = await win.evaluate(async (knownArr: string[]) => {
    const cloud = (window as any).lz?.cloud
    if (!cloud) return { error: 'window.lz.cloud 不存在' }
    const known = new Set(knownArr)
    const key = Object.keys(cloud).find(
      (k) => typeof cloud[k] === 'function' && !known.has(k)
    )
    if (!key) return { error: '未找到孤儿扫描 IPC 方法', keys: Object.keys(cloud) }
    try {
      const r = await cloud[key]({ gameId: 'zzz', dryRun: true, ignoreGraceWindow: true })
      return { res: r }
    } catch (err: any) {
      return { error: err?.message || String(err) }
    }
  }, Array.from(KNOWN_CLOUD_KEYS))
  if (res.error) throw new Error(`孤儿扫描调用失败: ${JSON.stringify(res)}`)
  if (!res.res?.ok) {
    throw new Error(`孤儿扫描返回失败: ${JSON.stringify(res.res)}`)
  }
  const d = res.res.data || {}
  return {
    scannedCount: d.scannedCount,
    orphanCount: d.orphanCount,
    deletedCount: d.deletedCount,
    skippedRecentCount: d.skippedRecentCount,
    freedBytes: d.freedBytes,
    errors: d.errors
  }
}

function readDiskGamesHidden(): {
  ok: boolean
  hidden: Record<string, boolean | null>
  error?: string
} {
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
    const games: any[] = Array.isArray(c?.games) ? c.games : []
    const hidden: Record<string, boolean | null> = {}
    for (const g of games) {
      if (!g || typeof g.id !== 'string') continue
      // null 明确表示字段缺失/非布尔，不能用默认 false 冒充原值
      hidden[g.id] = typeof g.hidden === 'boolean' ? g.hidden : null
    }
    return { ok: true, hidden }
  } catch (err) {
    return { ok: false, hidden: {}, error: String(err) }
  }
}

function hiddenMapKey(map: Record<string, boolean | null>): string {
  return JSON.stringify(
    Object.keys(map)
      .sort()
      .map((k) => [k, map[k]])
  )
}

// 退出确认后按初始磁盘原值精确恢复字段形态：原缺失(null)则删除 hidden 字段，
// 原布尔则写回；只改 games[].hidden，不触碰其它已恢复字段/秘密，原子替换并回读。
function restoreDiskGamesHiddenExact(original: Record<string, boolean | null>): {
  ok: boolean
  hidden?: Record<string, boolean | null>
  error?: string
} {
  const tmpPath = `${CONFIG_PATH}.m5gui2-hidden-restore.tmp`
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.games)) {
      return { ok: false, error: 'config.json games 非数组' }
    }
    for (const g of raw.games) {
      if (!g || typeof g.id !== 'string' || !(g.id in original)) continue
      const value = original[g.id]
      if (value === null) delete g.hidden
      else g.hidden = value
    }
    fs.writeFileSync(tmpPath, JSON.stringify(raw, null, 2), 'utf8')
    fs.renameSync(tmpPath, CONFIG_PATH)
    const afterRaw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
    if (JSON.stringify(afterRaw) !== JSON.stringify(raw)) {
      return { ok: false, error: '原子写回读内容与写入不一致' }
    }
    const hiddenAfter = readDiskGamesHidden()
    if (!hiddenAfter.ok) return { ok: false, error: hiddenAfter.error }
    if (hiddenMapKey(hiddenAfter.hidden) !== hiddenMapKey(original)) {
      return {
        ok: false,
        hidden: hiddenAfter.hidden,
        error: 'hidden 回读与初始磁盘原值不一致'
      }
    }
    return { ok: true, hidden: hiddenAfter.hidden }
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true })
    } catch {
      /* ignore */
    }
    return { ok: false, error: String(err) }
  }
}

function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').toUpperCase()
}

function hashManifestEntries(
  entries: Record<string, { archiveId: string; deleted: boolean }>
): string {
  const rows = Object.keys(entries)
    .sort()
    .map((k) => [k, entries[k].archiveId, entries[k].deleted])
  return sha256Text(JSON.stringify(rows))
}

function hashIdSet(ids: Iterable<string>): string {
  return sha256Text(JSON.stringify([...new Set(ids)].sort()))
}

function isValidArchiveId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

interface BaselineManifestSnapshot {
  entries: Record<string, { archiveId: string; deleted: boolean }>
  allArchiveIds: Set<string>
  activeArchiveIds: Set<string>
  hash: string
  activeHash: string
  revision: number | null
}

// 专用测试根在首次归档提交前没有只读 IPC 可拿远端 manifest（本地缓存还是原始根快照）。
// commitManifestAtomic 会把合并后的完整测试根 manifest 写入本地缓存，因此首次提交后用
// “完整缓存扣除本轮唯一 M5GUI_<runTag>_ 前缀”还原初始测试根基线；不打印基线真实键名。
function captureBaselineManifestFromCache(
  ownPrefix: string,
  triggerModName: string,
  triggerArchiveId: string
): BaselineManifestSnapshot | null {
  const triggerEntry = manifestEntryOf(triggerModName)
  if (!triggerEntry || triggerEntry.archiveId !== triggerArchiveId) return null
  let raw: any
  try {
    raw = readManifestCache()
  } catch {
    return null
  }
  const entriesRaw = raw?.entries
  if (!entriesRaw || typeof entriesRaw !== 'object') return null
  const ownKeyPrefix = `${CHAR}::${ownPrefix}`
  const entries: Record<string, { archiveId: string; deleted: boolean }> = {}
  for (const [key, e] of Object.entries(entriesRaw)) {
    if (key.startsWith(ownKeyPrefix)) continue
    const ee = e as any
    entries[key] = {
      archiveId: typeof ee?.archiveId === 'string' ? ee.archiveId : '',
      deleted: ee?.deleted === true
    }
  }
  const allArchiveIds = new Set<string>()
  const activeArchiveIds = new Set<string>()
  for (const e of Object.values(entries)) {
    if (e.archiveId) allArchiveIds.add(e.archiveId)
    if (e.archiveId && !e.deleted) activeArchiveIds.add(e.archiveId)
  }
  return {
    entries,
    allArchiveIds,
    activeArchiveIds,
    hash: hashManifestEntries(entries),
    activeHash: hashIdSet(activeArchiveIds),
    revision: typeof raw?.revision === 'number' ? raw.revision : null
  }
}

interface OwnWalEvidence {
  file: string
  txId: string
  modKey: string
  archiveId: string
}

function scanOwnArchiveWalTransactions(ownModKeys: Set<string>): OwnWalEvidence[] {
  const out: OwnWalEvidence[] = []
  if (!fs.existsSync(WAL_DIR)) return out
  for (const name of fs.readdirSync(WAL_DIR)) {
    const m = /^tx-([A-Za-z0-9_-]{1,128})\.json$/.exec(name)
    if (!m) continue
    const file = path.join(WAL_DIR, name)
    try {
      const tx = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!tx || typeof tx !== 'object') continue
      if (tx.txId !== m[1] || tx.gameId !== GAME_ID || tx.type !== 'archive') continue
      if (typeof tx.modKey !== 'string' || !ownModKeys.has(tx.modKey)) continue
      if (!isValidArchiveId(tx.archiveId)) continue
      out.push({ file, txId: m[1], modKey: tx.modKey, archiveId: tx.archiveId })
    } catch {
      /* 非本轮或损坏 WAL 不参与定位；清理时只按自有 txId/modKey 白名单处理 */
    }
  }
  return out
}

// 产品 CloudTaskState / cloud:progress 不暴露 archiveId；本地 meta 到 staging 才落盘，
// WAL 在 finalizing 才写入。测试侧只从本轮唯一合成前缀的白名单键/任务定位 archiveId，
// 并排除基线既有 archiveId，绝不认领真实条目或未知文件。
function discoverOwnArchiveIdsForMod(
  modName: string,
  ownPrefix: string,
  ownModNames: readonly string[],
  knownArchiveIds: Record<string, string>,
  baseline: BaselineManifestSnapshot | null
): Map<string, string[]> {
  const found = new Map<string, string[]>()
  const add = (value: unknown, source: string): void => {
    if (!isValidArchiveId(value)) return
    const id = String(value)
    if (baseline && baseline.allArchiveIds.has(id)) return
    const sources = found.get(id) || []
    if (!sources.includes(source)) sources.push(source)
    found.set(id, sources)
  }
  if (!ownModNames.includes(modName) || !modName.startsWith(ownPrefix)) return found
  const modKey = `${CHAR}::${modName}`
  if (knownArchiveIds[modName]) add(knownArchiveIds[modName], 'archiveIds')
  for (const dirName of [`DISABLED_${modName}`, modName]) {
    const meta = readModJson(path.join(CHAR_DIR, dirName))?.cloudArchive
    if (meta?.status === 'archived') add(meta.archiveId, `meta:${dirName}`)
  }
  for (const wal of scanOwnArchiveWalTransactions(new Set([modKey]))) {
    add(wal.archiveId, `wal:${wal.txId}`)
    const stageMeta = readModJson(path.join(CHAR_DIR, `.__lzt_stage_${wal.txId}`))?.cloudArchive
    if (stageMeta?.status === 'archived') add(stageMeta.archiveId, `stageMeta:${wal.txId}`)
  }
  try {
    const entry = manifestEntryOf(modName)
    if (entry && entry.modKey === modKey && entry.folderName === modName) {
      add(entry.archiveId, 'manifest')
    }
  } catch {
    /* manifest 缓存不可读时仍可依赖 meta/WAL 定位 */
  }
  if (baseline) {
    try {
      const raw = readManifestCache()
      const ownKeyPrefix = `${CHAR}::${ownPrefix}`
      for (const [key, e] of Object.entries(raw?.entries || {})) {
        if (!key.startsWith(ownKeyPrefix)) continue
        const name = key.slice(`${CHAR}::`.length)
        if (!ownModNames.includes(name)) continue
        const id = (e as any)?.archiveId
        if (typeof id === 'string' && !baseline.allArchiveIds.has(id)) {
          add(id, 'manifest-baseline-diff')
        }
      }
    } catch {
      /* ignore */
    }
  }
  return found
}

// 产品 cloud:deleteRemoteArchive 只从远端 manifest 条目或 modDir 骨架读取 archiveId；
// wal:/stageMeta: 定位只能用于诊断/基线集合，不能触发 IPC 删除或冒称已清理。
function isIpcDeletableArchiveIdSource(source: string): boolean {
  return (
    source === 'archiveIds' ||
    source === 'manifest' ||
    source === 'manifest-baseline-diff' ||
    source.startsWith('meta:')
  )
}

function hasIpcDeletableArchiveIdEvidence(discovered: Map<string, string[]>): boolean {
  for (const sources of discovered.values()) {
    if (sources.some(isIpcDeletableArchiveIdSource)) return true
  }
  return false
}

function verifyTestRootManifestCleanup(
  ownPrefix: string,
  ownModNames: readonly string[],
  ownArchiveIds: Set<string>,
  baseline: BaselineManifestSnapshot | null,
  baselineRequired: boolean
): { issues: string[]; summary: string } {
  const issues: string[] = []
  let raw: any
  try {
    raw = readManifestCache()
  } catch (err) {
    return { issues: [`读取 manifest 缓存失败: ${String(err).slice(0, 200)}`], summary: '' }
  }
  const entriesRaw = raw?.entries
  if (!entriesRaw || typeof entriesRaw !== 'object') {
    return { issues: ['manifest 缓存 entries 非法'], summary: '' }
  }
  const allEntries: Record<string, { archiveId: string; deleted: boolean }> = {}
  for (const [key, e] of Object.entries(entriesRaw)) {
    const ee = e as any
    allEntries[key] = {
      archiveId: typeof ee?.archiveId === 'string' ? ee.archiveId : '',
      deleted: ee?.deleted === true
    }
  }
  const ownKeyPrefix = `${CHAR}::${ownPrefix}`
  const ownActive: string[] = []
  const ownTombstones: string[] = []
  const unknownOwn: string[] = []
  const nonOwn: Record<string, { archiveId: string; deleted: boolean }> = {}
  for (const [key, e] of Object.entries(allEntries)) {
    if (key.startsWith(ownKeyPrefix)) {
      const modName = key.slice(`${CHAR}::`.length)
      if (!ownModNames.includes(modName)) {
        unknownOwn.push(modName)
        continue
      }
      if (e.deleted) {
        ownTombstones.push(modName)
        if (!ownArchiveIds.has(e.archiveId)) {
          issues.push(`本轮墓碑 archiveId 不在本轮已定位集合: ${modName}`)
        }
      } else {
        ownActive.push(modName)
      }
    } else {
      nonOwn[key] = e
    }
  }
  if (unknownOwn.length > 0) {
    issues.push(`清理后发现未知本轮前缀 manifest 键: ${JSON.stringify(unknownOwn)}`)
  }
  // deleteRemoteArchive 只写软删除墓碑（deleted=true），产品不会物理移除 manifest 键；
  // 因此断言“本轮活跃键为 0 且本轮键全部是已定位本轮的墓碑”，而不是要求键彻底消失。
  if (ownActive.length > 0) {
    issues.push(`清理后仍有本轮活跃 manifest 键: ${JSON.stringify(ownActive)}`)
  }
  const activeNow = new Set<string>()
  for (const e of Object.values(allEntries)) {
    if (!e.deleted && e.archiveId) activeNow.add(e.archiveId)
  }
  const nonOwnHashNow = hashManifestEntries(nonOwn)
  const activeHashNow = hashIdSet(activeNow)
  const summary = `ownActive=${ownActive.length} ownTombstones=${ownTombstones.length} nonOwnEntries=${Object.keys(nonOwn).length} activeIds=${activeNow.size} entriesHash=${nonOwnHashNow} activeIdsHash=${activeHashNow}`
  if (baseline) {
    const baselineKeys = new Set(Object.keys(baseline.entries))
    const currentKeys = new Set(Object.keys(nonOwn))
    const addedKeys = [...currentKeys].filter((k) => !baselineKeys.has(k))
    const removedKeys = [...baselineKeys].filter((k) => !currentKeys.has(k))
    const changedKeys = [...currentKeys].filter(
      (k) =>
        baselineKeys.has(k) &&
        (nonOwn[k].archiveId !== baseline.entries[k].archiveId ||
          nonOwn[k].deleted !== baseline.entries[k].deleted)
    )
    if (addedKeys.length > 0 || removedKeys.length > 0 || changedKeys.length > 0 || nonOwnHashNow !== baseline.hash) {
      issues.push(
        `非本轮 manifest 条目与基线不一致: added=${addedKeys.length} removed=${removedKeys.length} changed=${changedKeys.length} baselineEntries=${baselineKeys.size} currentEntries=${currentKeys.size} baselineHash=${baseline.hash} currentHash=${nonOwnHashNow}`
      )
    }
    const addedIds = [...activeNow].filter((id) => !baseline.activeArchiveIds.has(id))
    const missingIds = [...baseline.activeArchiveIds].filter((id) => !activeNow.has(id))
    if (addedIds.length > 0 || missingIds.length > 0 || activeHashNow !== baseline.activeHash) {
      issues.push(
        `活跃 archiveId 集合未回到基线: baselineCount=${baseline.activeArchiveIds.size} currentCount=${activeNow.size} added=${addedIds.length} missing=${missingIds.length} baselineHash=${baseline.activeHash} currentHash=${activeHashNow}`
      )
    }
    for (const id of ownArchiveIds) {
      if (baseline.allArchiveIds.has(id)) {
        issues.push(`本轮自有 archiveId 与基线既有 archiveId 冲突: idHash=${sha256Text(id).slice(0, 16)}`)
      }
    }
  } else if (baselineRequired) {
    issues.push('测试根 manifest 基线 archiveId 集合未捕获，无法校验非本轮条目/活跃 archiveId 集合回归')
  }
  return { issues, summary }
}

async function readRemoteBasePathViaIpc(
  win: Page
): Promise<{ ok: boolean; remoteBasePath?: string; error?: string }> {
  try {
    const r = await win.evaluate(async () => {
      const cfg = await (window as any).lz.getConfig()
      const ca = cfg?.cloudArchive || {}
      return { remoteBasePath: ca.remoteBasePath }
    })
    if (typeof r?.remoteBasePath !== 'string') return { ok: false, error: 'remoteBasePath 非字符串' }
    return { ok: true, remoteBasePath: r.remoteBasePath }
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err).slice(0, 200) }
  }
}

async function confirmTestRootBeforeOwnRemoteCleanup(
  win: Page,
  tag: string,
  cleanupIssues: string[]
): Promise<boolean> {
  const guard = await readRemoteBasePathViaIpc(win)
  log(
    `[root-guard] ${tag} 回读 remoteBasePath=${guard.ok ? guard.remoteBasePath : `(失败: ${guard.error})`}`
  )
  if (!guard.ok || guard.remoteBasePath !== NEW_REMOTE_BASE) {
    const detail = guard.ok ? `当前=${String(guard.remoteBasePath)}` : `回读失败=${guard.error}`
    const msg = `${tag} 远端清理前重新确认 remoteBasePath 非专用测试根 ${NEW_REMOTE_BASE}，立即停止清理: ${detail}`
    cleanupIssues.push(msg)
    log(`[root-guard] ${msg}`)
    return false
  }
  return true
}

async function deleteOwnRemoteArchiveViaIpc(
  win: Page,
  modName: string,
  deleteLocalSkeleton: boolean
): Promise<{
  ok: boolean
  code?: string
  data?: { deleted?: boolean; manifestEntryFound?: boolean; localDeleted?: boolean }
}> {
  return win.evaluate(
    async ({ modId, del }) => {
      const rr = await (window as any).lz.cloud.deleteRemoteArchive({
        gameId: 'zzz',
        modId,
        deleteLocalSkeleton: del
      })
      if (!rr?.ok) return { ok: false, code: rr?.code }
      return {
        ok: true,
        data: {
          deleted: rr.data?.deleted === true,
          manifestEntryFound: rr.data?.manifestEntryFound === true,
          localDeleted: rr.data?.localDeleted
        }
      }
    },
    { modId: `${CHAR}::${modName}`, del: deleteLocalSkeleton }
  )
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
          log(`[${tag}] task=${taskId} phase=${t.phase}${t.errorCode ? ` errorCode=${t.errorCode}` : ''}${t.errorMessage ? ` errorMessage=${t.errorMessage}` : ''}`)
          lastPhase = t.phase
        }
        if (['completed', 'failed', 'cancelled'].includes(t.phase)) return t
      }
    }
    await sleep(300)
  }
  throw new Error(`等待云任务终态超时（${timeoutMs}ms）taskId=${taskId}`)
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

interface StrategyModalInfo {
  text: string
}

async function openPresetStrategyModal(
  win: Page,
  presetName: string
): Promise<{ dialog: ReturnType<Page['getByRole']>; info: StrategyModalInfo }> {
  await win.getByRole('tab', { name: '方案预设', exact: true }).click()
  const heading = win.getByRole('heading', { name: presetName, exact: true })
  await expect(heading).toBeVisible({ timeout: 20_000 })
  const card = heading.locator('xpath=ancestor::div[.//button[normalize-space(.)="一键应用"]][1]')
  const applyBtn = card.getByRole('button', { name: '一键应用', exact: true })
  await expect(applyBtn).toBeVisible({ timeout: 20_000 })
  await expect(applyBtn).toBeEnabled()
  await applyBtn.click()
  const dialog = win.getByRole('dialog', { name: '存在已归档的 Mod' })
  await expect(dialog).toBeVisible({ timeout: 15_000 })
  const text = normalize(await dialog.innerText())
  log(`[G6] 策略弹窗原文（preset=${presetName}）: ${text}`)
  log(`[G6] 策略弹窗初始选中 tab: ${JSON.stringify(
    await dialog.locator('[role="tab"]').evaluateAll((els) =>
      els.map((el) => ({ label: el.textContent?.trim(), selected: el.getAttribute('aria-selected') }))
    )
  )}`)
  expect(text).toContain(
    `方案「${presetName}」中有 1 个 Mod 已归档至云端，本地仅剩骨架，直接启用会是空壳。`
  )
  expect(text).toContain('跳过已归档 Mod')
  expect(text).toContain('先从云端恢复再应用')
  const skipTab = dialog.locator('[role="tab"]').filter({ hasText: '跳过已归档 Mod' })
  const restoreTab = dialog.locator('[role="tab"]').filter({ hasText: '先从云端恢复再应用' })
  expect(await skipTab.count(), '跳过 tab 应唯一').toBe(1)
  expect(await restoreTab.count(), '恢复优先 tab 应唯一').toBe(1)
  expect(await skipTab.getAttribute('aria-selected'), '策略弹窗应默认选中跳过').toBe('true')
  expect(text).toContain('这些 Mod 会保持归档状态，本次应用不会改动它们。')
  return { dialog, info: { text } }
}

async function chooseStrategyAndCapture(win: Page, dialog: any, strategy: 'skip' | 'restore-first'): Promise<string> {
  if (strategy === 'restore-first') {
    const restoreTab = dialog.locator('[role="tab"]').filter({ hasText: '先从云端恢复再应用' })
    await restoreTab.click()
    await expect(restoreTab).toHaveAttribute('aria-selected', 'true', { timeout: 5000 })
    await expect(dialog).toContainText('将逐个从云端恢复这些 Mod，再按方案应用；恢复失败的项会单独提示，其余 Mod 仍会照常应用。', {
      timeout: 5000
    })
    log(`[G6] 选中恢复优先后弹窗原文: ${normalize(await dialog.innerText())}`)
  } else {
    const skipTab = dialog.locator('[role="tab"]').filter({ hasText: '跳过已归档 Mod' })
    await expect(skipTab).toHaveAttribute('aria-selected', 'true')
  }
  return normalize(await dialog.innerText())
}

async function openFolderInExplorerFromBanner(win: Page, row: any, backupDir: string, tag: string): Promise<void> {
  const base = path.join(EVIDENCE_DIR, `m5gui2-${tag}`)
  const inspectOut = `${base}-inspect.json`
  const closeOut = `${base}-close.json`
  const checkOut = `${base}-check.json`
  const inspectPs1 = `${base}-inspect.ps1`
  const closePs1 = `${base}-close.ps1`
  const checkPs1 = `${base}-check.ps1`

  const psHeader = `
$ErrorActionPreference = 'Stop'
$target = @'
${backupDir}
'@
function Norm([string]$p) {
  if (-not $p) { return '' }
  return $p.Replace('/','\\').TrimEnd('\\').ToLowerInvariant()
}
function GetWinPath($w) {
  # Explorer 窗口的 FullName 是 Explorer.EXE，真实目录在 Document.Folder.Self.Path
  try { $p = [string]$w.Document.Folder.Self.Path; if ($p) { return $p } } catch {}
  return ''
}
$tn = Norm $target
$shell = New-Object -ComObject Shell.Application
$wins = @($shell.Windows())
$matched = $null
$matchHwnd = 0
foreach ($w in $wins) {
  $fu = GetWinPath $w
  $lu = $null; $hw = 0
  try { $lu = [string]$w.LocationURL } catch {}
  try { $hw = [int64]$w.HWND } catch {}
  if ($fu -and ((Norm $fu) -eq $tn)) { $matched = $w; $matchHwnd = $hw; $matchFolderPath = $fu; $matchLocationURL = $lu }
}
`
  const inspectBody = `
$res = [ordered]@{
  matched = ($null -ne $matched)
  windowCount = $wins.Count
  folderPath = if ($null -ne $matched) { $matchFolderPath } else { $null }
  locationURL = if ($null -ne $matched) { $matchLocationURL } else { $null }
}
$res | ConvertTo-Json -Depth 4 | Out-File -FilePath '${inspectOut.replace(/'/g, "''")}' -Encoding UTF8
`
  const checkBody = `
$res = [ordered]@{
  matched = ($null -ne $matched)
  windowCount = $wins.Count
  folderPath = if ($null -ne $matched) { $matchFolderPath } else { $null }
  locationURL = if ($null -ne $matched) { $matchLocationURL } else { $null }
}
$res | ConvertTo-Json -Depth 4 | Out-File -FilePath '${checkOut.replace(/'/g, "''")}' -Encoding UTF8
`
  fs.writeFileSync(inspectPs1, '﻿' + psHeader + inspectBody, 'utf8')
  fs.writeFileSync(checkPs1, '﻿' + psHeader + checkBody, 'utf8')
  fs.writeFileSync(
    closePs1,
    '﻿' +
      psHeader +
      `
$res = [ordered]@{
  matched = ($null -ne $matched)
  windowCount = $wins.Count
  folderPath = if ($null -ne $matched) { $matchFolderPath } else { $null }
  locationURL = if ($null -ne $matched) { $matchLocationURL } else { $null }
  hwnd = $matchHwnd
  closeMethod = $null
  closeError = $null
}
if ($null -ne $matched) {
  try { $matched.Quit(); $res.closeMethod = 'Quit' }
  catch {
    $res.closeError = [string]$_.Exception.Message
    try {
      Add-Type -Namespace M5GuiNative -Name Win -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);'
      if ($matchHwnd -ne 0) {
        [void][M5GuiNative.Win]::PostMessage([IntPtr]$matchHwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
        $res.closeMethod = 'WM_CLOSE'
      }
    } catch { $res.closeError = $res.closeError + ' | ' + [string]$_.Exception.Message }
  }
  Start-Sleep -Milliseconds 1000
}
$res | ConvertTo-Json -Depth 4 | Out-File -FilePath '${closeOut.replace(/'/g, "''")}' -Encoding UTF8
`,
    'utf8'
  )

  const runPs = (file: string, tag2: string): void => {
    try {
      execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], {
        windowsHide: true,
        timeout: 30_000,
        encoding: 'utf8'
      })
    } catch (err: any) {
      log(`[G9:explorer:${tag2}] powershell 执行异常: ${String(err?.message || err).slice(0, 500)}`)
      throw err
    }
  }
  const readOut = (file: string): any =>
    JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''))

  // 点击前只读枚举，记录既有 Explorer 窗口数量（不打印其它窗口路径），不触碰用户已有窗口
  runPs(inspectPs1, 'inspect-before')
  const before = readOut(inspectOut)
  log(`[G9:explorer:before] 点击前只读枚举: ${JSON.stringify(before)}`)
  expect(before.matched, '点击前不应已有指向 backupDir 的窗口').toBe(false)

  // 观测用：若渲染层 bridge 可写，则包裹 openModFolder 记录入参与返回值，不改变其行为
  let wrapRes: any
  try {
    wrapRes = await win.evaluate(() => {
      const lz = (window as any).lz
      const desc = lz ? Object.getOwnPropertyDescriptor(lz, 'openModFolder') : undefined
      const info = {
        hasOpen: typeof lz?.openModFolder,
        frozen: lz ? Object.isFrozen(lz) : null,
        extensible: lz ? Object.isExtensible(lz) : null,
        writable: desc ? Boolean(desc.writable) : null,
        configurable: desc ? Boolean(desc.configurable) : null
      }
      if (!lz || typeof lz.openModFolder !== 'function') return { ...info, wrapped: false }
      if (Object.isFrozen(lz) || (desc && desc.writable === false && desc.configurable === false)) {
        return { ...info, wrapped: false }
      }
      const orig = lz.openModFolder.bind(lz)
      ;(window as any).__m5guiOpenCalls = []
      try {
        lz.openModFolder = async (p: string) => {
          try {
            const r = await orig(p)
            ;(window as any).__m5guiOpenCalls.push({ p, r, threw: null, t: Date.now() })
            return r
          } catch (err: any) {
            ;(window as any).__m5guiOpenCalls.push({ p, r: null, threw: err?.message || String(err), t: Date.now() })
            throw err
          }
        }
        return { ...info, wrapped: true }
      } catch (err: any) {
        return { ...info, wrapped: false, wrapError: err?.message || String(err) }
      }
    })
  } catch (err: any) {
    wrapRes = { wrapped: false, evalError: err?.message || String(err) }
  }
  log(`[G9:openFolder] openModFolder 观测包裹: ${JSON.stringify(wrapRes)}`)

  log('[G9:openFolder] 点击「打开目录」，等待目标 Explorer 窗口出现并核实位置')
  await row.getByRole('button', { name: '打开目录', exact: true }).click()

  let inspect: any = before
  let lastToastKey = ''
  let sawFailureToast = false
  const pollStart = Date.now()
  while (Date.now() - pollStart < 20_000) {
    await sleep(400)
    const toasts = await toastTexts(win).catch(() => [])
    const key = JSON.stringify(toasts)
    if (key !== lastToastKey) {
      log(`[G9:openFolder] 点击后 toast: ${key}`)
      lastToastKey = key
    }
    if (toasts.some((t) => t.includes('打开目录失败') || t.includes('打开目录异常'))) {
      sawFailureToast = true
      break
    }
    runPs(inspectPs1, 'inspect-poll')
    inspect = readOut(inspectOut)
    if (inspect.matched) break
  }
  let calls: any = null
  try {
    calls = await win.evaluate(() => (window as any).__m5guiOpenCalls ?? null)
  } catch {
    calls = null
  }
  log(
    `[G9:explorer:inspect] 只读枚举结果: ${JSON.stringify(inspect)}；openModFolder 调用记录: ${JSON.stringify(calls)}；耗时ms=${Date.now() - pollStart}`
  )
  expect(sawFailureToast, '点击「打开目录」不应出现失败 toast').toBe(false)
  expect(inspect.matched, '打开目录后应存在指向 backupDir 的资源管理器窗口').toBe(true)
  const normBackup = backupDir.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  expect(
    String(inspect.folderPath || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase(),
    '打开的资源管理器窗口目录应为 backupDir'
  ).toBe(normBackup)
  let urlPath = ''
  try {
    urlPath = decodeURIComponent(String(inspect.locationURL || ''))
      .replace(/^file:\/\/\//i, '')
      .replace(/\//g, '\\')
      .toLowerCase()
  } catch {
    urlPath = ''
  }
  expect(urlPath, '资源管理器窗口 LocationURL 应指向 backupDir').toBe(normBackup)

  // 只关闭与目标 backupDir 精确匹配的那一个窗口（Quit，失败回退 WM_CLOSE）
  runPs(closePs1, 'close')
  const closeRes = readOut(closeOut)
  log(`[G9:explorer:close] 定向关闭结果: ${JSON.stringify(closeRes)}`)
  expect(closeRes.matched, '关闭前仍应匹配该 backupDir 窗口').toBe(true)
  expect(closeRes.closeMethod, '应通过 Quit 或 WM_CLOSE 仅关闭目标窗口').toBeTruthy()

  await sleep(1200)
  runPs(checkPs1, 'check')
  const check = readOut(checkOut)
  log(`[G9:explorer:check] 关闭后枚举结果: ${JSON.stringify(check)}`)
  expect(check.matched, '定向关闭后目标 backupDir 的资源管理器窗口应消失').toBe(false)
  // 只允许关闭本次为目标 backupDir 打开的那一个窗口：其余既有窗口数量必须原样保留
  expect(check.windowCount, '定向关闭不得误关点击前已存在的其它资源管理器窗口').toBe(before.windowCount)
}

function writeSyntheticMod(modName: string, opts?: { fakeArchived?: boolean; archiveId?: string; fingerprint?: string }): string {
  const dir = path.join(CHAR_DIR, `DISABLED_${modName}`)
  fs.mkdirSync(dir, { recursive: true })
  const iso = new Date().toISOString()
  if (opts?.fakeArchived) {
    const meta = {
      name: modName,
      author: 'M5GUI Test Fixture',
      version: '1.0.0',
      description: `M5GUI synthetic archived-fake skeleton ${modName}`,
      createdAt: iso,
      updatedAt: iso,
      cloudArchive: {
        schemaVersion: 1,
        status: 'archived',
        archiveId: opts.archiveId || `missing_m5gui_${Date.now().toString(36)}`,
        archiveSha256: 'A'.repeat(64),
        archiveSize: 12345,
        unpackedSize: 23456,
        unpackedFileCount: 3,
        contentFingerprint: 'B'.repeat(64),
        archivedAt: iso,
        metaUpdatedAt: iso,
        metaDirty: false
      }
    }
    fs.writeFileSync(path.join(dir, 'mod.json'), JSON.stringify(meta, null, 2), 'utf8')
    return dir
  }
  fs.writeFileSync(
    path.join(dir, 'mod.ini'),
    `; M5GUI synthetic fixture ${modName}\n[Constants]\nname = ${modName}\n`,
    'utf8'
  )
  fs.writeFileSync(path.join(dir, 'texture.dds'), crypto.randomBytes(8192))
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'sub', 'data.bin'), crypto.randomBytes(4096))
  const meta = {
    name: modName,
    author: 'M5GUI Test Fixture',
    version: '1.0.0',
    description: `M5GUI synthetic mod ${modName}`,
    createdAt: iso,
    updatedAt: iso
  }
  fs.writeFileSync(path.join(dir, 'mod.json'), JSON.stringify(meta, null, 2), 'utf8')
  return dir
}

// 与产品 cloud-wal.ts 的 buildSiblingPaths 同规则：stage/backup 必须由同一父目录 + 事务 txId 精确派生。
function walSiblingPaths(parentDir: string, txId: string): { stageDir: string; backupDir: string } {
  return {
    stageDir: path.join(parentDir, `.__lzt_stage_${txId}`),
    backupDir: path.join(parentDir, `.__lzt_bak_${txId}`)
  }
}

// 只匹配本轮自有 txId 的 WAL 及派生文件（含应用隔离损坏 WAL 的 .corrupt / .corrupt.<n>），
// 不做宽泛子串删除，避免误删他人或真实 WAL。
function isOwnWalArtifactName(name: string, ownTxIds: ReadonlySet<string>): boolean {
  for (const id of ownTxIds) {
    if (!isValidArchiveId(id)) continue
    const base = `tx-${id}.json`
    if (name === base || name === `${base}.tmp` || name === `${base}.corrupt`) return true
    if (name.startsWith(`${base}.corrupt.`) && /^\d+$/.test(name.slice(`${base}.corrupt.`.length))) {
      return true
    }
  }
  return false
}

function writeWalFixture(input: {
  txId: string
  type: 'archive' | 'restore'
  modKey: string
  modDir: string
  stageDir: string
  backupDir: string
  archiveId: string
  lastError: string
}): string {
  // 夹具写入前先自检：兄弟目录必须按本事务 txId 精确绑定，不能沿用 Mod 名短 ID。
  const expectedSibling = walSiblingPaths(path.dirname(path.resolve(input.modDir)), input.txId)
  const samePath = (a: string, b: string) =>
    path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
  if (!samePath(input.stageDir, expectedSibling.stageDir) || !samePath(input.backupDir, expectedSibling.backupDir)) {
    throw new Error(
      `WAL 夹具 stageDir/backupDir 未按 txId 精确绑定: txId=${input.txId} stageDir=${input.stageDir} backupDir=${input.backupDir}`
    )
  }
  const iso = new Date().toISOString()
  const tx = {
    schemaVersion: 1,
    txId: input.txId,
    type: input.type,
    phase: 'needs_manual_recovery',
    gameId: GAME_ID,
    modKey: input.modKey,
    modDir: input.modDir,
    stageDir: input.stageDir,
    backupDir: input.backupDir,
    archiveId: input.archiveId,
    archiveSha256: 'C'.repeat(64),
    archiveSize: 4096,
    unpackedSize: 4321,
    unpackedFileCount: 2,
    contentFingerprint: 'D'.repeat(64),
    manifestCommitted: false,
    createdAt: iso,
    updatedAt: iso,
    lastError: input.lastError
  }
  const file = path.join(WAL_DIR, `tx-${input.txId}.json`)
  fs.writeFileSync(file, JSON.stringify(tx, null, 2), 'utf8')
  return file
}

test('M5GUI2 G6/G9/G10/G11 云端冷归档剩余 GUI 门禁（真机）', async () => {
  test.setTimeout(1_200_000)
  const runTag = `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`
  const prefix = `M5GUI_${runTag}_`
  const names = {
    g6ok: `${prefix}G6OK`,
    g6fail: `${prefix}G6FAIL`,
    g10local: `${prefix}G10LOCAL`,
    g10both: `${prefix}G10BOTH`,
    g11ok: `${prefix}G11OK`,
    g11fail: `${prefix}G11FAIL`,
    g10trash: `${prefix}G10TRASH`,
    g9retry: `${prefix}G9RETRY`,
    g9dismiss: `${prefix}G9DISMISS`
  }
  const archiveNames = [names.g6ok, names.g10local, names.g10both, names.g11ok, names.g11fail]
  const presetNames = {
    skip: `${prefix}G6_SKIP`,
    fail: `${prefix}G6_FAIL`,
    restore: `${prefix}G6_RESTORE`
  }
  const presetIds = {
    skip: crypto.randomUUID(),
    fail: crypto.randomUUID(),
    restore: crypto.randomUUID()
  }
  const backupRoot = path.join(EVIDENCE_DIR, `m5gui2-backup-${runTag}`)

  logPath = path.join(EVIDENCE_DIR, 'evidence-m5gui2.log')
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true })
  fs.writeFileSync(logPath, '', 'utf8')

  const ownTaskIds: string[] = []
  // G9 两条 WAL 的 stageDir/backupDir 必须绑定各自实际 txId（产品 assertSiblingPair 精确校验），
  // 不能再从 Mod 名短 ID 派生路径，否则启动恢复会把夹具 WAL 当作不合规文件隔离成 .corrupt。
  const g9TxIds = {
    retry: `${prefix}G9RETRY_TX`,
    dismiss: `${prefix}G9DISMISS_TX`
  } as const
  const ownWalTxIds = [g9TxIds.retry, g9TxIds.dismiss]
  const g9Paths: Record<string, { modDir: string; stageDir: string; backupDir: string }> = {
    retry: {
      modDir: path.join(CHAR_DIR, names.g9retry),
      ...walSiblingPaths(CHAR_DIR, g9TxIds.retry)
    },
    dismiss: {
      modDir: path.join(CHAR_DIR, names.g9dismiss),
      ...walSiblingPaths(CHAR_DIR, g9TxIds.dismiss)
    }
  }
  const ownDirs = new Set<string>([
    ...Object.values(names).map((n) => path.join(CHAR_DIR, `DISABLED_${n}`)),
    ...Object.values(names).map((n) => path.join(CHAR_DIR, n)),
    g9Paths.retry.modDir,
    g9Paths.retry.stageDir,
    g9Paths.retry.backupDir,
    g9Paths.dismiss.modDir,
    g9Paths.dismiss.stageDir,
    g9Paths.dismiss.backupDir
  ])
  const remoteDeletedNames = new Set<string>()
  const archiveIds: Record<string, string> = {}
  const ownArchiveIdSet = new Set<string>()
  const ownArchiveTaskIds = new Set<string>()
  const cleanupIssues: string[] = []
  let baselineManifest: BaselineManifestSnapshot | null = null
  let baselinePreExistingNote = ''
  let archiveAttempted = false

  let app: ElectronApplication | null = null
  let win: Page | null = null
  let failure: unknown = null
  let originalCfg: SafeConfig | null = null
  let configRestoredViaIpc = false
  // 只有确认 IPC 回读已指向专用测试根后才允许 finally 发远端清理；否则可能误写原始根（run6 事故）
  let testRootPatchConfirmed = false
  // 用户本机运行 Endfield.exe 时，真实切到该游戏前台会走 auto-focus 合法切走 activeGameId；
  // 测试期间经受支持的 config:updateGame(hidden) 临时把非 zzz 游戏移出焦点匹配，finally 恢复原值。
  let origGameHidden: Record<string, boolean | null> | null = null
  let origDiskGameHidden: Record<string, boolean | null> | null = null
  let origDiskHiddenReadError = ''
  let ownAppExitConfirmed = false
  let baselineScanCount: number | null = null
  let baselineOrphanCount: number | null = null
  let origPresetsRaw: Buffer | null = null
  let origPresetsExisted = false
  let origPresetsBakRaw: Buffer | null = null
  let origPresetsBakExisted = false
  let origPresetsSha = ''
  let origPresetsBakSha = ''
  let origCacheSnap: Snapshot = {}
  let cacheBackupDir = ''
  let presetsBackupDir = ''
  let realModHashesBefore: Record<string, { file: string; sha: string; size: number }> = {}
  let realEnabledBefore: string[] = []
  let presetsFixtureWritten = false
  let cacheSnapshotTaken = false
  const preExistingWalFiles: string[] = []

  try {
    log(`================ M5GUI2 开始 runTag=${runTag} ================`)
    log(`worktree=${WORKTREE}`)
    log(`证据目录=${EVIDENCE_DIR} 内部日志=${logPath}`)

    // ================= 步骤 0：环境只读检查 + 备份 =================
    const electronList = tasklist('electron.exe')
    log(`[前置] tasklist electron.exe:\n${electronList.trim()}`)
    expect(isProcessAbsent(electronList, 'electron.exe'), '启动前不应有 electron 残留进程').toBe(true)

    const gitHead = execSync('git rev-parse HEAD', { cwd: WORKTREE, encoding: 'utf8' }).trim()
    const gitStatusBefore = execSync('git status --short', { cwd: WORKTREE, encoding: 'utf8' }).trim()
    const mainEntry = path.join(WORKTREE, 'dist', 'main', 'index.cjs')
    const electronExe = path.join(WORKTREE, 'node_modules', 'electron', 'dist', 'electron.exe')
    expect(gitHead.startsWith(EXPECTED_HEAD), `worktree HEAD 应以 ${EXPECTED_HEAD} 开头`).toBe(true)
    expect(gitStatusBefore, '测试前 worktree 必须干净').toBe('')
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

    // 当前真实已启用 Mod 列表（用于写入测试预设的 mods，避免 replace 模式停用真实 Mod）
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
    log(`[前置] 当前真实已启用 Mod: ${JSON.stringify(enabledReal.map((r) => `${r.characterName}::${r.modName}`))}`)
    expect(enabledReal.length, '当前应能读到真实已启用 Mod').toBeGreaterThan(0)
    realEnabledBefore = enabledReal.map((r) => `${r.characterName}::${r.modName}`)

    // 备份 presets.json / .bak
    fs.mkdirSync(backupRoot, { recursive: true })
    origPresetsExisted = fs.existsSync(PRESETS_PATH)
    if (origPresetsExisted) {
      origPresetsRaw = fs.readFileSync(PRESETS_PATH)
      origPresetsSha = sha256File(PRESETS_PATH)
      presetsBackupDir = path.join(backupRoot, 'presets')
      fs.mkdirSync(presetsBackupDir, { recursive: true })
      fs.copyFileSync(PRESETS_PATH, path.join(presetsBackupDir, 'presets.json'))
    }
    origPresetsBakExisted = fs.existsSync(`${PRESETS_PATH}.bak`)
    if (origPresetsBakExisted) {
      origPresetsBakRaw = fs.readFileSync(`${PRESETS_PATH}.bak`)
      origPresetsBakSha = sha256File(`${PRESETS_PATH}.bak`)
      fs.mkdirSync(presetsBackupDir, { recursive: true })
      fs.copyFileSync(`${PRESETS_PATH}.bak`, path.join(presetsBackupDir, 'presets.json.bak'))
    }
    log(
      `[备份] presets.json 存在=${origPresetsExisted} sha=${origPresetsSha}；presets.json.bak 存在=${origPresetsBakExisted} sha=${origPresetsBakSha}`
    )
    expect(origPresetsExisted, '真实 presets.json 应存在').toBe(true)

    // 备份 cloud-cache 目录
    if (fs.existsSync(CLOUD_CACHE_DIR)) {
      cacheBackupDir = path.join(backupRoot, 'cloud-cache')
      fs.cpSync(CLOUD_CACHE_DIR, cacheBackupDir, { recursive: true, preserveTimestamps: true })
      origCacheSnap = snapshotDir(CLOUD_CACHE_DIR)
      cacheSnapshotTaken = true
      log(
        `[备份] cloud-cache 快照文件数=${Object.keys(origCacheSnap).length} manifestSha=${fs.existsSync(MANIFEST_CACHE_PATH) ? sha256File(MANIFEST_CACHE_PATH) : '(无)'}`
      )
    } else {
      log('[备份] cloud-cache 目录不存在')
    }

    // cloud-wal 目录已有文件（记录，绝不触碰非本次前缀文件）
    fs.mkdirSync(WAL_DIR, { recursive: true })
    for (const f of fs.readdirSync(WAL_DIR)) preExistingWalFiles.push(f)
    log(`[前置] cloud-wal 现有文件: ${JSON.stringify(preExistingWalFiles)}`)
    for (const f of preExistingWalFiles) {
      expect(f.includes(runTag), 'cloud-wal 不应有他人/历史 WAL 事务干扰本次门禁').toBe(false)
    }

    // 旧 cloud-cache 里真实条目只读摘要
    if (fs.existsSync(MANIFEST_CACHE_PATH)) {
      const oldManifest = readManifestCache()
      log(
        `[前置] 测试前 manifest 缓存 revision=${oldManifest.revision} entries=${Object.keys(oldManifest.entries || {}).length} keys=${JSON.stringify(Object.keys(oldManifest.entries || {}))}`
      )
    }

    // ================= 步骤 1：写入 fixture（合成 Mod / WAL / 测试预设） =================
    log(`[fixture] 合成 Mod 名称: ${JSON.stringify(names)}`)

    // G6 用：真实归档成功项（先建完整本地文件，稍后通过应用真实归档）+ 恢复必失败骨架
    writeSyntheticMod(names.g6ok)
    const g6failDir = writeSyntheticMod(names.g6fail, {
      fakeArchived: true,
      archiveId: `missing_m5gui_${runTag}`
    })
    for (const n of [names.g10local, names.g10both, names.g11ok, names.g11fail]) {
      writeSyntheticMod(n)
    }
    // 仅用于直接核对 mods:delete 的 recycled 返回值：不参与任何远端上传/清单计数
    writeSyntheticMod(names.g10trash, {
      fakeArchived: true,
      archiveId: `trash_probe_${runTag}`
    })
    const preArchiveSnapshots: Record<string, Snapshot> = {}
    for (const n of archiveNames) {
      const dir = path.join(CHAR_DIR, `DISABLED_${n}`)
      preArchiveSnapshots[n] = snapshotDir(dir)
      log(`[fixture] 预归档快照 ${n}: ${Object.keys(preArchiveSnapshots[n]).length} 文件 sha=${snapshotKey(preArchiveSnapshots[n]).slice(0, 24)}…`)
    }
    log(`[fixture] 假归档失败骨架已创建: ${g6failDir} cloudArchive=${JSON.stringify(readModJson(g6failDir)?.cloudArchive)}`)

    // G9 两个 WAL fixture：modDir 不存在、backupDir 存在含标记、stageDir 存在脏文件
    const retryMarker = `M5GUI fixture ${runTag} G9 retry backup marker ${crypto.randomUUID()}`
    const dismissMarker = `M5GUI fixture ${runTag} G9 dismiss backup marker ${crypto.randomUUID()}`
    for (const [key, marker] of [
      ['retry', retryMarker],
      ['dismiss', dismissMarker]
    ] as const) {
      const p = g9Paths[key]
      expect(fs.existsSync(p.modDir), `G9 ${key} modDir 启动前不应存在`).toBe(false)
      fs.rmSync(p.backupDir, { recursive: true, force: true })
      fs.rmSync(p.stageDir, { recursive: true, force: true })
      fs.mkdirSync(path.join(p.backupDir, 'nested'), { recursive: true })
      fs.writeFileSync(path.join(p.backupDir, 'M5GUI_MARKER.txt'), marker, 'utf8')
      fs.writeFileSync(
        path.join(p.backupDir, 'mod.json'),
        JSON.stringify(
          {
            name: key === 'retry' ? names.g9retry : names.g9dismiss,
            author: 'M5GUI Test Fixture',
            version: '1.0.0',
            markerTag: marker
          },
          null,
          2
        ),
        'utf8'
      )
      fs.writeFileSync(path.join(p.backupDir, 'nested', 'payload.txt'), `payload ${key} ${runTag}\n`, 'utf8')
      fs.mkdirSync(p.stageDir, { recursive: true })
      fs.writeFileSync(path.join(p.stageDir, 'stale_stage.txt'), `stale stage ${key} ${runTag}\n`, 'utf8')
    }
    const retryBackupSnap = snapshotDir(g9Paths.retry.backupDir)
    const retryLastError = `M5GUI_${runTag} 人工恢复演练：模拟恢复交换中断`
    const dismissLastError = `M5GUI_${runTag} 人工恢复演练：忽略分支保留备份`
    const retryWalFile = writeWalFixture({
      txId: ownWalTxIds[0],
      type: 'restore',
      modKey: `${CHAR}::${names.g9retry}`,
      modDir: g9Paths.retry.modDir,
      stageDir: g9Paths.retry.stageDir,
      backupDir: g9Paths.retry.backupDir,
      archiveId: `wal_m5gui_${runTag}_retry`,
      lastError: retryLastError
    })
    const dismissWalFile = writeWalFixture({
      txId: ownWalTxIds[1],
      type: 'archive',
      modKey: `${CHAR}::${names.g9dismiss}`,
      modDir: g9Paths.dismiss.modDir,
      stageDir: g9Paths.dismiss.stageDir,
      backupDir: g9Paths.dismiss.backupDir,
      archiveId: `wal_m5gui_${runTag}_dismiss`,
      lastError: dismissLastError
    })
    log(
      `[fixture] WAL 已写入: retry=${retryWalFile} phase=needs_manual_recovery modDir=${g9Paths.retry.modDir} backupDir=${g9Paths.retry.backupDir} stageDir=${g9Paths.retry.stageDir} lastError="${retryLastError}"`
    )
    log(
      `[fixture] WAL 已写入: dismiss=${dismissWalFile} phase=needs_manual_recovery modDir=${g9Paths.dismiss.modDir} backupDir=${g9Paths.dismiss.backupDir} stageDir=${g9Paths.dismiss.stageDir} lastError="${dismissLastError}"`
    )

    // 追加测试预设（保留原有预设与 activePresetId；测试结束逐字节恢复 presets.json）
    const presetsData = JSON.parse((origPresetsRaw as Buffer).toString('utf8'))
    expect(presetsData?.presetsByGame?.zzz, 'presets.json 应包含 zzz 游戏条目').toBeTruthy()
    const zzzEntry = presetsData.presetsByGame.zzz
    const originalActivePresetId = zzzEntry.activePresetId || null
    const existingPresetNames = (zzzEntry.presets || []).map((p: any) => p.name)
    const iso = new Date().toISOString()
    const makePreset = (id: string, name: string, modName: string) => ({
      id,
      name,
      description: 'M5GUI 真机门禁临时预设（测试结束恢复 presets.json）',
      mods: [...enabledReal, { characterName: CHAR, modName, enabled: true }],
      createdAt: iso,
      updatedAt: iso
    })
    presetsData.presetsByGame.zzz.presets = [
      ...(zzzEntry.presets || []),
      makePreset(presetIds.skip, presetNames.skip, names.g6ok),
      makePreset(presetIds.fail, presetNames.fail, names.g6fail),
      makePreset(presetIds.restore, presetNames.restore, names.g6ok)
    ]
    fs.writeFileSync(PRESETS_PATH, JSON.stringify(presetsData, null, 2), 'utf8')
    presetsFixtureWritten = true
    log(
      `[fixture] presets.json 追加 3 个临时预设（原 activePresetId=${originalActivePresetId} 原预设名=${JSON.stringify(existingPresetNames)}；测试预设=${JSON.stringify(presetNames)}）`
    )

    // ================= 步骤 2：启动 Electron =================
    // R15③：在启动应用与任何配置/激活变更之前，先只读记录磁盘初始 games[].hidden 原形。
    const diskHiddenBefore = readDiskGamesHidden()
    origDiskGameHidden = diskHiddenBefore.ok ? diskHiddenBefore.hidden : null
    if (!diskHiddenBefore.ok) {
      origDiskHiddenReadError = diskHiddenBefore.error || '未知错误'
      cleanupIssues.push(`读取初始磁盘 games[].hidden 失败: ${diskHiddenBefore.error}`)
    }
    log(
      `[launch] 启动前初始磁盘 config.json games[].hidden: ${JSON.stringify(diskHiddenBefore.hidden)} 读取成功=${diskHiddenBefore.ok}${diskHiddenBefore.error ? ` error=${diskHiddenBefore.error}` : ''}`
    )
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
    log(`[launch] 主窗口: url=${win.url()} title=${await win.title()}`)
    await expect(win.getByRole('tab', { name: '角色库', exact: true })).toBeVisible({ timeout: 20_000 })

    // R15③：在首次任何激活/配置变更前只读捕获 IPC games[].hidden（磁盘原形已在启动前记录）；
    // 不能用默认值补齐，缺失/非布尔记为 null；原缺失字段待应用退出后按磁盘原形删除恢复。
    origGameHidden = (await win.evaluate(async () => {
      const cfg = await (window as any).lz.getConfig()
      const games: any[] = Array.isArray(cfg?.games) ? cfg.games : []
      const hidden: Record<string, boolean | null> = {}
      for (const g of games) {
        if (!g || typeof g.id !== 'string') continue
        hidden[g.id] = typeof g.hidden === 'boolean' ? g.hidden : null
      }
      return hidden
    })) as Record<string, boolean | null>
    log(
      `[launch] 修改前原始 games[].hidden（IPC，首次激活/配置变更前）: ${JSON.stringify(origGameHidden)}；启动前磁盘 config.json: ${JSON.stringify(origDiskGameHidden)} 读取成功=${origDiskGameHidden !== null}${origDiskHiddenReadError ? ` error=${origDiskHiddenReadError}` : ''}`
    )
    expect(origGameHidden, '应在修改 hidden 前成功捕获 IPC 原值').not.toBeNull()
    expect(Object.keys(origGameHidden || {}).length, '应捕获到 games 的 hidden 原值').toBeGreaterThan(0)

    // Endfield.exe 运行时 game-focus 的 auto-switch 可能在启动瞬间把 activeGameId 持久化为 endfield；
    // 本门禁固定测 zzz，显式经 applyActiveGame 切回（与 U7 状态回位同一路径），finally 恢复为该原值。
    const activateRes = await win.evaluate(async () => (window as any).lz.setActiveGame('zzz'))
    log(`[launch] 显式 setActiveGame('zzz') 结果: ${JSON.stringify(activateRes)}`)
    expect(activateRes?.success, 'setActiveGame zzz 应成功').toBe(true)

    const isolation = await win.evaluate(async () => {
      const lz = (window as any).lz
      const cfg = await lz.getConfig()
      const games: any[] = Array.isArray(cfg?.games) ? cfg.games : []
      const changed: string[] = []
      const failed: string[] = []
      for (const g of games) {
        if (g.id === 'zzz' || g.hidden === true) continue
        try {
          const r = await lz.updateGameConfig(g.id, { hidden: true })
          if (r?.success === true) changed.push(g.id)
          else failed.push(g.id)
        } catch {
          failed.push(g.id)
        }
      }
      const sg = await lz.setActiveGame('zzz')
      const after = await lz.getConfig()
      return {
        changed,
        failed,
        setActive: sg?.success === true,
        activeGameId: after?.activeGameId,
        hiddenAfter: Object.fromEntries((after?.games || []).map((g: any) => [g.id, g.hidden === true]))
      }
    })
    log(
      `[launch] 焦点隔离（仅测试期间）: 临时隐藏=${JSON.stringify(isolation.changed)} 失败=${JSON.stringify(isolation.failed)} 隐藏后 activeGameId=${isolation.activeGameId}`
    )
    expect(isolation.failed, '临时隐藏非 zzz 游戏（隔离 auto-focus）应全部成功').toEqual([])
    expect(isolation.setActive, '隔离后 setActiveGame zzz 应成功').toBe(true)
    expect(isolation.activeGameId).toBe('zzz')
    for (const gid of isolation.changed) {
      expect(isolation.hiddenAfter[gid], `${gid} 应在测试期间被焦点隔离`).toBe(true)
    }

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
    expect(typeof cfg.pauseWhenGameRunning, '应捕获 pauseWhenGameRunning 原始布尔值（U7 回位后维护者原值为 true）').toBe('boolean')
    expect(String(cfg.webdavUrl || '').length, '真实配置应有 webdavUrl').toBeGreaterThan(0)

    // ================= G9：人工恢复横幅 =================
    log('================ G9 人工恢复横幅 开始 ================')
    const bannerText = win.getByText('云端恢复需要人工处理', { exact: true })
    await expect(bannerText.first()).toBeVisible({ timeout: 30_000 })
    await expect(bannerText, '横幅应显示本次两条人工恢复事务').toHaveCount(2, { timeout: 15_000 })
    const retryRow = win
      .getByText(`${CHAR}::${names.g9retry}`, { exact: true })
      .locator('xpath=ancestor::div[.//button[normalize-space(.)="忽略"]][1]')
    const dismissRow = win
      .getByText(`${CHAR}::${names.g9dismiss}`, { exact: true })
      .locator('xpath=ancestor::div[.//button[normalize-space(.)="忽略"]][1]')
    await expect(retryRow).toBeVisible({ timeout: 15_000 })
    await expect(dismissRow).toBeVisible({ timeout: 15_000 })
    const retryRowText = normalize(await retryRow.innerText())
    const dismissRowText = normalize(await dismissRow.innerText())
    log(`[G9] retry 行原文: ${retryRowText}`)
    log(`[G9] dismiss 行原文: ${dismissRowText}`)
    expect(retryRowText).toContain('云端恢复需要人工处理')
    expect(retryRowText).toContain(`${CHAR}::${names.g9retry}`)
    expect(retryRowText).toContain(retryLastError)
    expect(retryRowText).toContain('重试自动恢复')
    expect(retryRowText).toContain('打开目录')
    expect(retryRowText).toContain('忽略')
    expect(dismissRowText).toContain(`${CHAR}::${names.g9dismiss}`)
    expect(dismissRowText).toContain(dismissLastError)

    const qsAtStart = await getQueueState(win)
    expect(qsAtStart?.ok, 'getQueueState 应返回 ok').toBe(true)
    const manualAtStart = (qsAtStart.data.manualRecoveries as any[]).filter((m) =>
      ownWalTxIds.includes(m.txId)
    )
    log(`[G9] getQueueState.manualRecoveries（本次两条）: ${JSON.stringify(manualAtStart)}`)
    expect(manualAtStart.length).toBe(2)
    for (const id of ownWalTxIds) {
      const m = manualAtStart.find((x) => x.txId === id)
      expect(m, `manualRecoveries 应包含 ${id}`).toBeTruthy()
      expect(m.modKey).toMatch(new RegExp(`^${CHAR}::M5GUI_${runTag}_G9`))
    }
    await screenshotTo(win, 'm5gui2-g9-banner.png')

    // G9 子项：打开目录 → 只读核实 Explorer 窗口位置 → 仅关闭该窗口
    log('[G9:openFolder] 点击 retry 行「打开目录」，核实 Explorer 窗口并只关闭该窗口')
    await openFolderInExplorerFromBanner(win, retryRow, g9Paths.retry.backupDir, `${runTag}-g9`)

    // G9 子项：重试自动恢复
    log('[G9:retry] 点击「重试自动恢复」')
    await retryRow.getByRole('button', { name: '重试自动恢复', exact: true }).click()
    const retryToast = await waitForToast(win, '云端恢复已完成', 30_000)
    log(`[G9:retry] toast 原文: ${retryToast}`)
    expect(retryToast).toBe(normalize('云端恢复已完成 备份目录已还原为 Mod 目录'))
    await expect(win.getByText(`${CHAR}::${names.g9retry}`, { exact: true })).toHaveCount(0, {
      timeout: 15_000
    })
    await expect(bannerText, '重试成功后仅剩 dismiss 一条横幅').toHaveCount(1, { timeout: 15_000 })
    await screenshotTo(win, 'm5gui2-g9-after-retry.png')

    expect(fs.existsSync(g9Paths.retry.modDir), '重试后 modDir 应被原子恢复').toBe(true)
    expect(fs.existsSync(g9Paths.retry.backupDir), '重试后 backupDir 应不存在').toBe(false)
    expect(fs.existsSync(g9Paths.retry.stageDir), '重试后 stageDir 应被清理').toBe(false)
    expect(fs.existsSync(retryWalFile), '重试完成后 WAL 文件应被移除').toBe(false)
    const retryRestoredSnap = snapshotDir(g9Paths.retry.modDir)
    log(
      `[G9:retry] 恢复结果: modDir 存在=${fs.existsSync(g9Paths.retry.modDir)} backupDir 存在=${fs.existsSync(g9Paths.retry.backupDir)} stageDir 存在=${fs.existsSync(g9Paths.retry.stageDir)} WAL 存在=${fs.existsSync(retryWalFile)} 快照与备份逐字节一致=${sameSnapshot(retryRestoredSnap, retryBackupSnap)} 文件=${JSON.stringify(Object.keys(retryRestoredSnap))}`
    )
    expect(sameSnapshot(retryRestoredSnap, retryBackupSnap), '恢复后的 modDir 应与备份逐字节一致').toBe(true)
    expect(fs.readFileSync(path.join(g9Paths.retry.modDir, 'M5GUI_MARKER.txt'), 'utf8')).toBe(retryMarker)
    const retryRestoredMeta = readModJson(g9Paths.retry.modDir)
    expect(retryRestoredMeta?.markerTag).toBe(retryMarker)
    const qsAfterRetry = await getQueueState(win)
    expect(qsAfterRetry?.ok).toBe(true)
    const manualAfterRetry = qsAfterRetry.data.manualRecoveries as any[]
    log(
      `[G9:retry] 恢复后 manualRecoveries txIds=${JSON.stringify(manualAfterRetry.map((m) => m.txId))}`
    )
    expect(manualAfterRetry.some((m) => m.txId === ownWalTxIds[0])).toBe(false)
    expect(manualAfterRetry.some((m) => m.txId === ownWalTxIds[1])).toBe(true)

    // 还原后的 modDir 是本次自建 fixture（正常启用目录），验证完毕后立即移除，避免进入后续预设的当前启用集
    fs.rmSync(g9Paths.retry.modDir, { recursive: true, force: true })
    log(`[G9:retry] 已移除自身恢复出的 fixture 目录 ${g9Paths.retry.modDir} 存在=${fs.existsSync(g9Paths.retry.modDir)}`)

    // G9 子项：忽略（不误删备份）
    log('[G9:dismiss] 点击 dismiss 行「忽略」，确认横幅消失但备份/WAL 保留')
    const dismissWalPhaseBefore = JSON.parse(fs.readFileSync(dismissWalFile, 'utf8')).phase
    expect(dismissWalPhaseBefore).toBe('needs_manual_recovery')
    await dismissRow.getByRole('button', { name: '忽略', exact: true }).click()
    await expect(win.getByText(`${CHAR}::${names.g9dismiss}`, { exact: true })).toHaveCount(0, {
      timeout: 10_000
    })
    await expect(bannerText, '两条均处理后横幅应整体消失').toHaveCount(0, { timeout: 10_000 })
    await screenshotTo(win, 'm5gui2-g9-after-dismiss.png')
    const dismissWalAfter = JSON.parse(fs.readFileSync(dismissWalFile, 'utf8'))
    const dismissBackupExists = fs.existsSync(g9Paths.dismiss.backupDir)
    const dismissMarkerFile = path.join(g9Paths.dismiss.backupDir, 'M5GUI_MARKER.txt')
    log(
      `[G9:dismiss] 横幅数=${await bannerText.count()} dismiss backupDir 存在=${dismissBackupExists} marker 存在=${fs.existsSync(dismissMarkerFile)} marker 内容匹配=${fs.existsSync(dismissMarkerFile) ? fs.readFileSync(dismissMarkerFile, 'utf8') === dismissMarker : false} modDir 存在=${fs.existsSync(g9Paths.dismiss.modDir)} WAL 存在=${fs.existsSync(dismissWalFile)} WAL.phase=${dismissWalAfter.phase}`
    )
    expect(dismissBackupExists, '忽略后备份目录必须保留').toBe(true)
    expect(fs.existsSync(dismissMarkerFile), '忽略后备份里的标记文件必须保留').toBe(true)
    expect(fs.readFileSync(dismissMarkerFile, 'utf8')).toBe(dismissMarker)
    expect(fs.existsSync(g9Paths.dismiss.modDir), '忽略后不应自动还原 modDir').toBe(false)
    expect(fs.existsSync(dismissWalFile), '忽略仅影响本次展示，WAL 文件仍在').toBe(true)
    expect(dismissWalAfter.phase).toBe('needs_manual_recovery')
    expect(dismissWalAfter.txId).toBe(ownWalTxIds[1])

    // 清理 dismiss fixture（本次自建），避免后续云任务/状态受其干扰
    fs.rmSync(dismissWalFile, { force: true })
    fs.rmSync(g9Paths.dismiss.backupDir, { recursive: true, force: true })
    fs.rmSync(g9Paths.dismiss.stageDir, { recursive: true, force: true })
    log(`[G9:dismiss] 已清理自身 dismiss fixture: WAL=${!fs.existsSync(dismissWalFile)} backup=${!fs.existsSync(g9Paths.dismiss.backupDir)} stage=${!fs.existsSync(g9Paths.dismiss.stageDir)}`)
    log('================ G9 PASS ================')

    // ================= 切换远端根到专用测试根 =================
    log(`[config] 临时切换配置: remoteBasePath=${NEW_REMOTE_BASE} uploadLimitKBps=0 pauseWhenGameRunning=false（通过 config:updateApp IPC）`)
    const patchRes = await win.evaluate(
      async ({ base, limit }) => {
        const lz = (window as any).lz
        const res = await lz.updateAppConfig({
          cloudArchive: {
            remoteBasePath: base,
            uploadLimitKBps: limit,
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
            pauseWhenGameRunning: ca.pauseWhenGameRunning
          }
        }
      },
      { base: NEW_REMOTE_BASE, limit: 0 }
    )
    log(`[config] updateAppConfig 返回/回读: ${JSON.stringify(patchRes)}`)
    testRootPatchConfirmed = patchRes.readback.remoteBasePath === NEW_REMOTE_BASE
    expect(patchRes.success, 'config:updateApp 应返回 success').toBe(true)
    expect(patchRes.readback.remoteBasePath).toBe(NEW_REMOTE_BASE)
    expect(patchRes.readback.uploadLimitKBps).toBe(0)
    expect(patchRes.readback.pauseWhenGameRunning).toBe(false)

    // ================= 归档本次合成 Mod（fixture，真实上传到专用测试根） =================
    log('================ 归档 fixture 合成 Mod 开始 ================')
    const baselineScan = await scanOrphans(win)
    log(`[orphan] 归档前基线 dryRun: ${JSON.stringify(baselineScan)}`)
    const expectedOrphanBaseline = Number(baselineScan.orphanCount || 0)
    baselineScanCount = baselineScan.scannedCount
    baselineOrphanCount = expectedOrphanBaseline
    // 产品 CloudTaskState / cloud:progress 不暴露 archiveId，meta 到 staging、WAL 到 finalizing 才落盘；
    // 测试侧只按本轮唯一 M5GUI_<runTag>_ 前缀白名单记录自有 archiveId 与基线差集，
    // 上传后尚未落 WAL 即中断的未知 blob 无安全白名单可删，只能由基线集合/计数差异报告 cleanupIssue。
    log(
      '[archiveId] 产品任务态/进度事件不暴露 archiveId，孤儿扫描 IPC 也只返回计数不返回 blob archiveId；测试侧按本轮前缀白名单记录 WAL/meta/manifest 自有 archiveId，并以 manifest 活跃 archiveId 集合 + scannedCount/orphanCount 共同核对；未落盘前中断的未知 blob 无安全白名单可删，仅以基线差异报告 cleanupIssue'
    )

    for (const modName of archiveNames) {
      archiveAttempted = true
      const modId = `${CHAR}::${modName}`
      await archiveModViaIpc(win, modId, `archive:${modName}`, ownTaskIds)
      // 等待骨架落盘
      await pollUntil(
        () => {
          const dir = path.join(CHAR_DIR, `DISABLED_${modName}`)
          const j = readModJson(dir)
          return j?.cloudArchive?.status === 'archived' ? j : null
        },
        (v) => v !== null,
        15_000,
        `等待 ${modName} 归档骨架写入`
      )
      const skeletonDir = path.join(CHAR_DIR, `DISABLED_${modName}`)
      const meta = logCloudMeta(`archive:${modName}`, skeletonDir)
      expect(meta?.status).toBe('archived')
      expect(typeof meta?.archiveId).toBe('string')
      expect(String(meta.archiveId).length).toBeGreaterThan(0)
      expect(meta.archiveSha256).toMatch(/^[0-9A-Fa-f]{64}$/)
      expect(meta.archiveSize).toBeGreaterThan(0)
      expect(meta.unpackedSize).toBeGreaterThan(0)
      archiveIds[modName] = meta.archiveId
      if (isValidArchiveId(meta.archiveId)) ownArchiveIdSet.add(meta.archiveId)
      if (!baselineManifest) {
        const captured = captureBaselineManifestFromCache(prefix, modName, meta.archiveId)
        if (captured) {
          baselineManifest = captured
          const baselineReferencedByScan =
            Number(baselineScan.scannedCount || 0) - Number(baselineScan.orphanCount || 0)
          log(
            `[baseline] 专用测试根 manifest 基线（首次提交后完整缓存扣除本轮前缀，避免误用切换前原始根缓存）: revision=${captured.revision} entries=${Object.keys(captured.entries).length} archiveIds=${captured.allArchiveIds.size} activeArchiveIds=${captured.activeArchiveIds.size} entriesHash=${captured.hash} activeIdsHash=${captured.activeHash}`
          )
          if (captured.activeArchiveIds.size !== baselineReferencedByScan) {
            baselinePreExistingNote = `基线既有差异（非本轮，显式记录）：blob 扫描非孤儿数=${baselineReferencedByScan} 与 manifest 活跃 archiveId 数=${captured.activeArchiveIds.size} 不一致，按原样作为基线`
            log(`[baseline] ${baselinePreExistingNote}`)
          }
        }
      }
      const skeletonSnap = snapshotDir(skeletonDir)
      const hasPayload = ['mod.ini', 'texture.dds', 'sub/data.bin'].some((rel) => rel in skeletonSnap)
      log(
        `[archive:${modName}] 骨架文件=${JSON.stringify(Object.keys(skeletonSnap))} payload仍在=${hasPayload} archiveId=${meta.archiveId} archiveSize=${meta.archiveSize} unpackedSize=${meta.unpackedSize}`
      )
      expect(hasPayload, '归档后本地骨架不应保留业务 payload').toBe(false)
      expect(resolveModDir(CHAR_DIR, modName).disabled, '归档后骨架应在 DISABLED_ 目录').toBe(true)
    }
    if (!baselineManifest) {
      cleanupIssues.push('归档完成后仍未捕获专用测试根 manifest 基线 archiveId 集合')
    }
    const afterArchiveScan = await scanOrphans(win)
    log(`[orphan] 归档 5 个合成 Mod 后 dryRun: ${JSON.stringify(afterArchiveScan)}`)
    expect(
      afterArchiveScan.scannedCount,
      '归档 5 个合成 Mod 后远端 blob 数应增加 5'
    ).toBe(baselineScan.scannedCount + archiveNames.length)
    expect(afterArchiveScan.orphanCount, '归档后不应新增孤儿 blob').toBe(expectedOrphanBaseline)

    // 通过 UI 进出详情页触发主界面 scanMods 刷新，使预设计划看到 archived 状态
    log('[refresh] 通过详情页往返触发主界面重新扫描 Mod')
    await openModDetailFromList(win, names.g6ok)
    await expect(win.getByText('已归档', { exact: true }).first()).toBeVisible({ timeout: 15_000 })
    await win.getByRole('button', { name: '返回角色库', exact: true }).first().click()
    await pollUntil(
      async () => win.getByText('已归档', { exact: true }).count(),
      (c) => c >= 6,
      25_000,
      '等待角色库卡片显示 6 个已归档徽标'
    )
    log(`[refresh] 角色库已显示已归档徽标数=${await win.getByText('已归档', { exact: true }).count()}`)

    // ================= G6：预设应用（跳过 → 恢复失败 → 恢复优先成功） =================
    log('================ G6 预设应用 开始 ================')

    // --- G6 分支 1：skip ---
    log(`[G6:skip] 预设「${presetNames.skip}」应用，选择默认「跳过已归档 Mod」`)
    const skipModal = await openPresetStrategyModal(win, presetNames.skip)
    await chooseStrategyAndCapture(win, skipModal.dialog, 'skip')
    await screenshotTo(win, 'm5gui2-g6-skip-strategy.png')
    await skipModal.dialog.getByRole('button', { name: '应用方案', exact: true }).click()
    await expect(win.getByRole('dialog', { name: '存在已归档的 Mod' })).toHaveCount(0, {
      timeout: 10_000
    })
    const skipToast = await waitForToast(win, `方案「${presetNames.skip}」已应用`, 60_000)
    log(`[G6:skip] toast 原文: ${skipToast}`)
    const expectedSkipToast = normalize(
      `方案「${presetNames.skip}」已应用，但有 1 个归档 Mod 未处理 启用 0 项 · 停用 0 项 · 已跳过 1 个已归档 Mod：${CHAR}/${names.g6ok}`
    )
    expect(skipToast).toBe(expectedSkipToast)
    await screenshotTo(win, 'm5gui2-g6-skip-toast.png')
    const skipSkeletonDir = path.join(CHAR_DIR, `DISABLED_${names.g6ok}`)
    const skipSkeletonMeta = logCloudMeta('[G6:skip] 应用后 g6ok 骨架', skipSkeletonDir)
    expect(skipSkeletonMeta?.status, '跳过策略不应恢复 g6ok，仍应为 archived').toBe('archived')
    expect(resolveModDir(CHAR_DIR, names.g6ok).disabled, '跳过策略后 g6ok 仍应保持停用骨架目录').toBe(true)
    expect(fs.existsSync(path.join(skipSkeletonDir, 'mod.ini')), '跳过策略后不应出现 payload').toBe(false)
    const skipProjection = await readProjection(win, CHAR, names.g6ok)
    log(`[G6:skip] 投影: ${JSON.stringify(skipProjection)}`)
    expect(skipProjection?.cloudStatus).toBe('archived')
    expect(skipProjection?.enabled).toBe(false)
    const presetsAfterSkip = JSON.parse(fs.readFileSync(PRESETS_PATH, 'utf8'))
    const skipEntryAfter = presetsAfterSkip.presetsByGame.zzz.presets.find(
      (p: any) => p.id === presetIds.skip
    )
    const activeAfterSkip = presetsAfterSkip.presetsByGame.zzz.activePresetId
    log(
      `[G6:skip] presets.json: skip.lastAppliedAt=${JSON.stringify(skipEntryAfter?.lastAppliedAt)} activePresetId=${activeAfterSkip}（原值=${originalActivePresetId}）`
    )
    expect(skipEntryAfter?.lastAppliedAt, '跳过归档项时不应写入 lastAppliedAt').toBeUndefined()
    expect(activeAfterSkip, '跳过归档项时不应切换 activePresetId').toBe(originalActivePresetId)
    const qsAfterSkip = await getQueueState(win)
    const skipRestoreTasks = (qsAfterSkip.data.tasks as QueueTask[]).filter(
      (t) => t.modId === `${CHAR}::${names.g6ok}` && t.type === 'restore'
    )
    log(`[G6:skip] g6ok restore 任务数=${skipRestoreTasks.length}`)
    expect(skipRestoreTasks.length, '跳过策略不应触发云端恢复任务').toBe(0)
    log('[G6:skip] PASS')

    // --- G6 分支 2：restore-first 恢复失败（远端不存在 archiveId） ---
    log(`[G6:fail] 预设「${presetNames.fail}」应用，选择「先从云端恢复再应用」，g6fail 为指向不存在远端 archiveId 的骨架`)
    const failModal = await openPresetStrategyModal(win, presetNames.fail)
    const failModalText = await chooseStrategyAndCapture(win, failModal.dialog, 'restore-first')
    log(`[G6:fail] 策略弹窗（恢复优先）原文: ${failModalText}`)
    await screenshotTo(win, 'm5gui2-g6-fail-strategy.png')
    await failModal.dialog.getByRole('button', { name: '应用方案', exact: true }).click()
    await expect(win.getByRole('dialog', { name: '存在已归档的 Mod' })).toHaveCount(0, {
      timeout: 10_000
    })
    const failToast = await waitForToast(win, '应用方案失败', 120_000)
    log(`[G6:fail] toast 原文: ${failToast}`)
    expect(failToast).toContain('应用方案失败')
    expect(failToast).toContain(`方案部分生效：0 项成功，1 项云端恢复失败（如 ${names.g6fail}`)
    expect(failToast).toContain(`恢复失败 1 个：${CHAR}/${names.g6fail}`)
    await screenshotTo(win, 'm5gui2-g6-fail-toast.png')
    await pollUntil(
      async () => {
        const qs = await getQueueState(win)
        const list = (qs?.data?.tasks as QueueTask[]) || []
        return list.find((t) => t.modId === `${CHAR}::${names.g6fail}` && t.type === 'restore') || null
      },
      (t) => t !== null && t.phase === 'failed',
      20_000,
      '等待 g6fail 恢复任务 failed'
    ).then((t) => log(`[G6:fail] g6fail restore 任务终态: ${JSON.stringify(t)}`))
    const failSkeletonDir = path.join(CHAR_DIR, `DISABLED_${names.g6fail}`)
    const failMetaAfter = logCloudMeta('[G6:fail] 应用后 g6fail 骨架', failSkeletonDir)
    expect(failMetaAfter?.status, '恢复失败后 g6fail 仍应为 archived').toBe('archived')
    expect(fs.existsSync(failSkeletonDir), '恢复失败后骨架目录仍存在').toBe(true)
    expect(resolveModDir(CHAR_DIR, names.g6fail).disabled).toBe(true)
    const presetsAfterFail = JSON.parse(fs.readFileSync(PRESETS_PATH, 'utf8'))
    const failEntryAfter = presetsAfterFail.presetsByGame.zzz.presets.find(
      (p: any) => p.id === presetIds.fail
    )
    const activeAfterFail = presetsAfterFail.presetsByGame.zzz.activePresetId
    log(
      `[G6:fail] presets.json: fail.lastAppliedAt=${JSON.stringify(failEntryAfter?.lastAppliedAt)} activePresetId=${activeAfterFail}（原值=${originalActivePresetId}）`
    )
    expect(failEntryAfter?.lastAppliedAt, '恢复失败时不应写入 lastAppliedAt').toBeUndefined()
    expect(activeAfterFail, '恢复失败时不应切换 activePresetId').toBe(originalActivePresetId)
    log('[G6:fail] PASS')

    // --- G6 分支 3：restore-first 成功恢复并启用 ---
    log(`[G6:restore] 预设「${presetNames.restore}」应用，选择「先从云端恢复再应用」，g6ok 应真实恢复并启用`)
    const restoreModal = await openPresetStrategyModal(win, presetNames.restore)
    const restoreModalText = await chooseStrategyAndCapture(win, restoreModal.dialog, 'restore-first')
    log(`[G6:restore] 策略弹窗（恢复优先）原文: ${restoreModalText}`)
    await screenshotTo(win, 'm5gui2-g6-restore-strategy.png')
    await restoreModal.dialog.getByRole('button', { name: '应用方案', exact: true }).click()
    await expect(win.getByRole('dialog', { name: '存在已归档的 Mod' })).toHaveCount(0, {
      timeout: 10_000
    })
    const restoreToast = await waitForToast(win, `方案「${presetNames.restore}」已应用`, 150_000)
    log(`[G6:restore] toast 原文: ${restoreToast}`)
    const expectedRestoreToast = normalize(
      `方案「${presetNames.restore}」已应用 启用 1 项 · 停用 0 项`
    )
    expect(restoreToast).toBe(expectedRestoreToast)
    await screenshotTo(win, 'm5gui2-g6-restore-toast.png')

    const enabledDir = path.join(CHAR_DIR, names.g6ok)
    await pollUntil(() => fs.existsSync(enabledDir), (v) => v, 20_000, '等待 g6ok 启用目录出现')
    const disabledDir = path.join(CHAR_DIR, `DISABLED_${names.g6ok}`)
    expect(fs.existsSync(disabledDir), 'g6ok 恢复启用后不应再有 DISABLED_ 目录').toBe(false)
    const restoredSnap = snapshotDir(enabledDir)
    const restoredMeta = logCloudMeta('[G6:restore] 恢复后 g6ok', enabledDir)
    for (const rel of ['mod.ini', 'texture.dds', 'sub/data.bin']) {
      expect(restoredSnap[rel], `恢复后应存在 ${rel}`).toBeTruthy()
      expect(restoredSnap[rel].size, `${rel} 大小应与归档前一致`).toBe(preArchiveSnapshots[names.g6ok][rel].size)
      expect(restoredSnap[rel].sha256, `${rel} sha256 应与归档前一致`).toBe(
        preArchiveSnapshots[names.g6ok][rel].sha256
      )
    }
    expect(restoredMeta?.status, '恢复后 cloudArchive.status 应更新为 local_synced').toBe('local_synced')
    expect(restoredMeta?.archiveId).toBe(archiveIds[names.g6ok])
    expect(restoredMeta?.metaDirty).toBe(false)
    log(
      `[G6:restore] 恢复后文件: ${JSON.stringify(
        Object.fromEntries(
          ['mod.ini', 'texture.dds', 'sub/data.bin'].map((rel) => [
            rel,
            { size: restoredSnap[rel].size, sha: restoredSnap[rel].sha256.slice(0, 12) + '…', 与归档前一致: restoredSnap[rel].sha256 === preArchiveSnapshots[names.g6ok][rel].sha256 }
          ])
        )
      )}`
    )
    const restoredProjection = await readProjection(win, CHAR, names.g6ok)
    log(`[G6:restore] 投影: ${JSON.stringify(restoredProjection)}`)
    expect(restoredProjection?.enabled, 'g6ok 恢复后应启用').toBe(true)
    expect(restoredProjection?.cloudStatus).toBe('local_synced')
    expect(restoredProjection?.cloudArchiveId).toBe(archiveIds[names.g6ok])
    const presetsAfterRestore = JSON.parse(fs.readFileSync(PRESETS_PATH, 'utf8'))
    const restoreEntryAfter = presetsAfterRestore.presetsByGame.zzz.presets.find(
      (p: any) => p.id === presetIds.restore
    )
    const activeAfterRestore = presetsAfterRestore.presetsByGame.zzz.activePresetId
    log(
      `[G6:restore] presets.json: restore.lastAppliedAt=${restoreEntryAfter?.lastAppliedAt} activePresetId=${activeAfterRestore}（期望=${presetIds.restore}）`
    )
    expect(typeof restoreEntryAfter?.lastAppliedAt, '恢复优先成功应写入 lastAppliedAt').toBe('string')
    expect(Number.isNaN(Date.parse(restoreEntryAfter.lastAppliedAt))).toBe(false)
    expect(activeAfterRestore, 'replace 模式完整应用后 activePresetId 应切到该预设').toBe(presetIds.restore)
    // 原有真实预设仍在
    const allNames = presetsAfterRestore.presetsByGame.zzz.presets.map((p: any) => p.name)
    for (const n of existingPresetNames) expect(allNames, `原有预设「${n}」应保留`).toContain(n)
    log('[G6:restore] PASS')
    log('================ G6 PASS ================')

    // ================= G10：Mod 删除二选一 =================
    log('================ G10 Mod 删除二选一 开始 ================')

    // G10 子项：主进程缺省/非法 cloudDeleteMode 拦截
    const g10localSkeletonDir = path.join(CHAR_DIR, `DISABLED_${names.g10local}`)
    expect(fs.existsSync(g10localSkeletonDir), 'g10local 骨架应存在').toBe(true)
    const defaultDeleteResults = await win.evaluate(
      async ({ p }) => {
        const lz = (window as any).lz
        const noOptions = await lz.deleteMod(p)
        const bogus = await lz.deleteMod(p, { cloudDeleteMode: 'bogus' })
        const upper = await lz.deleteMod(p, { cloudDeleteMode: 'LOCAL_ONLY' })
        return { noOptions, bogus, upper }
      },
      { p: g10localSkeletonDir }
    )
    log(`[G10:guard] lz.deleteMod 缺省/非法参数返回: ${JSON.stringify(defaultDeleteResults)}`)
    for (const [label, r] of Object.entries(defaultDeleteResults) as Array<[string, any]>) {
      expect(r?.success, `${label} 应被拦截返回 success=false`).toBe(false)
      expect(r?.errorCode, `${label} errorCode 应为 MOD_CLOUD_DELETE_CONFIRM_REQUIRED`).toBe(
        'MOD_CLOUD_DELETE_CONFIRM_REQUIRED'
      )
      expect(r?.needsCloudConfirm, `${label} needsCloudConfirm 应为 true`).toBe(true)
      expect(r?.error).toBe('该 Mod 已关联云端归档，请确认是否同步删除云端数据')
    }
    expect(fs.existsSync(g10localSkeletonDir), '缺省拦截后目录必须仍存在').toBe(true)
    expect(fs.existsSync(path.join(g10localSkeletonDir, 'mod.json'))).toBe(true)
    log('[G10:guard] 缺省/非法拦截校验通过，目录仍存在')

    // G10 子项：仅删本地必须真正走 shell.trashItem（recycled=true），不能靠永久删除回退也 PASS
    const g10trashDir = path.join(CHAR_DIR, `DISABLED_${names.g10trash}`)
    expect(fs.existsSync(path.join(g10trashDir, 'mod.json')), 'g10trash 探测骨架应存在').toBe(true)
    const trashRes = await win.evaluate(
      async ({ p }) => {
        const r = await (window as any).lz.deleteMod(p, { cloudDeleteMode: 'local_only' })
        return r
      },
      { p: g10trashDir }
    )
    log(`[G10:trash] 仅删本地 IPC 返回值: ${JSON.stringify(trashRes)} 目录仍存在=${fs.existsSync(g10trashDir)}`)
    expect(trashRes?.success, '仅删本地应返回 success=true').toBe(true)
    expect(trashRes?.recycled, '仅删本地必须真正移入系统回收站（recycled=true），不得静默回退永久删除').toBe(true)
    await pollUntil(() => fs.existsSync(g10trashDir), (v) => !v, 20_000, '等待 g10trash 目录移入回收站')
    expect(remoteDeletedNames.has(names.g10trash), '仅删本地不应触碰远端').toBe(false)
    log('[G10:trash] PASS')

    const manifestBeforeLocalOnly = manifestEntryOf(names.g10local)
    log(
      `[G10:local_only] 删除前 manifest 缓存条目: ${JSON.stringify(summarizeManifestEntry(manifestBeforeLocalOnly))}`
    )
    expect(manifestBeforeLocalOnly?.archiveId).toBe(archiveIds[names.g10local])
    expect(manifestBeforeLocalOnly?.deleted === true).toBe(false)

    // G10 分支 1：仅删除本地，保留云端
    log(`[G10:local_only] 打开详情页并点击「删除模组」`)
    await openModDetailFromList(win, names.g10local)
    await expect(win.getByText('已归档', { exact: true }).first()).toBeVisible({ timeout: 15_000 })
    const panelLocal = normalize(
      await win
        .locator('xpath=(//h3[contains(normalize-space(.), "云端冷归档")]/ancestor::div[contains(@class,"rounded-card")][1])[1]')
        .innerText()
    )
    log(`[G10:local_only] 详情页云端面板原文: ${panelLocal}`)
    expect(panelLocal).toContain('已归档')
    expect(panelLocal).toContain('本地仅保留轻量骨架，完整文件保存在云端，需要时可直接恢复。')
    await screenshotTo(win, 'm5gui2-g10-detail-local.png')
    await win.getByRole('button', { name: '删除模组', exact: true }).click()
    const localModal = win.getByRole('dialog', { name: '删除云端 Mod' })
    await expect(localModal).toBeVisible({ timeout: 10_000 })
    const localModalText = normalize(await localModal.innerText())
    log(`[G10:local_only] 二选一弹窗原文: ${localModalText}`)
    expect(localModalText).toContain(`确认删除 ${names.g10local} 吗？`)
    expect(localModalText).toContain('该 Mod 已归档至云端，本地仅剩骨架。')
    expect(localModalText).toContain(
      '「仅删除本地」会把本地目录移入系统回收站，云端归档保留，之后可从云端恢复；「同时删除」会连云端归档一并删除，不可恢复。'
    )
    expect(localModalText).toContain('本地目录会移入系统回收站；云端归档删除后无法恢复。')
    await expect(localModal.getByRole('button', { name: '仅删除本地，保留云端', exact: true })).toBeVisible()
    await expect(localModal.getByRole('button', { name: '同时删除本地与云端归档', exact: true })).toBeVisible()
    await expect(localModal.getByRole('button', { name: '取消', exact: true })).toBeVisible()
    await screenshotTo(win, 'm5gui2-g10-modal-local.png')
    await localModal.getByRole('button', { name: '仅删除本地，保留云端', exact: true }).click()
    const localToast = await waitForToast(win, `${names.g10local} 已移入回收站`, 60_000)
    log(`[G10:local_only] toast 原文: ${localToast}`)
    expect(localToast).toBe(normalize(`模组已删除 ${names.g10local} 已移入回收站，云端归档保留`))
    await screenshotTo(win, 'm5gui2-g10-local-toast.png')
    await expect(localModal).toHaveCount(0, { timeout: 10_000 })
    await pollUntil(() => fs.existsSync(g10localSkeletonDir), (v) => !v, 20_000, '等待 g10local 本地目录被移除')
    const localGone = !fs.existsSync(g10localSkeletonDir)
    const entryAfterLocalOnly = manifestEntryOf(names.g10local)
    log(
      `[G10:local_only] 本地目录不存在=${localGone} manifest 缓存条目=${JSON.stringify(summarizeManifestEntry(entryAfterLocalOnly))}`
    )
    expect(localGone, '仅删除本地后目录应不存在（已移入回收站或删除）').toBe(true)
    expect(entryAfterLocalOnly?.archiveId).toBe(archiveIds[names.g10local])
    expect(entryAfterLocalOnly?.deleted === true, '仅删除本地的 manifest 条目不应被标删').toBe(false)
    const scanAfterLocalOnly = await scanOrphans(win)
    log(`[orphan] G10 local_only 后 dryRun: ${JSON.stringify(scanAfterLocalOnly)}`)
    expect(scanAfterLocalOnly.scannedCount, '仅删除本地后云端 blob 数应不变（归档仍在）').toBe(
      afterArchiveScan.scannedCount
    )
    expect(scanAfterLocalOnly.orphanCount).toBe(expectedOrphanBaseline)
    log('[G10:local_only] PASS')

    // G10 分支 2：同时删除本地与云端归档
    const manifestBeforeBoth = manifestEntryOf(names.g10both)
    log(`[G10:both] 删除前 manifest 缓存条目: ${JSON.stringify(summarizeManifestEntry(manifestBeforeBoth))}`)
    expect(manifestBeforeBoth?.archiveId).toBe(archiveIds[names.g10both])
    expect(manifestBeforeBoth?.deleted === true).toBe(false)
    const g10bothSkeletonDir = path.join(CHAR_DIR, `DISABLED_${names.g10both}`)
    await openModDetailFromList(win, names.g10both)
    await expect(win.getByText('已归档', { exact: true }).first()).toBeVisible({ timeout: 15_000 })
    await win.getByRole('button', { name: '删除模组', exact: true }).click()
    const bothModal = win.getByRole('dialog', { name: '删除云端 Mod' })
    await expect(bothModal).toBeVisible({ timeout: 10_000 })
    const bothModalText = normalize(await bothModal.innerText())
    log(`[G10:both] 二选一弹窗原文: ${bothModalText}`)
    expect(bothModalText).toContain(`确认删除 ${names.g10both} 吗？`)
    expect(bothModalText).toContain('该 Mod 已归档至云端，本地仅剩骨架。')
    expect(bothModalText).toContain('本地目录会移入系统回收站；云端归档删除后无法恢复。')
    await screenshotTo(win, 'm5gui2-g10-modal-both.png')
    await bothModal.getByRole('button', { name: '同时删除本地与云端归档', exact: true }).click()
    const bothToast = await waitForToast(win, `${names.g10both} 的本地文件与云端归档均已删除`, 90_000)
    log(`[G10:both] toast 原文: ${bothToast}`)
    expect(bothToast).toBe(
      normalize(`模组已删除 ${names.g10both} 的本地文件与云端归档均已删除`)
    )
    await screenshotTo(win, 'm5gui2-g10-both-toast.png')
    await expect(bothModal).toHaveCount(0, { timeout: 10_000 })
    await pollUntil(() => fs.existsSync(g10bothSkeletonDir), (v) => !v, 20_000, '等待 g10both 本地目录被移除')
    expect(fs.existsSync(g10bothSkeletonDir), '同时删除后本地目录应不存在').toBe(false)
    const entryAfterBoth = manifestEntryOf(names.g10both)
    log(`[G10:both] 删除后 manifest 缓存条目: ${JSON.stringify(summarizeManifestEntry(entryAfterBoth))}`)
    expect(entryAfterBoth?.deleted, '同时删除后 manifest 条目应标记 deleted=true').toBe(true)
    expect(entryAfterBoth?.archiveId).toBe(archiveIds[names.g10both])
    expect(typeof entryAfterBoth?.deletedAt).toBe('string')
    expect(Number.isNaN(Date.parse(entryAfterBoth.deletedAt))).toBe(false)
    remoteDeletedNames.add(names.g10both)
    const scanAfterBoth = await scanOrphans(win)
    log(`[orphan] G10 local_and_remote 后 dryRun: ${JSON.stringify(scanAfterBoth)}`)
    expect(scanAfterBoth.scannedCount, '同时删除后远端 blob 数应减少 1').toBe(
      afterArchiveScan.scannedCount - 1
    )
    expect(scanAfterBoth.orphanCount).toBe(expectedOrphanBaseline)
    log('[G10:both] PASS')
    log('================ G10 PASS ================')

    // ================= G11：详情页删除云端归档 =================
    log('================ G11 详情页删除云端归档 开始 ================')

    // --- G11 成功路径 ---
    const g11okDir = path.join(CHAR_DIR, `DISABLED_${names.g11ok}`)
    const g11okSnapBefore = snapshotDir(g11okDir)
    const g11okJsonBefore = readModJson(g11okDir)
    const g11okMetaBefore = g11okJsonBefore?.cloudArchive
    const manifestBeforeG11ok = manifestEntryOf(names.g11ok)
    log(
      `[G11:ok] 删除前骨架文件=${JSON.stringify(Object.keys(g11okSnapBefore))} cloudArchive.status=${g11okMetaBefore?.status} archiveId=${g11okMetaBefore?.archiveId} manifest=${JSON.stringify(summarizeManifestEntry(manifestBeforeG11ok))}`
    )
    expect(g11okMetaBefore?.status).toBe('archived')
    expect(manifestBeforeG11ok?.archiveId).toBe(archiveIds[names.g11ok])
    expect(manifestBeforeG11ok?.deleted === true).toBe(false)

    await openModDetailFromList(win, names.g11ok)
    await expect(win.getByText('已归档', { exact: true }).first()).toBeVisible({ timeout: 15_000 })
    const deleteRemoteBtn = win.getByRole('button', { name: '删除云端归档', exact: true })
    await expect(deleteRemoteBtn).toBeVisible({ timeout: 10_000 })
    const panelG11okBefore = normalize(
      await win
        .locator('xpath=(//h3[contains(normalize-space(.), "云端冷归档")]/ancestor::div[contains(@class,"rounded-card")][1])[1]')
        .innerText()
    )
    log(`[G11:ok] 详情页云端面板原文: ${panelG11okBefore}`)
    await screenshotTo(win, 'm5gui2-g11-detail-archived.png')
    await deleteRemoteBtn.click()
    const remoteModal = win.getByRole('dialog', { name: '删除云端归档' })
    await expect(remoteModal).toBeVisible({ timeout: 10_000 })
    const remoteModalText = normalize(await remoteModal.innerText())
    log(`[G11:ok] 删除云端归档确认弹窗原文: ${remoteModalText}`)
    expect(remoteModalText).toContain(`确定删除「${names.g11ok}」的云端归档吗？`)
    expect(remoteModalText).toContain('仅删除云端备份，本地 Mod 文件保留。云端归档删除后无法恢复。')
    expect(remoteModalText).toContain(
      '该 Mod 本地只剩骨架；删除云端归档后骨架会保留为普通本地目录，可自行清理。'
    )
    await expect(
      remoteModal.getByRole('button', { name: '删除云端归档', exact: true })
    ).toBeVisible()
    await expect(remoteModal.getByRole('button', { name: '取消', exact: true })).toBeVisible()
    await screenshotTo(win, 'm5gui2-g11-confirm-modal.png')
    await remoteModal.getByRole('button', { name: '删除云端归档', exact: true }).click()
    const deleteRemoteToast = await waitForToast(win, '已删除云端归档，本地文件保留', 90_000)
    log(`[G11:ok] toast 原文: ${deleteRemoteToast}`)
    expect(deleteRemoteToast).toBe(normalize('已删除云端归档，本地文件保留'))
    await screenshotTo(win, 'm5gui2-g11-success-toast.png')
    await expect(remoteModal).toHaveCount(0, { timeout: 10_000 })

    const entryAfterG11ok = manifestEntryOf(names.g11ok)
    log(`[G11:ok] 删除后 manifest 缓存条目: ${JSON.stringify(summarizeManifestEntry(entryAfterG11ok))}`)
    expect(entryAfterG11ok?.deleted, '删除云端归档后 manifest 条目应为墓碑').toBe(true)
    expect(entryAfterG11ok?.archiveId).toBe(archiveIds[names.g11ok])
    expect(typeof entryAfterG11ok?.deletedAt).toBe('string')
    remoteDeletedNames.add(names.g11ok)
    const scanAfterG11ok = await scanOrphans(win)
    log(`[orphan] G11 成功删除后 dryRun: ${JSON.stringify(scanAfterG11ok)}`)
    expect(scanAfterG11ok.scannedCount, '删除 g11ok 云端归档后 blob 数应再减 1').toBe(
      afterArchiveScan.scannedCount - 2
    )
    expect(scanAfterG11ok.orphanCount).toBe(expectedOrphanBaseline)

    expect(fs.existsSync(g11okDir), '删除云端归档后本地骨架目录应保留').toBe(true)
    const g11okSnapAfter = snapshotDir(g11okDir)
    const g11okJsonAfter = readModJson(g11okDir)
    log(
      `[G11:ok] 本地骨架: 存在=${fs.existsSync(g11okDir)} 文件=${JSON.stringify(Object.keys(g11okSnapAfter))} mod.json keys=${JSON.stringify(Object.keys(g11okJsonAfter || {}))} 含cloudArchive=${g11okJsonAfter ? 'cloudArchive' in g11okJsonAfter : '无mod.json'} name=${g11okJsonAfter?.name} author=${g11okJsonAfter?.author} version=${g11okJsonAfter?.version}`
    )
    expect(g11okJsonAfter, '骨架 mod.json 应仍可读取').toBeTruthy()
    expect('cloudArchive' in g11okJsonAfter, '成功后骨架 mod.json 的 cloudArchive 应被清理').toBe(false)
    expect(g11okJsonAfter.name).toBe(names.g11ok)
    expect(g11okJsonAfter.author).toBe('M5GUI Test Fixture')
    expect(g11okJsonAfter.version).toBe('1.0.0')
    // 删除云端归档只允许摘掉 cloudArchive 并刷新 updatedAt（clearCloudArchiveMeta 的既有语义：
    // mod.json 被改写即视为元数据更新）；其余全部字段（含 description/createdAt/author/version）必须原样保留
    const g11okRestBefore = { ...(g11okJsonBefore || {}) }
    delete g11okRestBefore.cloudArchive
    delete g11okRestBefore.updatedAt
    const g11okRestAfter = { ...g11okJsonAfter }
    delete g11okRestAfter.cloudArchive
    delete g11okRestAfter.updatedAt
    log(
      `[G11:ok] 除 cloudArchive/updatedAt 外的元数据: ${JSON.stringify(g11okRestAfter)}；updatedAt ${g11okJsonBefore?.updatedAt} → ${g11okJsonAfter.updatedAt}`
    )
    expect(g11okRestAfter, '删除云端归档后除 cloudArchive/updatedAt 外的全部元数据应原样保留').toEqual(g11okRestBefore)
    const g11okBeforeUpd = Date.parse(String(g11okJsonBefore?.updatedAt || ''))
    const g11okAfterUpd = Date.parse(String(g11okJsonAfter.updatedAt || ''))
    expect(Number.isNaN(g11okBeforeUpd), '删除前 updatedAt 应为合法时间').toBe(false)
    expect(Number.isNaN(g11okAfterUpd), '删除后 updatedAt 应为合法 ISO 时间').toBe(false)
    expect(g11okAfterUpd, '摘除 cloudArchive 改写 mod.json 时 updatedAt 应按既有语义刷新为更晚时间').toBeGreaterThan(g11okBeforeUpd)
    expect(Object.keys(g11okSnapAfter).sort()).toEqual(Object.keys(g11okSnapBefore).sort())
    const g11okProjection = await readProjection(win, CHAR, names.g11ok)
    log(`[G11:ok] 投影: ${JSON.stringify(g11okProjection)}`)
    expect(g11okProjection?.cloudStatus ?? null, '删除云端归档后列表投影不应再有 cloudStatus').toBe(null)
    await expect(deleteRemoteBtn, '成功后详情页「删除云端归档」按钮应消失').toHaveCount(0, {
      timeout: 15_000
    })
    await expect(win.getByText('已归档', { exact: true })).toHaveCount(0, { timeout: 15_000 })
    const panelG11okAfter = normalize(
      await win
        .locator('xpath=(//h3[contains(normalize-space(.), "云端冷归档")]/ancestor::div[contains(@class,"rounded-card")][1])[1]')
        .innerText()
    )
    log(`[G11:ok] 删除后详情页云端面板原文: ${panelG11okAfter}`)
    expect(panelG11okAfter).toContain('尚未归档')
    await expect(win.getByRole('button', { name: '云端归档', exact: true })).toBeVisible({
      timeout: 10_000
    })
    await screenshotTo(win, 'm5gui2-g11-after-delete-detail.png')
    log('[G11:ok] PASS')

    // --- G11 失败路径：webdavUrl 临时指向必然失败地址 ---
    const g11failDir = path.join(CHAR_DIR, `DISABLED_${names.g11fail}`)
    const g11failSnapBefore = snapshotDir(g11failDir)
    const g11failJsonBefore = readModJson(g11failDir)
    const cacheShaBeforeFail = sha256File(MANIFEST_CACHE_PATH)
    log(
      `[G11:fail] 骨架删除前快照文件=${JSON.stringify(Object.keys(g11failSnapBefore))} cloudArchive.status=${g11failJsonBefore?.cloudArchive?.status} archiveId=${g11failJsonBefore?.cloudArchive?.archiveId} manifestSha(截断)=${cacheShaBeforeFail.slice(0, 12)}…`
    )
    expect(g11failJsonBefore?.cloudArchive?.status).toBe('archived')
    const badPatched = await win.evaluate(async (bad) => {
      const lz = (window as any).lz
      const r = await lz.updateAppConfig({ cloudArchive: { webdavUrl: bad } })
      const cfg = await lz.getConfig()
      return {
        success: r?.success === true,
        readbackMatches: cfg?.cloudArchive?.webdavUrl === bad,
        readbackIsUnreachable: cfg?.cloudArchive?.webdavUrl === bad
      }
    }, BAD_WEBDAV_URL)
    log(`[G11:fail] webdavUrl 临时改为必然失败地址 ${BAD_WEBDAV_URL}: ${JSON.stringify(badPatched)}`)
    expect(badPatched.success, '临时修改 webdavUrl 应成功').toBe(true)
    expect(badPatched.readbackMatches, 'webdavUrl 回读应为临时失败地址').toBe(true)

    await openModDetailFromList(win, names.g11fail)
    await expect(win.getByText('已归档', { exact: true }).first()).toBeVisible({ timeout: 15_000 })
    const failDeleteBtn = win.getByRole('button', { name: '删除云端归档', exact: true })
    await expect(failDeleteBtn).toBeVisible({ timeout: 10_000 })
    await failDeleteBtn.click()
    const failRemoteModal = win.getByRole('dialog', { name: '删除云端归档' })
    await expect(failRemoteModal).toBeVisible({ timeout: 10_000 })
    const failRemoteModalText = normalize(await failRemoteModal.innerText())
    log(`[G11:fail] 确认弹窗原文: ${failRemoteModalText}`)
    expect(failRemoteModalText).toContain(`确定删除「${names.g11fail}」的云端归档吗？`)
    expect(failRemoteModalText).toContain('仅删除云端备份，本地 Mod 文件保留。云端归档删除后无法恢复。')
    await failRemoteModal.getByRole('button', { name: '删除云端归档', exact: true }).click()
    const failDeleteToast = await waitForToast(win, '删除云端归档失败', 60_000)
    log(`[G11:fail] 失败 toast 原文: ${failDeleteToast}`)
    expect(failDeleteToast.startsWith('删除云端归档失败')).toBe(true)
    const failReason = failDeleteToast.replace(/^删除云端归档失败\s*/, '').trim()
    log(`[G11:fail] 失败原因文本（来自 toast）: "${failReason}"`)
    expect(failReason.length, '失败 toast 应包含具体错误原因').toBeGreaterThan(0)
    await expect(failRemoteModal, '失败后确认弹窗应保持打开').toBeVisible({ timeout: 5000 })
    await screenshotTo(win, 'm5gui2-g11-fail-toast.png')
    await failRemoteModal.getByRole('button', { name: '取消', exact: true }).click()
    await expect(failRemoteModal).toHaveCount(0, { timeout: 10_000 })

    const g11failSnapAfter = snapshotDir(g11failDir)
    const g11failJsonAfter = readModJson(g11failDir)
    const entryAfterFail = manifestEntryOf(names.g11fail)
    const cacheShaAfterFail = sha256File(MANIFEST_CACHE_PATH)
    log(
      `[G11:fail] 失败后本地骨架: 存在=${fs.existsSync(g11failDir)} 快照逐字节一致=${sameSnapshot(g11failSnapBefore, g11failSnapAfter)} cloudArchive=${JSON.stringify(g11failJsonAfter?.cloudArchive)}`
    )
    log(
      `[G11:fail] 失败后 manifest 缓存条目=${JSON.stringify(summarizeManifestEntry(entryAfterFail))} manifestSha 与失败前一致=${cacheShaBeforeFail === cacheShaAfterFail}`
    )
    expect(fs.existsSync(g11failDir), '失败后骨架目录应完整保留').toBe(true)
    expect(sameSnapshot(g11failSnapBefore, g11failSnapAfter), '失败后骨架目录文件应逐字节不变').toBe(
      true
    )
    expect(g11failJsonAfter?.cloudArchive, '失败后 cloudArchive 不应被清理').toBeTruthy()
    expect(g11failJsonAfter?.cloudArchive?.status).toBe('archived')
    expect(g11failJsonAfter?.cloudArchive?.archiveId).toBe(archiveIds[names.g11fail])
    expect(g11failJsonAfter?.cloudArchive).toEqual(g11failJsonBefore?.cloudArchive)
    expect(entryAfterFail?.deleted === true, '失败后 manifest 不认识该条目为墓碑').toBe(false)
    expect(entryAfterFail?.archiveId).toBe(archiveIds[names.g11fail])
    expect(cacheShaBeforeFail, '失败后本地 manifest 缓存不应被改动').toBe(cacheShaAfterFail)

    // 恢复 webdavUrl 原值（内存原值传入，不打印）
    const restoreUrlRes = await win.evaluate(async (origUrl) => {
      const lz = (window as any).lz
      const r = await lz.updateAppConfig({ cloudArchive: { webdavUrl: origUrl } })
      const cfg = await lz.getConfig()
      return {
        success: r?.success === true,
        readbackMatchesOriginal: cfg?.cloudArchive?.webdavUrl === origUrl
      }
    }, originalCfg.webdavUrl)
    log(`[G11:fail] webdavUrl 恢复原值结果（不打印明文）: ${JSON.stringify(restoreUrlRes)}`)
    expect(restoreUrlRes.success).toBe(true)
    expect(restoreUrlRes.readbackMatchesOriginal, 'webdavUrl 应恢复为测试前原值').toBe(true)

    // 清理自己的 g11fail 远端归档与本地骨架（仅本次合成归档）
    log('[G11:fail] 恢复配置后清理自己的 g11fail 归档（deleteRemoteArchive deleteLocalSkeleton=true）')
    // R15①：每次清理自有远端前独立回读配置，确认仍指向专用测试根；确认失败绝不发删除请求。
    let cleanupG11fail: any = { ok: false, code: 'TEST_ROOT_NOT_CONFIRMED' }
    if (
      await confirmTestRootBeforeOwnRemoteCleanup(win, 'cleanup:g11fail', cleanupIssues)
    ) {
      cleanupG11fail = await deleteOwnRemoteArchiveViaIpc(win, names.g11fail, true)
    }
    log(`[G11:fail] g11fail 清理结果: ${JSON.stringify(cleanupG11fail)}`)
    expect(cleanupG11fail?.ok, '恢复配置后删除 g11fail 归档应成功').toBe(true)
    expect(cleanupG11fail.data.deleted).toBe(true)
    expect(cleanupG11fail.data.localDeleted).toBe(true)
    await pollUntil(() => fs.existsSync(g11failDir), (v) => !v, 20_000, '等待 g11fail 骨架目录被移除')
    remoteDeletedNames.add(names.g11fail)
    const entryG11failCleaned = manifestEntryOf(names.g11fail)
    log(
      `[G11:fail] 清理后 manifest 缓存条目: ${JSON.stringify(summarizeManifestEntry(entryG11failCleaned))} 骨架目录存在=${fs.existsSync(g11failDir)}`
    )
    expect(entryG11failCleaned?.deleted).toBe(true)
    const scanAfterG11failCleanup = await scanOrphans(win)
    log(`[orphan] g11fail 清理后 dryRun: ${JSON.stringify(scanAfterG11failCleanup)}`)
    expect(scanAfterG11failCleanup.scannedCount, '清理 g11fail 后 blob 数应再减 1').toBe(
      afterArchiveScan.scannedCount - 3
    )
    expect(scanAfterG11failCleanup.orphanCount).toBe(expectedOrphanBaseline)
    log('[G11:fail] PASS')
    log('================ G11 PASS ================')

    // ================= 收尾清理本次远端合成归档（保持远端根无本轮残留 blob） =================
    log('[cleanup-own-remote] 删除本轮其余自己新归档的合成远端条目: g10local、g6ok（仅远端，本地目录由 finally 清理）')
    let ownRemoteAborted = false
    for (const modName of [names.g10local, names.g6ok]) {
      // R15①：每次 deleteRemoteArchive 前独立回读配置，不能沿用循环开始或上一次的确认。
      if (
        !(await confirmTestRootBeforeOwnRemoteCleanup(
          win,
          `cleanup-own-remote:${modName}`,
          cleanupIssues
        ))
      ) {
        ownRemoteAborted = true
        break
      }
      const discovered = discoverOwnArchiveIdsForMod(
        modName,
        prefix,
        archiveNames,
        archiveIds,
        baselineManifest
      )
      for (const [id, sources] of discovered) {
        const isNew = !ownArchiveIdSet.has(id)
        ownArchiveIdSet.add(id)
        if (isNew) {
          log(`[cleanup-own-remote] ${modName} 定位 archiveId=${id} 来源=${sources.join(',')}`)
        }
      }
      let manifestEntryKnown = false
      try {
        manifestEntryKnown = Boolean(manifestEntryOf(modName)?.archiveId)
      } catch {
        manifestEntryKnown = false
      }
      const ipcDeletable =
        Boolean(archiveIds[modName]) ||
        manifestEntryKnown ||
        hasIpcDeletableArchiveIdEvidence(discovered)
      if (!ipcDeletable) {
        const sourceList = [...new Set([...discovered.values()].flat())]
        if (discovered.size > 0) {
          log(
            `[cleanup-own-remote] ${modName} 仅由 WAL/stageMeta 定位 archiveId（来源=${JSON.stringify(sourceList)}），产品 IPC 只从 manifest/modDir 骨架取 archiveId，IPC 不可删除；跳过删除调用，待基线 scannedCount/orphanCount 差异报残留`
          )
        } else {
          log(
            `[cleanup-own-remote] ${modName} 未定位到本轮可经 IPC 删除的 archiveId/manifest 条目，跳过删除调用，待基线差异报残留`
          )
        }
        continue
      }
      const r = await deleteOwnRemoteArchiveViaIpc(win, modName, false)
      log(`[cleanup-own-remote] ${modName}: ${JSON.stringify(r)}`)
      if (r?.ok && r.data?.deleted) {
        remoteDeletedNames.add(modName)
      } else {
        cleanupIssues.push(`清理自有远端归档失败 ${modName}: ${JSON.stringify(r)}`)
      }
    }
    if (ownRemoteAborted) {
      log('[cleanup-own-remote] 根路径校验失败，已立即停止清理并跳过后续远端核对')
      throw new Error('清理自有远端归档前根路径校验失败，已停止以避免误写原始根')
    }
    if (
      !(await confirmTestRootBeforeOwnRemoteCleanup(
        win,
        'cleanup-own-remote:baseline',
        cleanupIssues
      ))
    ) {
      log('[cleanup-own-remote] 基线核对前根路径校验失败，跳过后续远端核对')
      throw new Error('清理后基线核对前根路径校验失败，已停止以避免误读其它根')
    }
    const scanAfterOwnCleanup = await scanOrphans(win)
    log(`[orphan] 本轮自有归档清理后 dryRun: ${JSON.stringify(scanAfterOwnCleanup)}`)
    for (const modName of archiveNames) {
      const discovered = discoverOwnArchiveIdsForMod(
        modName,
        prefix,
        archiveNames,
        archiveIds,
        baselineManifest
      )
      for (const [id, sources] of discovered) {
        if (!ownArchiveIdSet.has(id)) {
          log(`[baseline] ${modName} 定位 archiveId=${id} 来源=${sources.join(',')}`)
        }
        ownArchiveIdSet.add(id)
      }
    }
    const mainManifestVerify = verifyTestRootManifestCleanup(
      prefix,
      archiveNames,
      ownArchiveIdSet,
      baselineManifest,
      archiveAttempted
    )
    log(
      `[baseline] 本轮清理后 manifest 核对: ${mainManifestVerify.summary}${baselinePreExistingNote ? `；${baselinePreExistingNote}` : ''}`
    )
    for (const issue of mainManifestVerify.issues) {
      cleanupIssues.push(`主流程清理核对: ${issue}`)
      log(`[baseline] 问题: ${issue}`)
    }
    expect(scanAfterOwnCleanup.scannedCount, '清理本轮全部自有合成归档后远端 blob 数应回到归档前基线').toBe(
      baselineScan.scannedCount
    )
    expect(scanAfterOwnCleanup.orphanCount).toBe(expectedOrphanBaseline)
    log('================ 测试主体全部通过 ================')
  } catch (err: any) {
    failure = err
    log(
      `[异常] 测试主体中断: ${err instanceof Error ? err.stack || err.message : String(err)}`
    )
  } finally {
    log('================ finally 恢复与清理 开始 ================')
    // 1) 若已确认切到专用测试根：必须在仍指向测试根的配置下先清理本轮自有远端归档，并核对测试根回基线。
    //    run6 教训：先恢复 remoteBasePath=/LZManagerArchive 再清理，会把删除请求打到真实根并推进其 manifest revision。
    if (win && app && originalCfg && testRootPatchConfirmed) {
      try {
        const preCleanOk = await confirmTestRootBeforeOwnRemoteCleanup(
          win,
          'finally:ownRemote:pre',
          cleanupIssues
        )
        if (!preCleanOk) {
          log('[finally:ownRemote] 清理前根路径校验失败，拒绝远端清理与后续测试根核对')
        } else {
          let cleanupRootAborted = false
          for (const modName of archiveNames) {
            if (remoteDeletedNames.has(modName)) continue
            // R15①：每次清理调用前独立回读配置确认仍指向专用测试根，不能只靠循环前/上一次确认。
            if (
              !(await confirmTestRootBeforeOwnRemoteCleanup(
                win,
                `finally:ownRemote:${modName}`,
                cleanupIssues
              ))
            ) {
              cleanupRootAborted = true
              break
            }
            // R15②：从本轮自有前缀的 WAL/meta/manifest 差集补定位 archiveId（任务中途失败未返回时）
            const discovered = discoverOwnArchiveIdsForMod(
              modName,
              prefix,
              archiveNames,
              archiveIds,
              baselineManifest
            )
            for (const [id, sources] of discovered) {
              const isNew = !ownArchiveIdSet.has(id)
              ownArchiveIdSet.add(id)
              if (isNew) {
                log(`[finally:ownRemote] ${modName} 定位 archiveId=${id} 来源=${sources.join(',')}`)
              }
            }
            let manifestEntryKnown = false
            try {
              manifestEntryKnown = Boolean(manifestEntryOf(modName)?.archiveId)
            } catch {
              manifestEntryKnown = false
            }
            const ipcDeletable =
              Boolean(archiveIds[modName]) ||
              manifestEntryKnown ||
              hasIpcDeletableArchiveIdEvidence(discovered)
            if (!ipcDeletable) {
              const sourceList = [...new Set([...discovered.values()].flat())]
              if (discovered.size > 0) {
                log(
                  `[finally:ownRemote] ${modName} 仅由 WAL/stageMeta 定位 archiveId（来源=${JSON.stringify(sourceList)}），产品 IPC 只从 manifest/modDir 骨架取 archiveId，IPC 不可删除；跳过删除调用，待基线 scannedCount/orphanCount 差异报残留`
                )
              } else {
                log(
                  `[finally:ownRemote] ${modName} 未定位到本轮 IPC 可删除的 archiveId/manifest 条目，跳过删除（若远端已有未落盘上传残留，将由基线集合/计数差异报告 cleanupIssue）`
                )
              }
              continue
            }
            try {
              const r = await deleteOwnRemoteArchiveViaIpc(win, modName, false)
              log(`[finally:ownRemote] ${modName}: ${JSON.stringify(r)}`)
              if (r.ok && r.data?.deleted === true) {
                remoteDeletedNames.add(modName)
                if (r.data?.manifestEntryFound !== true) {
                  // 任务在提交清单前中断：产品仅按本地骨架 archiveId 尽力删 blob，无墓碑；
                  // 是否真删干净由下面的活跃 archiveId 集合/计数基线核对。
                  log(
                    `[finally:ownRemote] ${modName} 清单无本轮条目（归档未提交清单），已按本地骨架 archiveId 尝试删除 blob，待基线核对`
                  )
                }
              } else {
                cleanupIssues.push(`finally 清理自有远端归档失败 ${modName}: ${JSON.stringify(r)}`)
              }
            } catch (e) {
              cleanupIssues.push(`finally 清理自有远端归档异常 ${modName}: ${String(e).slice(0, 200)}`)
              log(`[finally:ownRemote] ${modName} 异常: ${String(e).slice(0, 200)}`)
            }
          }
          if (cleanupRootAborted) {
            log('[finally:ownRemote] 根路径校验失败，已立即停止本轮远端清理与后续测试根核对')
          } else {
            // 基线核对前再确认根路径；中途切走时不做 dryRun/不误判其它根
            const baselineRootOk = await confirmTestRootBeforeOwnRemoteCleanup(
              win,
              'finally:ownRemote:baseline',
              cleanupIssues
            )
            if (!baselineRootOk) {
              log('[finally:ownRemote] 基线核对前根路径校验失败，跳过测试根 dryRun/基线核对')
            } else {
              try {
                const afterCleanScan = await scanOrphans(win)
                log(
                  `[finally:ownRemote] 测试根清理后 dryRun: ${JSON.stringify(afterCleanScan)} 基线 scanned=${baselineScanCount} orphan=${baselineOrphanCount}`
                )
                if (baselineScanCount !== null && afterCleanScan.scannedCount !== baselineScanCount) {
                  cleanupIssues.push(
                    `finally 测试根 blob 数未回到基线: ${afterCleanScan.scannedCount} != ${baselineScanCount}`
                  )
                }
                if (baselineOrphanCount !== null && afterCleanScan.orphanCount !== baselineOrphanCount) {
                  cleanupIssues.push(
                    `finally 测试根孤儿数未回到基线: ${afterCleanScan.orphanCount} != ${baselineOrphanCount}`
                  )
                }
                if (!baselineManifest && archiveAttempted) {
                  // 首次归档若在提交清单后、任务返回完成前失败，主流程没来得及捕获基线：
                  // 此时缓存中已有本轮自有键，清理后仍可按前缀扣除还原测试根基线集合。
                  for (const modName of archiveNames) {
                    try {
                      const entry = manifestEntryOf(modName)
                      if (entry?.archiveId && isValidArchiveId(entry.archiveId)) {
                        const captured = captureBaselineManifestFromCache(
                          prefix,
                          modName,
                          entry.archiveId
                        )
                        if (captured) {
                          baselineManifest = captured
                          log(
                            `[finally:baseline] 延迟捕获专用测试根 manifest 基线（清理后完整缓存扣除本轮前缀）: revision=${captured.revision} entries=${Object.keys(captured.entries).length} archiveIds=${captured.allArchiveIds.size} activeArchiveIds=${captured.activeArchiveIds.size} entriesHash=${captured.hash} activeIdsHash=${captured.activeHash}`
                          )
                          break
                        }
                      }
                    } catch {
                      /* 缓存不可读时保留基线未捕获问题，不误用旧缓存 */
                    }
                  }
                }
                for (const modName of archiveNames) {
                  const discovered = discoverOwnArchiveIdsForMod(
                    modName,
                    prefix,
                    archiveNames,
                    archiveIds,
                    baselineManifest
                  )
                  for (const [id, sources] of discovered) {
                    if (!ownArchiveIdSet.has(id)) {
                      log(`[finally:baseline] ${modName} 定位 archiveId=${id} 来源=${sources.join(',')}`)
                    }
                    ownArchiveIdSet.add(id)
                  }
                }
                const finalManifestVerify = verifyTestRootManifestCleanup(
                  prefix,
                  archiveNames,
                  ownArchiveIdSet,
                  baselineManifest,
                  archiveAttempted
                )
                log(
                  `[finally:baseline] 测试根 manifest 清理核对: ${finalManifestVerify.summary}${baselinePreExistingNote ? `；${baselinePreExistingNote}` : ''}`
                )
                for (const issue of finalManifestVerify.issues) {
                  cleanupIssues.push(`finally 测试根 manifest 核对: ${issue}`)
                  log(`[finally:baseline] 问题: ${issue}`)
                }
              } catch (e) {
                cleanupIssues.push(`finally 测试根基线核对异常: ${String(e)}`)
                log(`[finally:ownRemote] 测试根基线核对异常: ${String(e)}`)
              }
            }
          }
        }
      } catch (e) {
        cleanupIssues.push(`finally 自有远端清理异常: ${String(e)}`)
        log(`[finally:ownRemote] 异常: ${String(e)}`)
      }
    } else if (win && app && originalCfg) {
      log('[finally:ownRemote] 未确认切到专用测试根，跳过远端清理以避免误写原始根')
    }

    // 2) 经 IPC 恢复原始非敏感配置（应用仍在运行；自有远端清理必须已完成）
    if (win && app && originalCfg) {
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
          const sg = await lz.setActiveGame(orig.activeGameId || 'zzz')
          const cfg = await lz.getConfig()
          const ca = cfg?.cloudArchive || {}
          return {
            success: r?.success === true,
            setActive: sg?.success === true,
            readback: {
              activeGameId: cfg?.activeGameId,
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
          res.readback.remoteBasePath !== ORIG_BASE ||
          res.readback.uploadLimitKBps !== ORIG_LIMIT ||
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

    // 2b) 恢复测试期间为隔离 auto-focus 而临时改动的 games[].hidden，并再次确保 activeGameId 回位；
    //     只经 config:updateGame 白名单键写入，不触碰游戏进程/路径或其他字段。
    if (win && app && origGameHidden) {
      const origHiddenSnapshot = origGameHidden
      try {
        const unrestrict = await win.evaluate(async (origHidden: Record<string, boolean | null>) => {
          const lz = (window as any).lz
          const cfg = await lz.getConfig()
          const games: any[] = Array.isArray(cfg?.games) ? cfg.games : []
          const changed: string[] = []
          const failed: string[] = []
          for (const g of games) {
            const wanted = origHidden[g.id] === true
            if ((g.hidden === true) === wanted) continue
            try {
              const r = await lz.updateGameConfig(g.id, { hidden: wanted })
              if (r?.success === true) changed.push(g.id)
              else failed.push(g.id)
            } catch {
              failed.push(g.id)
            }
          }
          const sg = await lz.setActiveGame('zzz')
          const after = await lz.getConfig()
          return {
            changed,
            failed,
            setActive: sg?.success === true,
            activeGameId: after?.activeGameId,
            hiddenAfter: Object.fromEntries((after?.games || []).map((g: any) => [g.id, g.hidden === true]))
          }
        }, origHiddenSnapshot)
        log(`[finally:games] 恢复 games[].hidden: ${JSON.stringify(unrestrict)}`)
        if (unrestrict.failed.length > 0) {
          cleanupIssues.push(`恢复 games[].hidden 失败: ${JSON.stringify(unrestrict.failed)}`)
        }
        const expectedHidden: Record<string, boolean> = {}
        for (const [gid, value] of Object.entries(origHiddenSnapshot)) {
          expectedHidden[gid] = value === true
        }
        const mismatch = Object.keys(expectedHidden).filter(
          (gid) => unrestrict.hiddenAfter[gid] !== expectedHidden[gid]
        )
        if (mismatch.length > 0) {
          cleanupIssues.push(`games[].hidden 恢复后 IPC 回读不一致: ${JSON.stringify(mismatch)} 期望=${JSON.stringify(expectedHidden)} 回读=${JSON.stringify(unrestrict.hiddenAfter)}`)
        }
        const missingOriginal = Object.keys(origHiddenSnapshot).filter(
          (gid) => origHiddenSnapshot[gid] === null
        )
        if (missingOriginal.length > 0) {
          // IPC 白名单只能写布尔值，无法删除字段；这里不算最终失败，退出确认后按磁盘原形删除恢复。
          log(
            `[finally:games] 原始 games[].hidden 缺失/非布尔（${JSON.stringify(missingOriginal)}），IPC 阶段仅按布尔 false 恢复；字段原形待 Electron 退出确认后按磁盘原值精确恢复`
          )
        }
        const extraHiddenKeys = Object.keys(unrestrict.hiddenAfter).filter(
          (gid) => !(gid in expectedHidden)
        )
        if (extraHiddenKeys.length > 0) {
          cleanupIssues.push(`games[].hidden 恢复后出现未捕获的游戏: ${JSON.stringify(extraHiddenKeys)}`)
        }
        if (!unrestrict.setActive || unrestrict.activeGameId !== 'zzz') {
          cleanupIssues.push(`恢复焦点隔离后 activeGameId 非 zzz: ${unrestrict.activeGameId}`)
        }
      } catch (e) {
        cleanupIssues.push(`恢复 games[].hidden 异常: ${String(e)}`)
        log(`[finally:games] 恢复 games[].hidden 异常: ${String(e)}`)
      }
    }

    // 3) 关闭自己启动的 Electron 实例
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
      // app.exit 调用返回不代表主进程已被回收：显式等 exit 事件，避免把存活子进程留给 worker teardown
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
      ownAppExitConfirmed = exited
    }

    // 3b) 确认 Electron 已退出后，按初始磁盘原形精确恢复 games[].hidden（IPC 白名单无法删除缺失字段）。
    //     未确认退出不覆写运行中配置，只如实记录 cleanupIssue。
    if (origDiskGameHidden && origGameHidden) {
      if (!app) {
        log('[finally:hiddenDisk] 未启动应用，跳过磁盘 games[].hidden 原形恢复')
      } else if (!ownAppExitConfirmed) {
        cleanupIssues.push(
          `Electron 未确认退出，拒绝覆写磁盘 config.json games[].hidden 原形（当前仍按运行中配置保留）`
        )
        log('[finally:hiddenDisk] 应用未确认退出，跳过磁盘 hidden 原形恢复以避免覆写运行中配置')
      } else {
        const diskRestore = restoreDiskGamesHiddenExact(origDiskGameHidden)
        log(
          `[finally:hiddenDisk] 退出确认后精确恢复磁盘 games[].hidden: ok=${diskRestore.ok} 回读=${JSON.stringify(diskRestore.hidden)} 初始=${JSON.stringify(origDiskGameHidden)}${diskRestore.error ? ` error=${diskRestore.error}` : ''}`
        )
        if (!diskRestore.ok) {
          cleanupIssues.push(
            `退出后磁盘 config.json games[].hidden 原形恢复失败: ${diskRestore.error || '未知错误'} 当前=${JSON.stringify(diskRestore.hidden)} 初始=${JSON.stringify(origDiskGameHidden)}`
          )
        }
      }
    }

    // 3) 清理本次合成目录 / 兄弟 stage|bak / WAL 及自有隔离文件（含本轮归档任务中途失败可能留下的自有现场）
    try {
      for (const id of ownTaskIds) {
        if (isValidArchiveId(id)) ownArchiveTaskIds.add(id)
      }
      const ownArchiveModKeys = new Set(archiveNames.map((n) => `${CHAR}::${n}`))
      for (const wal of scanOwnArchiveWalTransactions(ownArchiveModKeys)) {
        ownArchiveTaskIds.add(wal.txId)
      }
      const ownTxIds = new Set<string>([...ownWalTxIds, ...ownArchiveTaskIds].filter(isValidArchiveId))
      const extraOwnDirs = new Set<string>()
      for (const id of ownArchiveTaskIds) {
        if (!isValidArchiveId(id)) continue
        const siblings = walSiblingPaths(CHAR_DIR, id)
        extraOwnDirs.add(siblings.stageDir)
        extraOwnDirs.add(siblings.backupDir)
      }
      const removedDirs: string[] = []
      for (const dir of new Set([...ownDirs, ...extraOwnDirs])) {
        if (fs.existsSync(dir)) {
          fs.rmSync(dir, { recursive: true, force: true })
          removedDirs.push(dir)
        }
      }
      log(
        `[finally:dirs] 删除自身合成/备份/阶段目录 ${removedDirs.length} 个: ${JSON.stringify(removedDirs)}`
      )
      const ownWalPaths = new Set<string>()
      for (const id of ownTxIds) {
        ownWalPaths.add(path.join(WAL_DIR, `tx-${id}.json`))
        ownWalPaths.add(path.join(WAL_DIR, `tx-${id}.json.tmp`))
      }
      if (fs.existsSync(WAL_DIR)) {
        for (const name of fs.readdirSync(WAL_DIR)) {
          if (isOwnWalArtifactName(name, ownTxIds)) ownWalPaths.add(path.join(WAL_DIR, name))
        }
      }
      const preExistingWalSet = new Set(preExistingWalFiles)
      const removedWals: string[] = []
      for (const f of ownWalPaths) {
        const base = path.basename(f)
        if (preExistingWalSet.has(base)) {
          log(`[finally:wal] 跳过测试前已存在的同名文件（不误删）: ${base}`)
          continue
        }
        if (fs.existsSync(f)) {
          fs.rmSync(f, { force: true })
          removedWals.push(base)
        }
      }
      log(`[finally:wal] 删除自身 WAL/隔离文件: ${JSON.stringify(removedWals)}`)
      // 只清理自己的 taskId 对应临时文件（若残留）
      if (fs.existsSync(CLOUD_TMP_DIR)) {
        const tmpRemoved: string[] = []
        for (const f of fs.readdirSync(CLOUD_TMP_DIR)) {
          if ([...ownArchiveTaskIds].some((id) => f.includes(id))) {
            fs.rmSync(path.join(CLOUD_TMP_DIR, f), { recursive: true, force: true })
            tmpRemoved.push(f)
          }
        }
        log(`[finally:tmp] .lz_cloud_tmp 清理自身 taskId 临时文件: ${JSON.stringify(tmpRemoved)}；当前剩余=${JSON.stringify(fs.readdirSync(CLOUD_TMP_DIR))}`)
      } else {
        log('[finally:tmp] .lz_cloud_tmp 不存在')
      }
    } catch (err) {
      cleanupIssues.push(`清理合成目录/WAL 异常: ${String(err)}`)
      log(`[finally:dirs] 清理异常: ${String(err)}`)
    }

    // 4) 还原 presets.json / presets.json.bak
    if (presetsFixtureWritten) {
      try {
        fs.writeFileSync(PRESETS_PATH, origPresetsRaw as Buffer)
        if (origPresetsBakExisted && origPresetsBakRaw) {
          fs.writeFileSync(`${PRESETS_PATH}.bak`, origPresetsBakRaw)
        } else if (!origPresetsBakExisted) {
          fs.rmSync(`${PRESETS_PATH}.bak`, { force: true })
        }
        const nowSha = sha256File(PRESETS_PATH)
        const bakOk = origPresetsBakExisted
          ? fs.existsSync(`${PRESETS_PATH}.bak`) && sha256File(`${PRESETS_PATH}.bak`) === origPresetsBakSha
          : !fs.existsSync(`${PRESETS_PATH}.bak`)
        log(
          `[finally:presets] 已恢复 presets.json sha=${nowSha} 与原值一致=${nowSha === origPresetsSha}；presets.json.bak 恢复一致=${bakOk}`
        )
        if (nowSha !== origPresetsSha || !bakOk) {
          cleanupIssues.push('presets.json / .bak 字节恢复不一致')
        }
      } catch (err) {
        cleanupIssues.push(`恢复 presets.json 异常: ${String(err)}`)
        log(`[finally:presets] 异常: ${String(err)}`)
      }
    }

    // 5) 还原 cloud-cache 目录
    if (cacheSnapshotTaken) {
      try {
        fs.rmSync(CLOUD_CACHE_DIR, { recursive: true, force: true })
        fs.cpSync(cacheBackupDir, CLOUD_CACHE_DIR, { recursive: true, preserveTimestamps: true })
        const nowSnap = snapshotDir(CLOUD_CACHE_DIR)
        const same = sameSnapshot(nowSnap, origCacheSnap)
        log(
          `[finally:cache] 已恢复 cloud-cache 快照一致=${same}（当前文件数=${Object.keys(nowSnap).length} 原=${Object.keys(origCacheSnap).length}）`
        )
        if (!same) cleanupIssues.push('cloud-cache 恢复后快照不一致')
      } catch (err) {
        cleanupIssues.push(`恢复 cloud-cache 异常: ${String(err)}`)
        log(`[finally:cache] 异常: ${String(err)}`)
      }
    }

    // 6) 复核：真实 Mod、残留、磁盘配置、git 状态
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
      const realEnabledUnchanged =
        JSON.stringify([...enabledRealAfter].sort()) === JSON.stringify([...realEnabledBefore].sort())
      log(
        `[finally:verify] 真实已启用 Mod 集合未变=${realEnabledUnchanged} 当前=${JSON.stringify(enabledRealAfter)}`
      )
      if (!realEnabledUnchanged) cleanupIssues.push('真实已启用 Mod 集合发生变化')

      const ownResidues: string[] = []
      const ownTxIdsForVerify = new Set<string>(
        [...ownWalTxIds, ...ownArchiveTaskIds].filter(isValidArchiveId)
      )
      const ownTaskIdList = [...ownTxIdsForVerify]
      if (fs.existsSync(CHAR_DIR)) {
        for (const n of fs.readdirSync(CHAR_DIR)) {
          if (n.includes(runTag) || ownTaskIdList.some((id) => id.length > 0 && n.includes(id))) {
            ownResidues.push(n)
          }
        }
      }
      const ownWalArtifactsLeft = fs.existsSync(WAL_DIR)
        ? fs.readdirSync(WAL_DIR).filter((n) => isOwnWalArtifactName(n, ownTxIdsForVerify)).sort()
        : []
      const walResidues = fs.existsSync(WAL_DIR)
        ? fs.readdirSync(WAL_DIR).filter(
            (n) =>
              n.includes(runTag) ||
              ownTaskIdList.some((id) => id.length > 0 && n.includes(id)) ||
              ownWalArtifactsLeft.includes(n)
          )
        : []
      log(
        `[finally:verify] 本次前缀残留: 功能目录=${JSON.stringify(ownResidues)} cloud-wal=${JSON.stringify(walResidues)} 自有WAL/隔离文件残留=${JSON.stringify(ownWalArtifactsLeft)}`
      )
      if (ownResidues.length > 0 || walResidues.length > 0 || ownWalArtifactsLeft.length > 0) {
        cleanupIssues.push(
          `仍有本次前缀残留: dirs=${JSON.stringify(ownResidues)} wal=${JSON.stringify(walResidues)} ownWalArtifacts=${JSON.stringify(ownWalArtifactsLeft)}`
        )
      }

      const diskCfg = readDiskConfigSafe()
      const webdavMatches =
        typeof diskCfg.webdavUrl === 'string' &&
        originalCfg !== null &&
        diskCfg.webdavUrl === originalCfg.webdavUrl
      log(
        `[finally:verify] 磁盘 config.json 非敏感字段：activeGameId=${diskCfg.activeGameId} remoteBasePath=${diskCfg.remoteBasePath} uploadLimitKBps=${diskCfg.uploadLimitKBps} pauseWhenGameRunning=${diskCfg.pauseWhenGameRunning} webdavUrl 与测试前原值一致=${originalCfg ? webdavMatches : '(未捕获原值)'}`
      )
      if (
        diskCfg.activeGameId !== originalCfg?.activeGameId ||
        diskCfg.remoteBasePath !== ORIG_BASE ||
        diskCfg.uploadLimitKBps !== ORIG_LIMIT ||
        diskCfg.pauseWhenGameRunning !== originalCfg?.pauseWhenGameRunning ||
        (originalCfg && !webdavMatches)
      ) {
        cleanupIssues.push(`磁盘配置未恢复到原值: ${JSON.stringify({ ...diskCfg, webdavUrl: undefined })}`)
      }
      const diskHiddenAfter = readDiskGamesHidden()
      const diskHiddenMatches =
        diskHiddenAfter.ok &&
        origDiskGameHidden !== null &&
        hiddenMapKey(diskHiddenAfter.hidden) === hiddenMapKey(origDiskGameHidden)
      log(
        `[finally:verify] 磁盘 config.json games[].hidden: ${JSON.stringify(diskHiddenAfter.hidden)} 读取成功=${diskHiddenAfter.ok} 初始磁盘原值=${JSON.stringify(origDiskGameHidden)} 一致=${diskHiddenMatches}`
      )
      if (!diskHiddenMatches) {
        cleanupIssues.push(
          `磁盘 config.json games[].hidden 未恢复到初始原值: 当前=${JSON.stringify(diskHiddenAfter.hidden)} 初始=${JSON.stringify(origDiskGameHidden)}${diskHiddenAfter.error ? ` error=${diskHiddenAfter.error}` : ''}`
        )
      }
      const gitStatusAfter = execSync('git status --short', { cwd: WORKTREE, encoding: 'utf8' }).trim()
      log(`[finally:verify] worktree git status --short=${JSON.stringify(gitStatusAfter)}`)
      if (gitStatusAfter !== '') cleanupIssues.push(`worktree 出现未提交改动: ${gitStatusAfter}`)
    } catch (err) {
      cleanupIssues.push(`finally 复核异常: ${String(err)}`)
      log(`[finally:verify] 异常: ${String(err)}`)
    }

    log(`[finally] 问题列表（${cleanupIssues.length}）: ${JSON.stringify(cleanupIssues)}`)
    log('================ finally 恢复与清理 结束 ================')
  }

  if (failure) throw failure
  expect(cleanupIssues, `finally 清理/恢复存在问题: ${cleanupIssues.join('；')}`).toEqual([])
})

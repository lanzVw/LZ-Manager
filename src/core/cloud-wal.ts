import fs from 'fs'
import path from 'path'
import type { CloudErrorCode, WalPhase, WalQuarantinedFile, WalRecoveryItem, WalTransaction } from './types'
import { getCloudWalDir, getLocalAppDataBaseDir, LZ_APP_DATA_DIR_NAME, toWinLongPath } from './user-paths'

/**
 * 云端冷归档 WAL：事务持久化、同级兄弟目录原子交换与启动崩溃自愈。
 *
 * 为什么不用 queue.json：磁盘现场本身就是唯一真相，WAL 只记录“事务走到哪一步”，
 * 启动时按 phase + 实际目录存在性推导恢复动作，避免两份状态互相漂移。
 *
 * 所有目录操作统一经 toWinLongPath()，与 Mod 引擎的长路径口径一致。
 */

export const WAL_RETRY_DELAYS_MS = [200, 400, 800, 1600, 3200]
const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const WAL_PHASES = new Set<WalPhase>([
  'preparing',
  'uploading',
  'staging',
  'swapping',
  'swapped',
  'needs_manual_recovery'
])
const TX_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const WAL_FILE_PATTERN = /^tx-([A-Za-z0-9_-]{1,128})\.json$/

export type WalTransactionPatch = Partial<
  Pick<WalTransaction, 'phase' | 'manifestCommitted' | 'lastError' | 'tempArchivePath'>
>

/** 仅用于测试注入：默认使用真实 fs 与 setTimeout */
export interface WalFsHooks {
  renameFn?: (src: string, dest: string) => Promise<void>
  removeFn?: (target: string) => Promise<void>
  sleepFn?: (ms: number) => Promise<void>
  retryDelaysMs?: number[]
  /**
   * 归档清单已提交后，删除本地最后一份备份前核对远端归档内容。
   * WAL 不访问网络，由编排层注入；未提供时归档清理必须停在待核对状态，不能默认可信。
   */
  beforeCleanupArchive?: (tx: WalTransaction) => Promise<void>
}

export interface BeginWalTransactionInput {
  txId: string
  type: 'archive' | 'restore'
  gameId: string
  modKey: string
  modDir: string
  stageDir: string
  backupDir: string
  tempArchivePath?: string
  archiveId: string
  archiveSha256: string
  archiveSize: number
  unpackedSize: number
  unpackedFileCount: number
  contentFingerprint: string
  manifestCommitted?: boolean
}

export interface WalRecoverySummary {
  /** 已自动恢复并关闭 WAL 的事务 */
  recovered: string[]
  /** 必须人工介入、backupDir 原样保留的事务 */
  manual: WalRecoveryItem[]
  /** swapped 但 manifestCommitted=false，由 M3 service 幂等补提交后再 completeTransaction */
  pendingManifestCommit: string[]
  /** swapped 且清单已提交的归档，等待调用方核对远端内容后再 completeTransaction */
  pendingCommittedCleanup: string[]
  /** 损坏/非法而被跳过的事务文件名（已 warn，绝不静默当作空目录） */
  corrupt: string[]
  /** 已成功改名隔离的损坏 WAL；原名保留在 corrupt 中，隔离失败不会出现在这里 */
  quarantined: WalQuarantinedFile[]
}

export class CloudWalError extends Error {
  public readonly code: CloudErrorCode

  constructor(code: CloudErrorCode, message: string) {
    super(message)
    this.name = 'CloudWalError'
    this.code = code
  }
}

function nowIso(): string {
  return new Date().toISOString()
}

function assertSafeTxId(txId: string): void {
  if (typeof txId !== 'string' || !TX_ID_PATTERN.test(txId)) {
    throw new CloudWalError('CLOUD_INVALID_PATH', `非法 WAL 事务 ID: ${JSON.stringify(txId)}`)
  }
}

export function getWalDirPath(): string {
  return path.resolve(getCloudWalDir())
}

export function getWalFilePath(txId: string): string {
  assertSafeTxId(txId)
  return path.join(getWalDirPath(), `tx-${txId}.json`)
}

/** 生成与 modDir 同级的隐藏兄弟目录，供 stage/backup 使用 */
export function buildSiblingPaths(
  modDir: string,
  shortId: string
): { stageDir: string; backupDir: string } {
  if (typeof shortId !== 'string' || !TX_ID_PATTERN.test(shortId)) {
    throw new CloudWalError('CLOUD_INVALID_PATH', `非法 stage/backup 短 ID: ${JSON.stringify(shortId)}`)
  }
  const parent = path.dirname(path.resolve(modDir))
  return {
    stageDir: path.join(parent, `.__lzt_stage_${shortId}`),
    backupDir: path.join(parent, `.__lzt_bak_${shortId}`)
  }
}

/**
 * stage/backup 必须精确绑定当前事务：只校验“同父目录 + 保留前缀”不够，
 * 被篡改的 WAL 可指向另一个事务的合法兄弟目录，或把 modDir 本身写成 stage 以致清理时删掉原目录。
 */
export function assertSiblingPair(modDir: string, stageDir: string, backupDir: string, txId: string): void {
  const resolvedModDir = path.resolve(modDir)
  if (sameFsPath(stageDir, resolvedModDir) || sameFsPath(backupDir, resolvedModDir)) {
    throw new CloudWalError('CLOUD_INVALID_PATH', 'stageDir 与 backupDir 不能指向 modDir 本身')
  }
  const expected = buildSiblingPaths(resolvedModDir, txId)
  if (!sameFsPath(stageDir, expected.stageDir)) {
    throw new CloudWalError('CLOUD_INVALID_PATH', `stageDir 必须是绑定当前事务的同级兄弟目录: ${stageDir}`)
  }
  if (!sameFsPath(backupDir, expected.backupDir)) {
    throw new CloudWalError('CLOUD_INVALID_PATH', `backupDir 必须是绑定当前事务的同级兄弟目录: ${backupDir}`)
  }
}

function writeWalAtomic(tx: WalTransaction): void {
  const dir = getWalDirPath()
  fs.mkdirSync(toWinLongPath(dir), { recursive: true })
  const filePath = getWalFilePath(tx.txId)
  const tempPath = `${filePath}.tmp`
  const fd = fs.openSync(toWinLongPath(tempPath), 'w')
  try {
    fs.writeFileSync(fd, JSON.stringify(tx, null, 2), 'utf8')
    // fsync 后再 rename，确保掉电后不会出现半截 JSON
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  try {
    fs.renameSync(toWinLongPath(tempPath), toWinLongPath(filePath))
  } catch (err) {
    try { fs.rmSync(toWinLongPath(tempPath), { force: true }) } catch (_) { /* ignore */ }
    throw err
  }
}

function sameFsPath(a: string, b: string): boolean {
  const left = path.resolve(a)
  const right = path.resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/**
 * 临时包只能位于归档服务为该游戏 Mod 根创建的 `.lz_cloud_tmp`，或系统的 LocalAppData 回退目录，
 * 且文件名必须绑定本事务。只认父目录名字不够：任意目录下伪造同名 cloud_tmp 仍会诱骗清理逻辑删除受害者。
 * 这里只计算纯路径，不调用 resolveCloudTempRoot（它会建目录），隔离损坏 WAL 时不得产生新副作用。
 */
function isOwnedTempArchivePath(tempPath: unknown, txId: string, modDir: unknown): tempPath is string {
  if (typeof tempPath !== 'string' || tempPath.length === 0 || typeof modDir !== 'string' || !modDir) return false
  const resolved = path.resolve(tempPath)
  if (path.basename(resolved) !== `${txId}.7z`) return false
  // 真实 Mod 目录为 <modRoot>/<角色>/<Mod>，同卷临时根与角色目录同级。
  const gameModRoot = path.dirname(path.dirname(path.resolve(modDir)))
  const primaryRoot = path.join(gameModRoot, '.lz_cloud_tmp')
  const fallbackRoot = path.join(getLocalAppDataBaseDir(), LZ_APP_DATA_DIR_NAME, 'cache', 'cloud_tmp')
  const parent = path.dirname(resolved)
  return sameFsPath(parent, primaryRoot) || sameFsPath(parent, fallbackRoot)
}

function validateWal(value: any, fileName: string): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '不是 JSON 对象'
  const match = WAL_FILE_PATTERN.exec(fileName)
  if (!match) return '文件名不符合 tx-<txId>.json'
  if (value.schemaVersion !== 1) return `不支持的 schemaVersion: ${String(value.schemaVersion)}`
  if (value.txId !== match[1]) return 'txId 与文件名不一致'
  if (!TX_ID_PATTERN.test(value.txId)) return 'txId 含非法字符'
  if (value.type !== 'archive' && value.type !== 'restore') return 'type 非法'
  if (!WAL_PHASES.has(value.phase)) return `phase 非法: ${String(value.phase)}`
  for (const key of ['gameId', 'modKey', 'modDir', 'stageDir', 'backupDir', 'archiveId', 'archiveSha256', 'contentFingerprint']) {
    if (typeof value[key] !== 'string' || value[key].length === 0) return `${key} 缺失或为空`
  }
  for (const key of ['archiveSize', 'unpackedSize', 'unpackedFileCount']) {
    if (typeof value[key] !== 'number' || !Number.isFinite(value[key]) || value[key] < 0) {
      return `${key} 非法`
    }
  }
  if (typeof value.manifestCommitted !== 'boolean') return 'manifestCommitted 非法'
  if (typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string') {
    return 'createdAt/updatedAt 缺失'
  }
  if (value.tempArchivePath !== undefined && !isOwnedTempArchivePath(value.tempArchivePath, value.txId, value.modDir)) {
    return 'tempArchivePath 非法或越出受管临时目录'
  }
  return null
}

interface InvalidWalFile {
  name: string
  reason: string
}

function inspectWalFile(filePath: string): { tx: WalTransaction | null; reason?: string } {
  const fileName = path.basename(filePath)
  let parsed: any
  try {
    parsed = JSON.parse(fs.readFileSync(toWinLongPath(filePath), 'utf8'))
  } catch (err: any) {
    console.warn(`[cloud-wal] 跳过损坏的 WAL 文件 ${fileName}: ${err?.message || err}`)
    // 原因会进入恢复摘要，JSON.parse 的报错可能夹带原文片段，这里只给固定文案
    return { tx: null, reason: 'JSON 解析失败' }
  }
  const problem = validateWal(parsed, fileName)
  if (problem) {
    console.warn(`[cloud-wal] 跳过非法的 WAL 文件 ${fileName}: ${problem}`)
    return { tx: null, reason: problem }
  }
  return { tx: parsed as WalTransaction }
}

function parseWalFile(filePath: string): WalTransaction | null {
  return inspectWalFile(filePath).tx
}

function loadWalTransactions(): { valid: WalTransaction[]; corrupt: InvalidWalFile[] } {
  const dir = getWalDirPath()
  let names: string[]
  try {
    names = fs.readdirSync(toWinLongPath(dir))
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { valid: [], corrupt: [] }
    throw err
  }

  const valid: WalTransaction[] = []
  const corrupt: InvalidWalFile[] = []
  for (const name of names.sort()) {
    if (!WAL_FILE_PATTERN.test(name)) continue
    const inspected = inspectWalFile(path.join(dir, name))
    if (inspected.tx) valid.push(inspected.tx)
    else corrupt.push({ name, reason: inspected.reason || 'WAL 内容非法' })
  }
  return { valid, corrupt }
}

const QUARANTINED_WAL_RE = /^tx-([A-Za-z0-9_-]{1,128})\.json\.corrupt(?:\.\d+)?$/

/**
 * 损坏 WAL 不能静默删除：改名保留原文便于人工排查，同时移出 tx-*.json 扫描集合，
 * 避免每次启动重复告警或把它当空目录。重名时追加序号，绝不覆盖既存隔离现场。
 */
function quarantineWalFile(dir: string, fileName: string, reason: string): WalQuarantinedFile | null {
  let quarantinedName = `${fileName}.corrupt`
  let suffix = 1
  while (fs.existsSync(toWinLongPath(path.join(dir, quarantinedName)))) {
    quarantinedName = `${fileName}.corrupt.${suffix}`
    suffix += 1
  }
  try {
    fs.renameSync(toWinLongPath(path.join(dir, fileName)), toWinLongPath(path.join(dir, quarantinedName)))
  } catch (err: any) {
    console.warn(`[cloud-wal] 隔离损坏的 WAL 文件 ${fileName} 失败: ${err?.message || err}`)
    return null
  }
  console.warn(`[cloud-wal] 已隔离损坏的 WAL 文件 ${fileName} → ${quarantinedName}: ${reason}`)
  return { originalName: fileName, quarantinedName, reason }
}

/** 只读列出已隔离文件供队列状态/UI 展示；不读取损坏内容，不触碰原事务关联目录 */
export function listQuarantinedWalFiles(): WalQuarantinedFile[] {
  let names: string[]
  try {
    names = fs.readdirSync(toWinLongPath(getWalDirPath()))
  } catch (err: any) {
    if (err?.code === 'ENOENT') return []
    throw err
  }
  return names
    .filter((name) => QUARANTINED_WAL_RE.test(name))
    .sort()
    .map((quarantinedName) => ({
      originalName: quarantinedName.replace(/\.corrupt(?:\.\d+)?$/, ''),
      quarantinedName
    }))
}

export function beginTransaction(input: BeginWalTransactionInput): WalTransaction {
  assertSafeTxId(input.txId)
  const modDir = path.resolve(input.modDir)
  const stageDir = path.resolve(input.stageDir)
  const backupDir = path.resolve(input.backupDir)
  assertSiblingPair(modDir, stageDir, backupDir, input.txId)
  if (input.tempArchivePath !== undefined && !isOwnedTempArchivePath(input.tempArchivePath, input.txId, modDir)) {
    throw new CloudWalError('CLOUD_INVALID_PATH', '临时归档必须位于受管临时目录且以本事务 ID 命名')
  }

  const filePath = getWalFilePath(input.txId)
  if (fs.existsSync(toWinLongPath(filePath))) {
    // txId 由 UUID 生成，撞号说明调用方状态异常；覆盖会抹掉现场，必须拒绝
    throw new CloudWalError('CLOUD_INVALID_PATH', `WAL 事务已存在，拒绝覆盖: ${input.txId}`)
  }

  const now = nowIso()
  const tx: WalTransaction = {
    schemaVersion: 1,
    txId: input.txId,
    type: input.type,
    phase: 'preparing',
    gameId: input.gameId,
    modKey: input.modKey,
    modDir,
    stageDir,
    backupDir,
    tempArchivePath: input.tempArchivePath,
    archiveId: input.archiveId,
    archiveSha256: input.archiveSha256,
    archiveSize: input.archiveSize,
    unpackedSize: input.unpackedSize,
    unpackedFileCount: input.unpackedFileCount,
    contentFingerprint: input.contentFingerprint,
    manifestCommitted: input.manifestCommitted ?? false,
    createdAt: now,
    updatedAt: now
  }
  writeWalAtomic(tx)
  return tx
}

export function saveTransaction(tx: WalTransaction): WalTransaction {
  const next: WalTransaction = { ...tx, updatedAt: nowIso() }
  writeWalAtomic(next)
  return next
}

export function readTransaction(txId: string): WalTransaction | null {
  assertSafeTxId(txId)
  const filePath = getWalFilePath(txId)
  if (!fs.existsSync(toWinLongPath(filePath))) return null
  return parseWalFile(filePath)
}

export function patchTransaction(txId: string, patch: WalTransactionPatch): WalTransaction {
  const current = readTransaction(txId)
  if (!current) {
    throw new CloudWalError('CLOUD_INVALID_PATH', `WAL 事务不存在: ${txId}`)
  }
  return saveTransaction({ ...current, ...patch, txId: current.txId })
}

export function updatePhase(txId: string, phase: WalPhase, patch: WalTransactionPatch = {}): WalTransaction {
  return patchTransaction(txId, { ...patch, phase })
}

export function listPendingTransactions(): WalTransaction[] {
  return loadWalTransactions().valid
}

function deleteWal(txId: string): void {
  fs.rmSync(toWinLongPath(getWalFilePath(txId)), { force: true })
}

async function removePath(targetPath: string, hooks: WalFsHooks = {}): Promise<void> {
  if (hooks.removeFn) {
    await hooks.removeFn(targetPath)
    return
  }
  await fs.promises.rm(toWinLongPath(targetPath), { recursive: true, force: true })
}

/**
 * 临时包只允许删除普通文件：WAL 被篡改指向目录时，递归 rm 会误删用户数据。
 */
async function removeTempArchiveFile(targetPath: string, hooks: WalFsHooks = {}): Promise<void> {
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(toWinLongPath(targetPath))
  } catch (err: any) {
    if (err?.code === 'ENOENT') return
    console.warn(`[cloud-wal] 无法检查临时包 ${targetPath}: ${err?.message || err}`)
    return
  }
  if (!stat.isFile()) {
    console.warn(`[cloud-wal] 跳过删除非普通文件的临时包: ${targetPath}`)
    return
  }
  if (hooks.removeFn) {
    await hooks.removeFn(targetPath)
    return
  }
  await fs.promises.unlink(toWinLongPath(targetPath))
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function renameWithRetry(
  src: string,
  dest: string,
  hooks: WalFsHooks = {}
): Promise<void> {
  const from = toWinLongPath(src)
  const to = toWinLongPath(dest)
  const delays = hooks.retryDelaysMs ?? WAL_RETRY_DELAYS_MS
  const rename = hooks.renameFn ?? ((a: string, b: string) => fs.promises.rename(a, b))
  const sleep = hooks.sleepFn ?? defaultSleep

  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (err: any) {
      if (!RETRYABLE_CODES.has(err?.code) || attempt === delays.length) {
        throw err
      }
      await sleep(delays[attempt])
    }
  }
}

/**
 * 同级兄弟目录原子交换：modDir → backupDir，stageDir → modDir。
 * 成功时停在 swapped 并保留 backupDir，等 manifest 提交后再 completeTransaction；
 * 第二步失败自动回滚；回滚也失败则进入 needs_manual_recovery 且绝不删除 backupDir。
 */
export async function atomicSwapModDir(
  tx: WalTransaction,
  hooks: WalFsHooks = {}
): Promise<WalTransaction> {
  // WAL 可能被外部篡改；从磁盘读回后、任何 rename/remove 前复验兄弟约束
  const current = readTransaction(tx.txId)
  if (!current) {
    throw new CloudWalError('CLOUD_INVALID_PATH', `WAL 事务不存在: ${tx.txId}`)
  }
  assertSiblingPair(current.modDir, current.stageDir, current.backupDir, current.txId)
  patchTransaction(tx.txId, { phase: 'swapping', lastError: undefined })

  await renameWithRetry(current.modDir, current.backupDir, hooks)

  try {
    await renameWithRetry(current.stageDir, current.modDir, hooks)
  } catch (swapErr: any) {
    try {
      await renameWithRetry(current.backupDir, current.modDir, hooks)
    } catch (rollbackErr: any) {
      const message = `交换失败(${swapErr?.code || swapErr?.message})且回滚失败(${rollbackErr?.code || rollbackErr?.message})`
      patchTransaction(current.txId, {
        phase: 'needs_manual_recovery',
        lastError: message
      })
      throw new CloudWalError('CLOUD_MANUAL_RECOVERY_REQUIRED', message)
    }

    // 回滚成功：原目录已复位，stage 是废料；只有 stage 确实清掉才能关闭 WAL，否则留下 swapping 供即时清理/启动恢复重试
    try {
      await removePath(current.stageDir, hooks)
    } catch (cleanupErr: any) {
      console.warn(`[cloud-wal] 交换失败已回滚，但清理 stage 失败，保留 WAL 待重试: ${cleanupErr?.code || cleanupErr?.message || cleanupErr}`)
      throw swapErr
    }
    deleteWal(current.txId)
    throw swapErr
  }

  return patchTransaction(current.txId, { phase: 'swapped', lastError: undefined })
}

/**
 * manifest 已提交后收尾：清理 backupDir/tempArchivePath 并删除 WAL。
 * 幂等：WAL 已不存在时直接返回。
 */
export async function completeTransaction(txId: string, hooks: WalFsHooks = {}): Promise<void> {
  const tx = readTransaction(txId)
  if (!tx) return
  if (tx.phase !== 'swapped') {
    throw new CloudWalError(
      'CLOUD_INVALID_PATH',
      `WAL 事务尚未完成目录交换，不能收尾: ${txId} (phase=${tx.phase})`
    )
  }
  // WAL 可能被外部篡改；删除 backupDir 前复验兄弟约束，避免误删无关目录
  assertSiblingPair(tx.modDir, tx.stageDir, tx.backupDir, tx.txId)
  await removePath(tx.backupDir, hooks)
  if (tx.tempArchivePath) await removeTempArchiveFile(tx.tempArchivePath, hooks)
  deleteWal(txId)
}

/**
 * 任务失败/取消后即时丢弃尚未完成交换的事务，避免模型目录未动却把 stage/临时包留到下次启动。
 * 只清理能证明原目录仍完好的现场：任一目录形态不明确、备份已出现或清单已提交时返回 false，保留 WAL 走恢复。
 */
export async function discardUnswappedTransaction(txId: string, hooks: WalFsHooks = {}): Promise<boolean> {
  const tx = readTransaction(txId)
  if (!tx || tx.manifestCommitted) return false
  const unswappedPhase = tx.phase === 'preparing' || tx.phase === 'uploading' || tx.phase === 'staging'
  const firstRenameFailed = tx.phase === 'swapping'
  if (!unswappedPhase && !firstRenameFailed) return false
  assertSiblingPair(tx.modDir, tx.stageDir, tx.backupDir, tx.txId)
  // modDir 完好且 backupDir 没有任何条目才说明两重交换均未发生；不再靠 phase 单独推断，避免误删已完成交换的备份。
  // 不能只用 dirExists：同名普通文件或悬空链接同样占用 backup 路径，属于状态不明，必须保留现场。
  if (!dirExists(tx.modDir) || anyPathEntryExists(tx.backupDir)) return false
  if (tx.tempArchivePath) await removeTempArchiveFile(tx.tempArchivePath, hooks)
  await removePath(tx.stageDir, hooks)
  deleteWal(txId)
  return true
}

function pathExists(targetPath: string): boolean {
  return fs.existsSync(toWinLongPath(targetPath))
}

function anyPathEntryExists(targetPath: string): boolean {
  try {
    fs.lstatSync(toWinLongPath(targetPath))
    return true
  } catch (err: any) {
    // 只有确认不存在才可当作空位；权限/IO 异常无法证明，按占用处理
    return err?.code !== 'ENOENT'
  }
}

function dirExists(targetPath: string): boolean {
  try {
    return fs.statSync(toWinLongPath(targetPath)).isDirectory()
  } catch (_) {
    return false
  }
}

function toManualItem(tx: WalTransaction): WalRecoveryItem {
  return {
    txId: tx.txId,
    gameId: tx.gameId,
    modKey: tx.modKey,
    modDir: tx.modDir,
    backupDir: tx.backupDir,
    type: tx.type,
    lastError: tx.lastError || '目录交换状态异常，需要人工恢复',
    createdAt: tx.createdAt
  }
}

async function markManual(
  tx: WalTransaction,
  summary: WalRecoverySummary,
  message: string
): Promise<void> {
  const updated = patchTransaction(tx.txId, {
    phase: 'needs_manual_recovery',
    lastError: message
  })
  summary.manual.push(toManualItem(updated))
}

async function finishSwapped(
  tx: WalTransaction,
  summary: WalRecoverySummary,
  hooks: WalFsHooks
): Promise<void> {
  if (!tx.manifestCommitted) {
    // 清单补提交属于 M3 service；此处保留 WAL 与 backupDir，等它幂等续传
    summary.pendingManifestCommit.push(tx.txId)
    return
  }
  if (tx.type === 'archive') {
    if (!hooks.beforeCleanupArchive) {
      // 清单写入只证明“曾经上传并交换”，不证明远端字节此后未被截断或篡改；没有校验能力时不删备份
      summary.pendingCommittedCleanup.push(tx.txId)
      return
    }
    await hooks.beforeCleanupArchive(tx)
  }
  await removePath(tx.backupDir, hooks)
  if (tx.tempArchivePath) await removeTempArchiveFile(tx.tempArchivePath, hooks)
  deleteWal(tx.txId)
  summary.recovered.push(tx.txId)
}

async function recoverOne(
  tx: WalTransaction,
  summary: WalRecoverySummary,
  hooks: WalFsHooks
): Promise<void> {
  switch (tx.phase) {
    case 'preparing':
    case 'uploading':
    case 'staging': {
      // 原 Mod 未动；临时包与 stage 都是废料
      if (tx.tempArchivePath) await removeTempArchiveFile(tx.tempArchivePath, hooks)
      await removePath(tx.stageDir, hooks)
      deleteWal(tx.txId)
      summary.recovered.push(tx.txId)
      return
    }

    case 'swapping': {
      const modExists = dirExists(tx.modDir)
      const stageExists = pathExists(tx.stageDir)
      const backupExists = dirExists(tx.backupDir)

      if (!modExists && backupExists) {
        // 第一重 rename 已完成、第二重未完成：恢复原状优先
        try {
          await renameWithRetry(tx.backupDir, tx.modDir, hooks)
        } catch (err: any) {
          await markManual(
            tx,
            summary,
            `WAL 恢复失败：无法将备份目录还原为 Mod 目录（${err?.code || err?.message}）`
          )
          return
        }
        await removePath(tx.stageDir, hooks)
        if (tx.tempArchivePath) await removeTempArchiveFile(tx.tempArchivePath, hooks)
        deleteWal(tx.txId)
        summary.recovered.push(tx.txId)
        return
      }

      if (!modExists && !backupExists) {
        // 原目录与备份都不在，绝不能猜哪边是目标态
        await markManual(tx, summary, 'WAL 恢复失败：Mod 目录与备份目录均不存在')
        return
      }

      if (!stageExists && backupExists) {
        // 第二重 rename 已完成但 swapped 状态未落盘：补记状态，再按 swapped 规则处理
        const swapped = patchTransaction(tx.txId, { phase: 'swapped', lastError: undefined })
        await finishSwapped(swapped, summary, hooks)
        return
      }

      if (backupExists) {
        // modDir 完好却出现备份目录：无法判断哪份是目标态，留给人工确认
        console.warn(`[cloud-wal] 事务 ${tx.txId} 的 modDir 与 backupDir 同时存在，转人工恢复`)
        await markManual(tx, summary, 'Mod 目录与备份目录同时存在，需要人工确认目标态')
        return
      }

      // modDir 完好且无备份（第一重尚未发生）；stage 是废料
      await removePath(tx.stageDir, hooks)
      if (tx.tempArchivePath) await removeTempArchiveFile(tx.tempArchivePath, hooks)
      deleteWal(tx.txId)
      summary.recovered.push(tx.txId)
      return
    }

    case 'swapped':
      await finishSwapped(tx, summary, hooks)
      return

    case 'needs_manual_recovery':
      summary.manual.push(toManualItem(tx))
      return
  }
}

/**
 * 人工恢复按钮的归档型回滚：只把原目录还原到 modDir，然后放弃该事务。
 * 还原后的 modDir 是归档前/恢复前的原态，绝不能标成 swapped 交给清单续传，否则会把未归档的 Mod 错误登记为已归档。
 * 幂等：若 rename(backupDir → modDir) 后、删 WAL 前崩溃，再次调用只清理废料并删除 WAL。
 */
export async function rollbackManualTransaction(txId: string, hooks: WalFsHooks = {}): Promise<boolean> {
  const tx = readTransaction(txId)
  if (!tx || tx.phase !== 'needs_manual_recovery' || tx.manifestCommitted) return false
  assertSiblingPair(tx.modDir, tx.stageDir, tx.backupDir, tx.txId)
  const modExists = dirExists(tx.modDir)
  const backupExists = dirExists(tx.backupDir)
  // 两份同时存在或同时缺失都无法证明哪边是原目录；已提交清单的 manual 属于收尾重试，不能走回滚
  if (modExists === backupExists) return false
  if (!modExists) {
    await renameWithRetry(tx.backupDir, tx.modDir, hooks)
  }
  // 原始目录已经复位。残余 stage/temp 只是废料；清理失败不能让 WAL 永远停在无法重试的 manual。
  try {
    await removePath(tx.stageDir, hooks)
  } catch (err: any) {
    console.warn(`[cloud-wal] 人工回滚后清理 stage 失败（WAL 仍可关闭）: ${err?.code || err?.message || err}`)
  }
  if (tx.tempArchivePath) {
    try {
      await removeTempArchiveFile(tx.tempArchivePath, hooks)
    } catch (err: any) {
      console.warn(`[cloud-wal] 人工回滚后清理临时包失败（WAL 仍可关闭）: ${err?.code || err?.message || err}`)
    }
  }
  deleteWal(txId)
  return true
}

/**
 * 启动自愈入口：纯 WAL 驱动，返回已恢复、待清单补提交与人工恢复清单。
 * 单个事务的意外异常会转成人工项并保留 WAL，不会中断其它事务。
 */
export async function recoverPendingTransactions(
  hooks: WalFsHooks = {}
): Promise<WalRecoverySummary> {
  const summary: WalRecoverySummary = {
    recovered: [],
    manual: [],
    pendingManifestCommit: [],
    pendingCommittedCleanup: [],
    corrupt: [],
    quarantined: []
  }
  const loaded = loadWalTransactions()
  const dir = getWalDirPath()
  summary.corrupt = loaded.corrupt.map((item) => item.name)
  for (const bad of loaded.corrupt) {
    const moved = quarantineWalFile(dir, bad.name, bad.reason)
    if (moved) summary.quarantined.push(moved)
  }

  for (const tx of loaded.valid) {
    try {
      // 每条 WAL 在触碰任何路径前复验兄弟约束；被篡改的 WAL 只上报原文，不删关联目录
      assertSiblingPair(tx.modDir, tx.stageDir, tx.backupDir, tx.txId)
    } catch (err: any) {
      const fileName = `tx-${tx.txId}.json`
      console.warn(`[cloud-wal] 跳过不合规的 WAL 文件 ${fileName}: ${err?.message || err}`)
      summary.corrupt.push(fileName)
      const moved = quarantineWalFile(dir, fileName, '兄弟目录约束不合规')
      if (moved) summary.quarantined.push(moved)
      continue
    }
    try {
      await recoverOne(tx, summary, hooks)
    } catch (err: any) {
      // 仅写错误码会丢失“摘要不一致/备份占用”等人工处置线索；两段都是受控内部错误文本，不含凭据或远端地址
      const reason = err?.message || String(err)
      const message = `WAL 自愈异常：${typeof err?.code === 'string' && err.code ? `${err.code}: ` : ''}${reason}`
      try {
        await markManual(tx, summary, message)
      } catch (walErr: any) {
        // WAL 本身不可写时也要把现场报给前端，backupDir 保持原样
        summary.manual.push(toManualItem({ ...tx, lastError: message }))
        console.warn(`[cloud-wal] 写入人工恢复状态失败 ${tx.txId}: ${walErr?.message || walErr}`)
      }
    }
  }

  return summary
}

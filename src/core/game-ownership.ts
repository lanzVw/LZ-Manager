import path from 'path'
import type { GameConfig, GameProcessFingerprint, GameProcessInfo } from './types'

/**
 * 纯归属逻辑：不触碰 Electron / child_process / fs，只根据快照推导「哪个游戏、
 * 哪个进程是本应用刚启动的游戏本体」。任何无法可靠归属的情况都 fail-closed。
 */

/** 新进程创建时间相对启动时刻允许的提前量（系统计时与进程创建存在少量抖动） */
export const OWNERSHIP_CREATION_TOLERANCE_MS = 2000
/** 身份重验时创建时间允许的误差（与 helper 的 ±1s 保持一致） */
export const IDENTITY_CREATION_TOLERANCE_MS = 1000
/** 普通启动归属确认超时 */
export const LAUNCH_CONFIRM_TIMEOUT_MS = 90_000
/** EFMI 官方启动器模式需经加载器与官方启动器多次转发，放宽确认窗口 */
export const LAUNCH_CONFIRM_TIMEOUT_EFMI_OFFICIAL_MS = 180_000

const GAME_ID_MAP: Record<string, string> = {
  zzz: 'zzz',
  'zenless-zone-zero': 'zzz',
  zenlesszonezero: 'zzz',
  endfield: 'endfield',
  'arknights-endfield': 'endfield',
  arknightsendfield: 'endfield',
  'wuthering-waves': 'wuthering-waves',
  wutheringwaves: 'wuthering-waves',
  wuwa: 'wuthering-waves',
  'neverness-to-everness': 'neverness-to-everness',
  nevernesstoeverness: 'neverness-to-everness',
  nte: 'neverness-to-everness',
  htgame: 'neverness-to-everness',
  'honkai-star-rail': 'honkai-star-rail',
  honkaistarrail: 'honkai-star-rail',
  starrail: 'honkai-star-rail',
  hsr: 'honkai-star-rail',
  genshin: 'genshin',
  'genshin-impact': 'genshin',
  genshinimpact: 'genshin',
  gi: 'genshin',
  gimi: 'genshin',
  honkai3: 'honkai3',
  'honkai-impact-3rd': 'honkai3',
  hi3: 'honkai3'
}

/** 各游戏可结束的游戏本体候选进程名；不含任何启动器/加载器 */
const KNOWN_GAME_BODY_PROCESSES: Record<string, string[]> = {
  zzz: ['ZenlessZoneZero.exe', 'ZZZ.exe', 'ZenlessZoneZero_Data.exe'],
  endfield: ['Endfield.exe', 'EndfieldGame.exe'],
  'wuthering-waves': ['Client-Win64-Shipping.exe', 'Wuthering Waves.exe', 'WutheringWaves.exe'],
  'neverness-to-everness': ['HTGame.exe', 'HTGame-Win64-Shipping.exe', 'NevernessToEverness.exe'],
  'honkai-star-rail': ['StarRail.exe', 'StarRailBase.exe'],
  genshin: ['YuanShen.exe', 'GenshinImpact.exe'],
  honkai3: ['BH3.exe']
}

// 绝不能结束的进程：任何名称含这些片段的进程都视为启动器/加载器/管理器自身
const DENIED_NAME_PATTERNS: RegExp[] = [
  /launcher/i,
  /xxmi/i,
  /3dmigoto/i,
  /3dmgame/i,
  /electron/i,
  /lz[\s_-]?manager/i,
  /qaqm/i,
  /loader/i
]

const DENIED_EXACT_NAMES = new Set<string>([
  'ntelauncher.exe',
  'elevate.exe',
  'crashpad_handler.exe'
])

export interface GameOwnershipScope {
  valid: boolean
  /** 规范化后的游戏安装根目录（保留原始大小写）；无效时为空串 */
  gameRoot: string
  /** 小写、带 .exe 的白名单进程名 */
  processNames: string[]
  reason?: string
}

export interface ResolveGameOwnershipInput {
  scope: GameOwnershipScope
  processes: GameProcessInfo[]
  baselinePids: Iterable<number>
  startedAtMs: number
  expiresAt: number
  nowMs: number
  /** 普通权限直接 spawn 拿到的 PID；在满足全部归属条件时优先确认 */
  directPid?: number | null
}

export type GameOwnershipResolution =
  | { outcome: 'pending' }
  | { outcome: 'confirmed'; process: GameProcessInfo; fingerprint: GameProcessFingerprint }
  | { outcome: 'aborted'; reason: 'expired' | 'ambiguous' | 'invalid_scope' }

export function canonicalGameKey(id: string): string {
  if (!id) return ''
  const lower = String(id).toLowerCase().trim()
  return GAME_ID_MAP[lower] || lower
}

/**
 * 规范化 Windows 路径：统一反斜杠、去掉 \\?\ 前缀、折叠 . / ..、去尾部多余反斜杠。
 * 保留大小写；比较时统一转小写。
 */
export function normalizeWindowsPath(input: string): string {
  if (typeof input !== 'string') return ''
  let p = input.trim().replace(/\//g, '\\')
  if (!p) return ''
  if (/^\\\\\?\\UNC\\/i.test(p)) {
    p = '\\\\' + p.slice(8)
  } else if (p.startsWith('\\\\?\\')) {
    p = p.slice(4)
  }
  let norm = path.win32.normalize(p)
  if (norm !== '\\' && norm.length > 3 && norm.endsWith('\\')) {
    norm = norm.replace(/\\+$/, '')
  }
  return norm
}

export function normalizeProcessName(name: string): string {
  if (typeof name !== 'string') return ''
  return path.win32.basename(name.trim()).toLowerCase()
}

export function isDeniedProcessName(name: string): boolean {
  const n = normalizeProcessName(name)
  if (!n) return true
  if (DENIED_EXACT_NAMES.has(n)) return true
  return DENIED_NAME_PATTERNS.some((re) => re.test(n))
}

/** 只有带 .exe 且不在启动器/加载器/自身 denylist 中的进程名才可能被结束 */
export function isStoppableProcessName(name: string): boolean {
  const n = normalizeProcessName(name)
  if (!n || n.length <= 4 || !n.endsWith('.exe')) return false
  return !isDeniedProcessName(n)
}

export function isGameProcessNameAllowed(name: string, scope: GameOwnershipScope): boolean {
  if (!scope || !scope.valid) return false
  const n = normalizeProcessName(name)
  if (!isStoppableProcessName(n)) return false
  return scope.processNames.includes(n)
}

/**
 * 按路径段判断 filePath 是否位于 rootDir 之内（大小写不敏感）。
 * 不能只用字符串 startsWith：C:\Game2 会被误判为在 C:\Game 内。
 */
export function isPathInsideRoot(filePath: string, rootDir: string): boolean {
  const fileNorm = normalizeWindowsPath(filePath)
  const rootNorm = normalizeWindowsPath(rootDir)
  if (!fileNorm || !rootNorm) return false
  if (!path.win32.isAbsolute(fileNorm) || !path.win32.isAbsolute(rootNorm)) return false

  const fileLower = fileNorm.toLowerCase()
  const rootLower = rootNorm.toLowerCase()
  if (fileLower === rootLower) return false

  const rootPrefix = rootLower.endsWith('\\') ? rootLower : rootLower + '\\'
  if (!fileLower.startsWith(rootPrefix)) return false

  const rel = path.win32.relative(rootLower, fileLower)
  if (!rel || rel === '..' || rel.startsWith('..\\') || path.win32.isAbsolute(rel)) return false
  return true
}

function isSameOrInsidePath(candidatePath: string, rootDir: string): boolean {
  const candidate = normalizeWindowsPath(candidatePath).toLowerCase()
  const root = normalizeWindowsPath(rootDir).toLowerCase()
  if (!candidate || !root) return false
  if (candidate === root) return true
  const prefix = root.endsWith('\\') ? root : root + '\\'
  return candidate.startsWith(prefix)
}

/**
 * 拒绝危险 gameRoot：盘符根、UNC 共享根、Windows 系统目录（env SystemRoot/windir、
 * Windows/WinNT 以及其中任意 System32/SysWOW64 路径）。返回拒绝原因，合法时返回 null。
 */
function getForbiddenGameRootReason(gameRoot: string): string | null {
  const norm = normalizeWindowsPath(gameRoot)
  if (!norm) return 'game_root_invalid'
  if (/^[a-z]:\\?$/i.test(norm)) return 'game_root_drive_root'
  if (/^[a-z]:\\(windows|winnt)(\\|$)/i.test(norm)) return 'game_root_system_dir'
  const segments = norm.split('\\').filter(Boolean)
  if (segments.some((seg) => seg.toLowerCase() === 'system32' || seg.toLowerCase() === 'syswow64')) {
    return 'game_root_system_dir'
  }
  if (norm.startsWith('\\\\')) {
    const uncParts = norm.slice(2).split('\\').filter(Boolean)
    if (uncParts.length <= 2) return 'game_root_unc_root'
  }
  const envRoots = [process.env.SystemRoot, process.env.windir]
  for (const envRoot of envRoots) {
    if (envRoot && isSameOrInsidePath(norm, envRoot)) return 'game_root_system_dir'
  }
  return null
}

function rootFromGamePath(normalizedGamePath: string): string {
  const dir = path.win32.dirname(normalizedGamePath)
  const segments = dir.split('\\').filter(Boolean)
  if (
    segments.length >= 2 &&
    segments[segments.length - 1].toLowerCase() === 'win64' &&
    segments[segments.length - 2].toLowerCase() === 'binaries'
  ) {
    const gameRoot = path.win32.dirname(path.win32.dirname(dir))
    if (gameRoot && path.win32.isAbsolute(gameRoot)) return gameRoot
  }
  return dir
}

/**
 * 从 GameConfig 推导归属范围。gamePath 缺失/为空/相对路径/无目录 → scope 无效。
 */
export function deriveGameOwnershipScope(
  game: Pick<GameConfig, 'id' | 'gamePath'> | null | undefined
): GameOwnershipScope {
  const invalid = (reason: string): GameOwnershipScope => ({
    valid: false,
    gameRoot: '',
    processNames: [],
    reason
  })

  if (!game) return invalid('missing_game')
  const rawPath = typeof game.gamePath === 'string' ? game.gamePath.trim() : ''
  if (!rawPath) return invalid('missing_game_path')

  const normalized = normalizeWindowsPath(rawPath)
  if (!normalized || !path.win32.isAbsolute(normalized)) return invalid('game_path_not_absolute')

  const baseName = path.win32.basename(normalized)
  if (!baseName) return invalid('game_path_no_directory')

  const dir = path.win32.dirname(normalized)
  if (!dir || dir === '.' || dir === normalized) return invalid('game_path_no_directory')

  const gameRoot = rootFromGamePath(normalized)
  if (!gameRoot || !path.win32.isAbsolute(gameRoot)) return invalid('game_root_invalid')
  const forbiddenReason = getForbiddenGameRootReason(gameRoot)
  if (forbiddenReason) return invalid(forbiddenReason)

  const names = new Set<string>()
  const addName = (candidate: string) => {
    const n = normalizeProcessName(candidate)
    if (isStoppableProcessName(n)) names.add(n)
  }

  // 已知游戏只信任内置本体名单，避免伪装在安装目录里的任意 exe（如 notepad.exe）被纳入白名单；
  // 仅未知游戏用 gamePath 的 basename 兜底，且仍需通过 denylist。
  const key = canonicalGameKey(game.id || '')
  const knownNames = Object.prototype.hasOwnProperty.call(KNOWN_GAME_BODY_PROCESSES, key)
    ? KNOWN_GAME_BODY_PROCESSES[key]
    : null
  if (knownNames) {
    for (const candidate of knownNames) addName(candidate)
  } else {
    addName(baseName)
  }

  if (names.size === 0) return invalid('no_valid_process_names')

  return {
    valid: true,
    gameRoot,
    processNames: Array.from(names).sort()
  }
}

export function resolveOwnershipTimeoutMs(launchMode?: string | null): number {
  return (launchMode || '').trim().toUpperCase() === 'EFMI_OFFICIAL'
    ? LAUNCH_CONFIRM_TIMEOUT_EFMI_OFFICIAL_MS
    : LAUNCH_CONFIRM_TIMEOUT_MS
}

/**
 * 单个进程是否满足归属候选条件：
 * accessible、非基线、创建时间 >= startedAtMs - 2000、名称在白名单且
 * 完整 exe 路径位于安装根目录内（大小写不敏感、按路径段）。
 */
export function isOwnedGameProcessCandidate(
  proc: GameProcessInfo | null | undefined,
  scope: GameOwnershipScope,
  baselinePids: ReadonlySet<number>,
  startedAtMs: number
): boolean {
  if (!proc || !scope || !scope.valid) return false
  if (!Number.isInteger(proc.pid) || proc.pid <= 0) return false
  if (proc.accessible !== true) return false
  if (baselinePids.has(proc.pid)) return false
  if (!Number.isFinite(proc.creationTimeMs) || !Number.isFinite(startedAtMs)) return false
  if (proc.creationTimeMs < startedAtMs - OWNERSHIP_CREATION_TOLERANCE_MS) return false

  const name = normalizeProcessName(proc.name)
  if (!isGameProcessNameAllowed(name, scope)) return false

  const exeNorm = normalizeWindowsPath(proc.exePath)
  if (!exeNorm || !path.win32.isAbsolute(exeNorm)) return false
  const exeBase = path.win32.basename(exeNorm).toLowerCase()
  if (exeBase !== name) return false
  if (!isStoppableProcessName(exeBase)) return false
  if (!isPathInsideRoot(exeNorm, scope.gameRoot)) return false

  return true
}

export function toProcessFingerprint(proc: GameProcessInfo): GameProcessFingerprint {
  return {
    pid: proc.pid,
    processName: normalizeProcessName(proc.name),
    exePath: normalizeWindowsPath(proc.exePath),
    creationTimeMs: proc.creationTimeMs
  }
}

export type ProcessFingerprintStatus = 'present' | 'absent' | 'replaced' | 'unverifiable'

type FingerprintIdentityResult = 'match' | 'mismatch' | 'unverifiable'

function compareFingerprintIdentity(
  proc: GameProcessInfo | null | undefined,
  fingerprint: GameProcessFingerprint | null | undefined
): FingerprintIdentityResult {
  if (!proc || !fingerprint) return 'unverifiable'
  if (!Number.isInteger(proc.pid) || !Number.isInteger(fingerprint.pid)) return 'unverifiable'
  if (proc.pid !== fingerprint.pid) return 'mismatch'
  if (!Number.isFinite(proc.creationTimeMs) || !Number.isFinite(fingerprint.creationTimeMs)) {
    return 'unverifiable'
  }

  const procPath = normalizeWindowsPath(proc.exePath)
  const fpPath = normalizeWindowsPath(fingerprint.exePath)
  if (!procPath || !fpPath) return 'unverifiable'

  const procName = normalizeProcessName(proc.name)
  const fpName = normalizeProcessName(fingerprint.processName)
  if (!procName || !fpName) return 'unverifiable'

  if (Math.abs(proc.creationTimeMs - fingerprint.creationTimeMs) > IDENTITY_CREATION_TOLERANCE_MS) {
    return 'mismatch'
  }
  if (procPath.toLowerCase() !== fpPath.toLowerCase()) return 'mismatch'
  if (procName !== fpName) return 'mismatch'
  return 'match'
}

/**
 * 退出/强杀前重验进程身份：PID 相同、完整路径大小写不敏感相等、
 * 创建时间在 ±1 秒内，且当前快照必须 accessible。
 */
export function matchesProcessFingerprint(
  proc: GameProcessInfo | null | undefined,
  fingerprint: GameProcessFingerprint | null | undefined
): boolean {
  if (!proc || !fingerprint) return false
  if (proc.accessible !== true) return false
  return compareFingerprintIdentity(proc, fingerprint) === 'match'
}

/**
 * 对整份进程快照做四态分类，区分「确实退出」「PID 被复用」「进程存在但读不到身份」：
 * - present：PID 存在且可访问、身份匹配
 * - absent：快照里没有该 PID
 * - replaced：同 PID 可访问但身份不匹配（PID 复用）
 * - unverifiable：快照不可用、同 PID 条目不可访问或身份字段缺失，不能断定已退出
 */
export function classifyProcessFingerprint(
  processes: readonly GameProcessInfo[] | null | undefined,
  fingerprint: GameProcessFingerprint | null | undefined
): ProcessFingerprintStatus {
  if (!fingerprint || !Number.isInteger(fingerprint.pid) || fingerprint.pid <= 0) {
    return 'unverifiable'
  }
  if (!Array.isArray(processes)) return 'unverifiable'

  let sawUnverifiable = false
  let sawReplaced = false
  for (const proc of processes) {
    if (!proc || proc.pid !== fingerprint.pid) continue
    if (proc.accessible !== true) {
      sawUnverifiable = true
      continue
    }
    const result = compareFingerprintIdentity(proc, fingerprint)
    if (result === 'match') return 'present'
    if (result === 'unverifiable') sawUnverifiable = true
    else sawReplaced = true
  }
  if (sawUnverifiable) return 'unverifiable'
  if (sawReplaced) return 'replaced'
  return 'absent'
}

export function resolveGameOwnership(input: ResolveGameOwnershipInput): GameOwnershipResolution {
  const { scope, processes, baselinePids, startedAtMs, expiresAt, nowMs, directPid } = input

  if (!scope || !scope.valid) return { outcome: 'aborted', reason: 'invalid_scope' }
  if (!Number.isFinite(nowMs) || !Number.isFinite(expiresAt) || nowMs >= expiresAt) {
    return { outcome: 'aborted', reason: 'expired' }
  }

  const baseline = new Set<number>()
  if (baselinePids) {
    for (const pid of baselinePids) baseline.add(pid)
  }

  const candidates = (processes || []).filter((proc) =>
    isOwnedGameProcessCandidate(proc, scope, baseline, startedAtMs)
  )

  const confirm = (proc: GameProcessInfo): GameOwnershipResolution => ({
    outcome: 'confirmed',
    process: proc,
    fingerprint: toProcessFingerprint(proc)
  })

  if (typeof directPid === 'number' && Number.isInteger(directPid) && directPid > 0) {
    const direct = candidates.find((proc) => proc.pid === directPid)
    if (direct) return confirm(direct)
  }

  if (candidates.length === 0) return { outcome: 'pending' }
  if (candidates.length === 1) return confirm(candidates[0])
  return { outcome: 'aborted', reason: 'ambiguous' }
}

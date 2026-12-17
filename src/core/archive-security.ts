import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import type { ChildProcess } from 'child_process'
import type { CloudErrorCode } from './types'
import { isValidFreeDiskBytes } from './cloud-disk-space'
import { toWinLongPath } from './user-paths'

/**
 * 归档安全预检（从 gamebanana-service 抽离，供 GameBanana 安装与云端归档共用）。
 *
 * 为什么关闭 stdin：7za 在坏包/密码错误时会弹 `Enter password:`，只要 stdin 还在，
 * 子进程就永久阻塞；`stdio: ['ignore', ...]` 让它的标准输入直接指向空设备。
 *
 * 错误载体：`code` 为 `CLOUD_*`，细分原因在 `subCode`（如 SECURITY_PATH_TRAVERSAL）；
 * 旧实现直接暴露的 `SECURITY_*` code 已废弃。
 */

export interface InspectArchiveSecurityOptions {
  sevenZipPath?: string | null
  /** 默认 'zip'；传 '7z' 强制走 7za，'rar' 或 .rar 后缀走 UnRAR */
  format?: string
  signal?: AbortSignal
  /** 传入时携带 `-p${password}` */
  password?: string
  /** true 时附加 `-sccUTF-8` 与 `-y` */
  sccUtf8?: boolean
  /** 条目上限，默认 15000 */
  maxEntries?: number
  /** 路径深度上限，默认 12 */
  maxDepth?: number
  /** 所在卷剩余可用空间；提供时才做 4KB 簇对齐占盘预检 */
  freeDiskBytes?: number
  /** 簇大小，默认 4096 */
  clusterSize?: number
  /** 占盘比例阈值，默认 0.85 */
  maxDiskUsageRatio?: number
  /** 7za/UnRAR 预检输出缓冲上限，默认 32MiB；仅为测试可注入更小值 */
  maxPreflightOutputBytes?: number
  /** 仅作为 7za 子进程工作目录；缺省继承主进程 cwd，RAR 分支忽略 */
  cwd?: string
}

export interface InspectArchiveSecurityResult {
  safe: boolean
  entriesCount: number
  entries: Record<string, string>[]
  totalUnpackedBytes: number
  allocatedBytes: number
  maxDepthObserved: number
}

export class ArchiveSecurityError extends Error {
  public readonly code: CloudErrorCode
  public readonly subCode?: string
  public readonly entry?: Record<string, string>

  constructor(code: CloudErrorCode, message: string, subCode?: string, entry?: Record<string, string>) {
    super(message)
    this.name = 'ArchiveSecurityError'
    this.code = code
    this.subCode = subCode
    this.entry = entry
  }
}

const DEFAULT_MAX_ENTRIES = 15_000
const DEFAULT_MAX_DEPTH = 12
const DEFAULT_CLUSTER_SIZE = 4096
const DEFAULT_MAX_DISK_USAGE_RATIO = 0.85
const PRE_INSPECT_MAX_BUFFER = 32 * 1024 * 1024
const PASSWORD_ERROR_PATTERN = /Wrong password|Data Error in encrypted file|Can not open encrypted archive/i

/**
 * Resolve 7za executable path with fallback lookup
 * @param {string} [customPath]
 * @returns {string|null}
 */
export function resolve7zaPath(customPath: string | null = null): string | null {
  if (customPath && fs.existsSync(customPath)) {
    return customPath
  }
  const candidates = [
    path.join(process.resourcesPath || '', 'resources', 'binaries', '7za.exe'),
    path.join(process.resourcesPath || '', 'binaries', '7za.exe'),
    path.join(__dirname, '..', '..', 'resources', 'binaries', '7za.exe'),
    path.join(__dirname, 'resources', 'binaries', '7za.exe'),
    path.join(process.cwd(), 'resources', 'binaries', '7za.exe'),
    path.join(process.resourcesPath || '', '7za.exe')
  ]
  for (const cand of candidates) {
    if (cand && fs.existsSync(cand)) {
      return cand
    }
  }
  // 找不到时必须返回 null 让调用方明确报错，而不是返回一个肯定不存在的路径
  return null
}

export function resolveUnrarPath(customPath: string | null = null): string | null {
  if (customPath && fs.existsSync(customPath)) {
    return customPath
  }
  const candidates = [
    path.join(process.resourcesPath || '', 'resources', 'binaries', 'UnRAR.exe'),
    path.join(process.resourcesPath || '', 'binaries', 'UnRAR.exe'),
    path.join(__dirname, '..', '..', 'resources', 'binaries', 'UnRAR.exe'),
    path.join(__dirname, 'resources', 'binaries', 'UnRAR.exe'),
    path.join(process.cwd(), 'resources', 'binaries', 'UnRAR.exe'),
    path.join(process.resourcesPath || '', 'UnRAR.exe')
  ]
  return candidates.find((c) => c && fs.existsSync(c)) || null
}

/**
 * 递归检查目录内是否存在符号链接 / 硬链接式跳转（junction）。
 * RAR 预检无法完全覆盖链接条目，解压后在文件系统层面兜底：
 * 发现任何链接立即拒绝安装，防止恶意压缩包把内容写到 Mod 目录之外。
 */
export function assertNoLinksInDir(dir: string): void {
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch (_) {
      continue
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      let isLink = entry.isSymbolicLink()
      if (!isLink) {
        // junction 在部分 Node 版本不表现为 symlink，用 readlink 探测兜底
        try {
          fs.readlinkSync(full)
          isLink = true
        } catch (_) {
          /* 非链接 */
        }
      }
      if (isLink) {
        throw new Error(`压缩包内包含符号链接/联接点条目，已拒绝安装: ${path.relative(dir, full)}`)
      }
      if (entry.isDirectory()) {
        stack.push(full)
      }
    }
  }
}

/**
 * 把命令输出中的密码与 `-p<password>` 统一替换为 `-p***`。
 * 任何进入 Error / 日志的 stderr 都必须先过这里。
 */
export function redactSecretError(text: string, secrets: Array<string | null | undefined> = []): string {
  let out = String(text ?? '')
  for (const secret of secrets) {
    if (!secret) continue
    out = out.split(`-p${secret}`).join('-p***')
    out = out.split(secret).join('-p***')
  }
  return out.replace(/-p[^\s"']+/g, '-p***')
}

interface RunChildResult {
  stdout: string
  stderr: string
  code: number | null
}

/** spawn 且关闭 stdin；abort 时杀掉子进程并抛 AbortError（与 execFile 的 signal 行为一致） */
function runChild(
  bin: string,
  args: string[],
  signal?: AbortSignal,
  maxOutputBytes: number = PRE_INSPECT_MAX_BUFFER,
  cwd?: string
): Promise<RunChildResult> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess
    try {
      // 切换 cwd 后相对可执行路径会按新目录解析，先按调用方 cwd 固化为绝对路径
      const spawnBin = cwd ? path.resolve(bin) : bin
      child = spawn(spawnBin, args, {
        ...(cwd ? { cwd: toWinLongPath(cwd) } : {}),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true
      })
    } catch (err) {
      reject(err)
      return
    }

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let totalBytes = 0
    let settled = false

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
    }
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const onAbort = () => {
      child.kill()
      const err: any = new Error('The operation was aborted')
      err.name = 'AbortError'
      fail(err)
    }

    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    const onChunk = (target: Buffer[]) => (chunk: Buffer) => {
      totalBytes += chunk.length
      if (totalBytes > maxOutputBytes) {
        child.kill()
        // 输出体量本身失控也按条目过多拒绝，避免把整份 listing 读进内存
        fail(new ArchiveSecurityError(
          'CLOUD_ARCHIVE_SECURITY_REJECTED',
          `[安全拦截] 预检输出超过 ${maxOutputBytes} 字节上限`,
          'SECURITY_TOO_MANY_ENTRIES'
        ))
        return
      }
      target.push(Buffer.from(chunk))
    }
    child.stdout?.on('data', onChunk(stdoutChunks))
    child.stderr?.on('data', onChunk(stderrChunks))
    child.on('error', (err) => fail(err))
    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        code
      })
    })
  })
}

function parse7zaListing(stdout: string): Record<string, string>[] {
  const entries: Record<string, string>[] = []
  const lines = stdout.split(/\r?\n/)
  let inEntries = false
  let current: Record<string, string> | null = null

  for (const line of lines) {
    if (line.startsWith('----------')) {
      inEntries = true
      current = {}
      continue
    }
    if (!inEntries) continue

    if (line.trim() === '') {
      if (current && current.Path) {
        entries.push(current)
        current = {}
      }
      continue
    }

    const eqIdx = line.indexOf(' = ')
    if (eqIdx !== -1) {
      const key = line.substring(0, eqIdx).trim()
      const val = line.substring(eqIdx + 3).trim()
      if (key === 'Path' && current!.Path) {
        entries.push(current!)
        current = {}
      }
      current![key] = val
    }
  }
  if (current && current.Path) {
    entries.push(current)
  }
  return entries
}

function map7zaFailure(result: RunChildResult, password?: string): ArchiveSecurityError {
  const stderr = redactSecretError(result.stderr, [password])
  const detail = stderr.trim().slice(0, 2000)
  if (result.code === 2 && PASSWORD_ERROR_PATTERN.test(stderr)) {
    return new ArchiveSecurityError(
      'CLOUD_WRONG_PASSWORD',
      `7za 预检失败：归档密码错误或加密文件头无法解密${detail ? `（${detail}）` : ''}`
    )
  }
  return new ArchiveSecurityError(
    'CLOUD_7ZA_FAILED',
    `7za 预检执行失败（退出码 ${result.code ?? 'null'}）${detail ? `：${detail}` : ''}`
  )
}

function entrySegments(relPath: string): string[] {
  return relPath.split(/[/\\]+/).filter(Boolean)
}

/**
 * 4. 7za Security Pre-Inspection
 * Runs `7za l -slt <archive>` and validates every entry:
 * - NO ../ or ..\\ traversal
 * - NO absolute paths (/, \\, C:, UNC)
 * - NO Alternate Data Stream colons (:)
 * - NO Symlinks or Hardlinks (Attributes L, lrwxrwxrwx, Symbolic Link property)
 *
 * 兼容旧的四参位置签名 `(archivePath, sevenZipPath, format, signal)`。
 */
export async function inspectArchiveSecurity(
  archivePath: string,
  optionsOrSevenZipPath?: InspectArchiveSecurityOptions | string | null,
  format?: string,
  signal?: AbortSignal
): Promise<InspectArchiveSecurityResult> {
  if (!fs.existsSync(archivePath)) {
    throw new Error(`待预检的归档文件不存在: ${archivePath}`)
  }

  // 旧位置签名（第二参为路径字符串 / null）与 options 形态的默认上限不同：
  // GameBanana 既有安装路径必须零行为变化，条数/深度上限只约束云归档（T11），
  // 因此只在调用方显式使用 options 对象形态时才套用 15000/12。
  const isLegacySignature = typeof optionsOrSevenZipPath === 'string' || optionsOrSevenZipPath == null
  let options: InspectArchiveSecurityOptions
  if (typeof optionsOrSevenZipPath === 'string') {
    options = { sevenZipPath: optionsOrSevenZipPath, format, signal }
  } else if (optionsOrSevenZipPath == null) {
    options = { sevenZipPath: undefined, format, signal }
  } else {
    options = { ...optionsOrSevenZipPath }
    if (options.format === undefined) options.format = format
    if (options.signal === undefined) options.signal = signal
  }

  const maxEntries = options.maxEntries ?? (isLegacySignature ? Infinity : DEFAULT_MAX_ENTRIES)
  const maxDepth = options.maxDepth ?? (isLegacySignature ? Infinity : DEFAULT_MAX_DEPTH)
  const clusterSize = options.clusterSize && options.clusterSize > 0
    ? options.clusterSize
    : DEFAULT_CLUSTER_SIZE
  const maxDiskUsageRatio = options.maxDiskUsageRatio ?? DEFAULT_MAX_DISK_USAGE_RATIO

  const fmt = options.format ?? 'zip'
  const isRar = fmt === 'rar' || archivePath.toLowerCase().endsWith('.rar')
  let entries: Record<string, string>[]

  if (isRar) {
    const unrarBin = resolveUnrarPath()
    if (!unrarBin) {
      throw new Error('未找到用于解压 RAR 格式的 UnRAR.exe 可执行文件')
    }
    const unrarArgs = ['vb']
    if (options.password !== undefined) {
      unrarArgs.push(`-p${options.password}`)
    }
    unrarArgs.push(archivePath)
    const result = await runChild(unrarBin, unrarArgs, options.signal, options.maxPreflightOutputBytes)
    if (result.code !== 0) {
      const detail = redactSecretError(result.stderr, [options.password]).trim()
      throw new ArchiveSecurityError(
        'CLOUD_7ZA_FAILED',
        `UnRAR 预检执行失败: ${detail || `退出码 ${result.code}`}`
      )
    }
    entries = result.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => ({ Path: l }))
  } else {
    const bin = resolve7zaPath(options.sevenZipPath ?? null)
    if (!bin || !fs.existsSync(bin)) {
      throw new Error(`7za.exe 可执行文件未找到: ${bin}`)
    }

    const args = ['l', '-slt']
    if (options.password !== undefined) {
      args.push(`-p${options.password}`)
    }
    if (options.sccUtf8) {
      args.push('-sccUTF-8', '-y')
    }
    args.push(toWinLongPath(archivePath))

    const result = await runChild(
      bin,
      args,
      options.signal,
      options.maxPreflightOutputBytes,
      options.cwd
    )
    if (result.code !== 0) {
      throw map7zaFailure(result, options.password)
    }
    entries = parse7zaListing(result.stdout)
  }

  if (entries.length === 0) {
    throw new ArchiveSecurityError(
      'CLOUD_ARCHIVE_SECURITY_REJECTED',
      '压缩包为空或无法识别内部文件条目',
      'SECURITY_EMPTY_ARCHIVE'
    )
  }

  if (entries.length > maxEntries) {
    throw new ArchiveSecurityError(
      'CLOUD_ARCHIVE_SECURITY_REJECTED',
      `[安全拦截] 压缩包内文件条目过多: ${entries.length} > ${maxEntries}`,
      'SECURITY_TOO_MANY_ENTRIES'
    )
  }

  let totalUnpackedBytes = 0
  let allocatedBytes = 0
  let maxDepthObserved = 0

  // Perform rigorous security inspection for every entry
  for (const entry of entries) {
    const relPath = entry.Path
    if (!relPath) continue

    // 1. Path traversal check (../, ..\, or path segment equals '..')
    const segments = relPath.split(/[/\\]/)
    if (
      segments.some((seg) => seg === '..') ||
      relPath.includes('../') ||
      relPath.includes('..\\')
    ) {
      throw new ArchiveSecurityError(
        'CLOUD_ARCHIVE_SECURITY_REJECTED',
        `[安全拦截] 压缩包内包含非法路径穿越条目: "${relPath}"`,
        'SECURITY_PATH_TRAVERSAL',
        entry
      )
    }

    // 2. Absolute path check (starts with /, \, Windows drive letter, UNC)
    if (
      relPath.startsWith('/') ||
      relPath.startsWith('\\') ||
      /^[a-zA-Z]:/.test(relPath) ||
      /^\\\\/.test(relPath)
    ) {
      throw new ArchiveSecurityError(
        'CLOUD_ARCHIVE_SECURITY_REJECTED',
        `[安全拦截] 压缩包内包含绝对路径条目: "${relPath}"`,
        'SECURITY_ABSOLUTE_PATH',
        entry
      )
    }

    // 3. Alternate Data Streams (ADS) colon check
    if (relPath.includes(':')) {
      throw new ArchiveSecurityError(
        'CLOUD_ARCHIVE_SECURITY_REJECTED',
        `[安全拦截] 压缩包内包含冒号 (可能包含 Windows ADS 伪装或特殊流): "${relPath}"`,
        'SECURITY_ADS_COLON',
        entry
      )
    }

    // 4. Null byte and illegal control characters check
    if (/[\x00-\x1F]/.test(relPath)) {
      throw new ArchiveSecurityError(
        'CLOUD_ARCHIVE_SECURITY_REJECTED',
        `[安全拦截] 压缩包内包含控制字符或空字节: "${relPath}"`,
        'SECURITY_CONTROL_CHAR',
        entry
      )
    }

    // 5. Path normalization sandbox escape check
    const normalized = path.normalize(relPath)
    if (normalized.startsWith('..') || path.isAbsolute(normalized)) {
      throw new ArchiveSecurityError(
        'CLOUD_ARCHIVE_SECURITY_REJECTED',
        `[安全拦截] 路径规范化检测逃逸沙箱: "${relPath}"`,
        'SECURITY_SANDBOX_ESCAPE',
        entry
      )
    }

    // 6. Symlink & Hardlink check
    const isSymlinkAttr =
      (entry.Attributes && entry.Attributes.includes('L')) ||
      (entry.Attributes && entry.Attributes.trim().startsWith('l')) ||
      entry['Symbolic Link'] ||
      entry['Hard Link'] ||
      entry['Is Symbolic Link'] === '+' ||
      entry['Is Hard Link'] === '+' ||
      (entry.Characteristics && entry.Characteristics.toLowerCase().includes('symlink'))

    if (isSymlinkAttr) {
      throw new ArchiveSecurityError(
        'CLOUD_ARCHIVE_SECURITY_REJECTED',
        `[安全拦截] 压缩包内包含被禁用的符号链接或硬链接条目: "${relPath}"`,
        'SECURITY_LINK_FORBIDDEN',
        entry
      )
    }

    // 7. 条目数与路径深度上限
    const depth = entrySegments(relPath).length
    if (depth > maxDepthObserved) maxDepthObserved = depth
    if (depth > maxDepth) {
      throw new ArchiveSecurityError(
        'CLOUD_ARCHIVE_SECURITY_REJECTED',
        `[安全拦截] 压缩包内路径深度超限: "${relPath}" (${depth} > ${maxDepth})`,
        'SECURITY_DEPTH_EXCEEDED',
        entry
      )
    }

    // 8. 4KB 簇对齐占盘估算（大小 <= 0 或目录条目计 0）
    const isFolder = entry.Folder === '+' || relPath.endsWith('/') || relPath.endsWith('\\')
    const size = Number(entry.Size)
    if (!isFolder && Number.isFinite(size) && size > 0) {
      totalUnpackedBytes += size
      allocatedBytes += Math.ceil(size / clusterSize) * clusterSize
    }
  }

  if (options.freeDiskBytes !== undefined && !isValidFreeDiskBytes(options.freeDiskBytes)) {
    throw new ArchiveSecurityError(
      'CLOUD_DISK_SPACE_CHECK_UNAVAILABLE',
      '无法确认解压目标所在磁盘的剩余空间，已拒绝继续解压预检'
    )
  }
  if (options.freeDiskBytes !== undefined && allocatedBytes > options.freeDiskBytes * maxDiskUsageRatio) {
    throw new ArchiveSecurityError(
      'CLOUD_DISK_SPACE_INSUFFICIENT',
      `[磁盘空间不足] 解压需要约 ${allocatedBytes} 字节（可用 ${options.freeDiskBytes} 字节）`
    )
  }

  return {
    safe: true,
    entriesCount: entries.length,
    entries,
    totalUnpackedBytes,
    allocatedBytes,
    maxDepthObserved
  }
}

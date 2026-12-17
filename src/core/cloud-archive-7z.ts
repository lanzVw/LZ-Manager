import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import { spawn } from 'child_process'
import type { ChildProcess } from 'child_process'
import {
  ArchiveSecurityError,
  assertNoLinksInDir,
  inspectArchiveSecurity,
  redactSecretError,
  resolve7zaPath
} from './archive-security'
import { isValidFreeDiskBytes, probeFreeDiskBytes } from './cloud-disk-space'
import { resolvePathInsideRoot, toWinLongPath } from './user-paths'

/**
 * 云端冷归档的 7za 打包 / 指纹 / 沙箱解压封装。
 *
 * 本模块只负责单次文件操作，不持有 WAL、队列或 IPC 状态；临时包、stageDir 与清单文件
 * 均由调用方在短工作目录中给出，避免把临时产物写进 Mod 目录后被二次扫描。
 *
 * 安全约束：所有 7za 调用关闭 stdin（坏包/密码错误时 7za 会等待 `Enter password:`），
 * 任何进入异常或日志的 stderr 都必须先经 redactSecretError 把密码替换为 `-p***`。
 */

const PASSWORD_ERROR_PATTERN = /Wrong password|Data Error in encrypted file|Can not open encrypted archive/i
const IMAGE_EXT_PATTERN = /\.(png|jpe?g|webp|gif|bmp)$/i
const LZ_IMAGES_DIR_NAME = '.lz_images'
const DEFAULT_MAX_ENTRIES = 15_000
const DEFAULT_MAX_DEPTH = 12
const DEFAULT_CLUSTER_SIZE = 4096
const MAX_7ZA_OUTPUT_BYTES = 32 * 1024 * 1024
const EXTRACT_WORK_DIR_PREFIX = 'lz7z-'

let extractWorkDir: string | null = null

/**
 * 预检与解压共用的进程级短工作目录：主进程 cwd、modDir、stageDir 与 cloud_tmp 都可能很长或非空，
 * 不能作为 7za 的 cwd。取消/输出超限时包装器会立即 reject，Windows 上被杀子进程可能短暂占用
 * cwd 导致 EBUSY，所以不在单次 extract 的 finally 里删除，只在进程退出时 best-effort 清理。
 */
function getExtractWorkDir(): string {
  if (extractWorkDir) return extractWorkDir
  let created: string
  try {
    created = fs.mkdtempSync(toWinLongPath(path.join(os.tmpdir(), EXTRACT_WORK_DIR_PREFIX)))
  } catch (err: any) {
    throw new Error(
      `无法创建 7za 专用临时工作目录（不会回退继承主进程 cwd）: ${err?.message ?? String(err)}`,
      { cause: err }
    )
  }
  extractWorkDir = created
  process.once('exit', () => {
    const dir = extractWorkDir
    extractWorkDir = null
    if (!dir) return
    try {
      fs.rmSync(toWinLongPath(dir), { recursive: true, force: true })
    } catch (_) {
      // 进程退出阶段子进程句柄可能尚未释放，清理失败不得影响退出
    }
  })
  return created
}

/**
 * 封面候选顺序与 mod-engine 的 inspectModFolder 保持一致。
 * 候选只取 Mod 根目录文件与 `.lz_images/` 直接子文件；纹理过滤判据在 mod-engine
 * 未导出，且反向依赖更高层的 mod-engine 不符合分层，因此在这里复制等效实现
 * （出处：src/core/mod-engine.ts:18-90，使用点见 :899-933）。
 */
const AUTO_COVER_PATTERNS = [
  /^_cover\.(png|jpg|jpeg|webp)$/i,
  /^cover\.(png|jpg|jpeg|webp)$/i,
  /^preview\.(png|jpg|jpeg|webp)$/i,
  /^preview[-_]?0?1\.(png|jpg|jpeg|webp)$/i,
  /^thumb\.(png|jpg|jpeg|webp)$/i,
  /^preview[-_]/i,
  /cover/i,
  /preview/i,
  /thumb/i
]

export interface ModAssetFile {
  relPath: string
  size: number
  mtimeMs: number
}

export interface ModAssetClassification {
  /** 本地瘦身保留的轻资产；包含 `.lz_images` 目录标记与其中文件 */
  preserveRelPaths: string[]
  /** 参与指纹与空包拦截的业务重资产 */
  payloadRelPaths: string[]
  /** 写入 .7z 的完整目录清单（payload + preserve 中真实存在的文件） */
  packRelPaths: string[]
  payloadFileCount: number
  unpackedSize: number
  contentFingerprint: string
  /** 因符号链接/联接点被跳过的条目数；仅统计，不改变“不打包”的行为 */
  skippedLinkCount: number
}

export interface PackModArchiveOptions {
  modDir: string
  /** 调用方给定的临时 .7z 路径；不得位于 modDir 内，且调用前必须不存在 */
  archivePath: string
  password: string
  sevenZipPath?: string | null
  /** 由配置层注入；本模块不设缺省，避免打包策略悄悄漂移 */
  compressionLevel: 0 | 1 | 3
  /** 清单文件路径，缺省为 `${archivePath}.listfile.txt` */
  listFilePath?: string
  signal?: AbortSignal
}

export interface PackModArchiveResult {
  archivePath: string
  sha256: string
  archiveSize: number
  unpackedSize: number
  unpackedFileCount: number
  contentFingerprint: string
}

export interface ExtractModArchiveOptions {
  archivePath: string
  stageDir: string
  password: string
  sevenZipPath?: string | null
  signal?: AbortSignal
  /** 所在卷剩余可用空间；缺省时先异步 statfs、失败回退 statfsSync，取不到则拒绝启动解压 */
  freeDiskBytes?: number
  maxEntries?: number
  maxDepth?: number
}

export interface ExtractModArchiveResult {
  entriesCount: number
  totalUnpackedBytes: number
  allocatedBytes: number
  maxDepthObserved: number
}

interface Run7zaResult {
  code: number | null
  stdout: string
  stderr: string
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

/**
 * 密码会直接拼进 argv，换行/NUL 既会破坏参数也会污染日志；空密码等于没加密。
 * 这两个错误码由 §4.2.4 规定：缺失用 CLOUD_SECRETS_MISSING，形态非法按不可用密码处理。
 */
export function assertArchivePassword(password: string | null | undefined): string {
  if (typeof password !== 'string' || password.length === 0) {
    throw new ArchiveSecurityError('CLOUD_SECRETS_MISSING', '云归档密码未配置，已拒绝打包或解压')
  }
  if (/[\r\n\0]/.test(password)) {
    throw new ArchiveSecurityError('CLOUD_WRONG_PASSWORD', '云归档密码包含换行或 NUL 字符，已拒绝使用')
  }
  return password
}

/** 把参数中的 `-p<密码>` 与密码明文替换为 `-p***`，供日志与 WAL lastError 使用 */
export function sanitize7zArgs(
  args: readonly string[],
  secrets: Array<string | null | undefined> = []
): string[] {
  return args.map((arg) => redactSecretError(arg, secrets))
}

function hashPayloadEntries(entries: ModAssetFile[]): string {
  const sorted = [...entries].sort((a, b) => compareStrings(a.relPath, b.relPath))
  const hash = crypto.createHash('sha256')
  for (const entry of sorted) {
    hash.update(`${entry.relPath}\0${entry.size}\0${Math.trunc(entry.mtimeMs)}\n`, 'utf8')
  }
  return hash.digest('hex')
}

async function lstatFile(absPath: string): Promise<fs.Stats> {
  return fs.promises.lstat(toWinLongPath(absPath))
}

interface WalkResult {
  files: ModAssetFile[]
  skippedLinks: string[]
}

async function walkModFiles(modDir: string): Promise<WalkResult> {
  const files: ModAssetFile[] = []
  const skippedLinks: string[] = []

  const walk = async (absDir: string, relBase: string): Promise<void> => {
    let entries: fs.Dirent[]
    entries = await fs.promises.readdir(toWinLongPath(absDir), { withFileTypes: true })
    entries.sort((a, b) => compareStrings(a.name, b.name))

    for (const entry of entries) {
      const relPath = relBase ? `${relBase}/${entry.name}` : entry.name
      if (/[\r\n]/.test(relPath)) {
        throw new ArchiveSecurityError(
          'CLOUD_INVALID_PATH',
          `Mod 路径包含换行控制字符，已拒绝归档: ${JSON.stringify(relPath)}`
        )
      }

      // 与 assertNoLinksInDir 口径一致：链接一律不跟随、不打包
      if (entry.isSymbolicLink()) {
        skippedLinks.push(relPath)
        continue
      }

      const absPath = path.join(absDir, entry.name)

      if (entry.isDirectory()) {
        // 只排除 WAL/原子交换使用的临时目录；`.lz_images` 与其他业务点目录照常归档
        if (entry.name.startsWith('.__lzt_')) continue
        await walk(absPath, relPath)
        continue
      }

      if (!entry.isFile()) continue
      // 系统垃圾文件之外不再跳过点文件：`.hidden/inner.ini` 也可能是 Mod 业务内容
      if (entry.name === '.DS_Store' || entry.name.toLowerCase() === 'thumbs.db') continue

      // readdir 的 Dirent 与后续 lstat 之间仍可能被替换成链接，以 lstat 为准
      const stat = await lstatFile(absPath)
      if (stat.isSymbolicLink() || !stat.isFile()) {
        if (stat.isSymbolicLink()) skippedLinks.push(relPath)
        continue
      }
      files.push({ relPath, size: stat.size, mtimeMs: stat.mtimeMs })
    }
  }

  await walk(path.resolve(modDir), '')
  return {
    files: files.sort((a, b) => compareStrings(a.relPath, b.relPath)),
    skippedLinks
  }
}

function readCoverImagePointer(modDir: string): string | null {
  try {
    const metaPath = path.join(modDir, 'mod.json')
    if (!fs.existsSync(toWinLongPath(metaPath))) return null
    const meta = JSON.parse(fs.readFileSync(toWinLongPath(metaPath), 'utf8'))
    return typeof meta?.coverImage === 'string' && meta.coverImage.trim() ? meta.coverImage : null
  } catch (_) {
    return null
  }
}

function resolveCoverRelPath(
  modDir: string,
  coverImage: string | null,
  existingRelPaths: Set<string>
): string | null {
  if (!coverImage) return null
  const resolved = resolvePathInsideRoot(modDir, path.resolve(modDir, coverImage))
  if (!resolved) return null
  const relPath = path.relative(path.resolve(modDir), resolved).split(path.sep).join('/')
  return existingRelPaths.has(relPath) ? relPath : null
}

/**
 * 纹理贴图判据，复制自 mod-engine 的 looksLikeTexture/readImageSize/isPowerOfTwo
 * （src/core/mod-engine.ts:18-90）。那边未导出，且低层模块反向依赖 mod-engine 不符合分层，
 * 因此保留一份等效实现；改判据时两边必须同步。
 */
function isPowerOfTwo(n: number): boolean {
  return n > 0 && (n & (n - 1)) === 0
}

function readImageSize(filePath: string): { width: number; height: number } | null {
  try {
    const fd = fs.openSync(toWinLongPath(filePath), 'r')
    try {
      const head = Buffer.alloc(32 * 1024)
      const read = fs.readSync(fd, head, 0, head.length, 0)
      const buf = head.subarray(0, read)
      if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
      }
      if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
        let off = 2
        while (off + 9 < buf.length) {
          if (buf[off] !== 0xff) {
            off++
            continue
          }
          const marker = buf[off + 1]
          if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            return { width: buf.readUInt16BE(off + 7), height: buf.readUInt16BE(off + 5) }
          }
          const segLen = buf.readUInt16BE(off + 2)
          if (segLen < 2) break
          off += 2 + segLen
        }
      }
    } finally {
      fs.closeSync(fd)
    }
  } catch (_) {}
  return null
}

function looksLikeTexture(filePath: string, fileName: string): boolean {
  const lower = fileName.toLowerCase()
  if (
    lower.includes('normalmap') ||
    lower.includes('lightmap') ||
    lower.includes('font_atlas') ||
    lower.includes('shadowmap') ||
    lower.includes('materialmap')
  ) {
    return true
  }
  const dim = readImageSize(filePath)
  if (!dim) return false
  const { width, height } = dim
  return width === height && width >= 1024 && isPowerOfTwo(width)
}

/**
 * 老 Mod 根目录没有 mod.json.coverImage 时的兜底探测。
 * 候选与 mod-engine.inspectModFolder 一致：根目录图片（先过纹理过滤）+
 * `.lz_images/` 直接子图片（原实现不过滤）；深层目录图片不参与封面探测。
 */
function detectLegacyCoverRelPath(modDir: string, files: ModAssetFile[]): string | null {
  const images = files.filter((file) => {
    const relPath = file.relPath
    const baseName = path.posix.basename(relPath)
    if (!IMAGE_EXT_PATTERN.test(baseName)) return false
    if (!relPath.includes('/')) {
      return !looksLikeTexture(path.join(modDir, relPath), baseName)
    }
    if (!relPath.startsWith(`${LZ_IMAGES_DIR_NAME}/`)) return false
    return !relPath.slice(LZ_IMAGES_DIR_NAME.length + 1).includes('/')
  })
  if (images.length === 0) return null
  for (const pattern of AUTO_COVER_PATTERNS) {
    const hit = images.find((file) => pattern.test(path.posix.basename(file.relPath)))
    if (hit) return hit.relPath
  }
  return images[0].relPath
}

/**
 * 划分保留白名单与业务重资产，并生成 S1 指纹。
 * 指纹只覆盖 payloadRelPaths，因此归档后改标签、备注或封面不会触发无效重传。
 */
export async function scanModAssets(modDir: string): Promise<ModAssetClassification> {
  const root = path.resolve(modDir)
  const walked = await walkModFiles(root)
  const files = walked.files
  for (const relPath of walked.skippedLinks) {
    console.warn(`[cloud-archive-7z] 跳过符号链接/联接点，不写入归档: ${relPath}`)
  }
  const existing = new Set(files.map((file) => file.relPath))
  const preserve = new Set<string>()

  if (existing.has('mod.json')) preserve.add('mod.json')
  if (existing.has('tags.json')) preserve.add('tags.json')
  if (existing.has('preview.png.lz_bak')) preserve.add('preview.png.lz_bak')

  const hasLzImages = files.some((file) => file.relPath.startsWith(`${LZ_IMAGES_DIR_NAME}/`))
  if (hasLzImages || fs.existsSync(toWinLongPath(path.join(root, LZ_IMAGES_DIR_NAME)))) {
    preserve.add(LZ_IMAGES_DIR_NAME)
  }
  for (const file of files) {
    if (file.relPath.startsWith(`${LZ_IMAGES_DIR_NAME}/`)) preserve.add(file.relPath)
  }

  const coverImage = readCoverImagePointer(root)
  const pointerCover = resolveCoverRelPath(root, coverImage, existing)
  if (pointerCover) preserve.add(pointerCover)

  const legacyCover = detectLegacyCoverRelPath(root, files)
  if (legacyCover) preserve.add(legacyCover)

  const payloadFiles = files.filter((file) => !preserve.has(file.relPath))
  const payloadRelPaths = payloadFiles.map((file) => file.relPath)
  const unpackedSize = payloadFiles.reduce((sum, file) => sum + file.size, 0)

  return {
    preserveRelPaths: [...preserve].sort(compareStrings),
    payloadRelPaths,
    packRelPaths: files.map((file) => file.relPath),
    payloadFileCount: payloadFiles.length,
    unpackedSize,
    contentFingerprint: hashPayloadEntries(payloadFiles),
    skippedLinkCount: walked.skippedLinks.length
  }
}

/**
 * 对指定业务文件集合重新取 lstat 并计算指纹。
 * 供秒归档比较与外部调用；S2 复核走 scanModAssets 全量重扫，能发现打包期间新增/删除的文件。
 */
export async function computeContentFingerprint(
  modDir: string,
  payloadRelPaths: readonly string[]
): Promise<string> {
  const root = path.resolve(modDir)
  const entries: ModAssetFile[] = []
  for (const relPath of [...new Set(payloadRelPaths)].sort(compareStrings)) {
    const stat = await lstatFile(path.join(root, relPath))
    if (stat.isSymbolicLink() || !stat.isFile()) continue
    entries.push({ relPath, size: stat.size, mtimeMs: stat.mtimeMs })
  }
  return hashPayloadEntries(entries)
}

function run7za(
  bin: string,
  args: string[],
  cwd: string | undefined,
  signal?: AbortSignal
): Promise<Run7zaResult> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess
    try {
      // 切换 cwd 后相对可执行路径会按新目录解析，先按调用方 cwd 固化为绝对路径
      const spawnBin = cwd ? path.resolve(bin) : bin
      child = spawn(spawnBin, args, {
        cwd: cwd ? toWinLongPath(cwd) : undefined,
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

    const cleanup = () => signal?.removeEventListener('abort', onAbort)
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
      if (totalBytes > MAX_7ZA_OUTPUT_BYTES) {
        child.kill()
        fail(new Error(`7za 输出超过 ${MAX_7ZA_OUTPUT_BYTES} 字节上限`))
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
        code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8')
      })
    })
  })
}

function mapPackFailure(result: Run7zaResult, password: string): ArchiveSecurityError {
  const detail = redactSecretError(result.stderr, [password]).trim().slice(0, 2000)
  return new ArchiveSecurityError(
    'CLOUD_7ZA_FAILED',
    `7za 打包失败（退出码 ${result.code ?? 'null'}）${detail ? `：${detail}` : ''}`
  )
}

function mapExtractFailure(result: Run7zaResult, password: string): ArchiveSecurityError {
  const stderr = redactSecretError(result.stderr, [password])
  const detail = stderr.trim().slice(0, 2000)
  if (result.code === 2 && PASSWORD_ERROR_PATTERN.test(stderr)) {
    return new ArchiveSecurityError(
      'CLOUD_WRONG_PASSWORD',
      `7za 解压失败：归档密码错误或加密文件头无法解密${detail ? `（${detail}）` : ''}`
    )
  }
  return new ArchiveSecurityError(
    'CLOUD_7ZA_FAILED',
    `7za 解压失败（退出码 ${result.code ?? 'null'}）${detail ? `：${detail}` : ''}`
  )
}

async function removeQuietly(filePath: string | null | undefined): Promise<void> {
  if (!filePath) return
  await fs.promises.rm(toWinLongPath(filePath), { force: true }).catch(() => {})
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(toWinLongPath(filePath))
    stream.on('error', reject)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/** 上传前/下载后校验远端声明的 SHA-256；sha256 针对加密后的归档包体本身 */
export async function verifyArchiveSha256(archivePath: string, expectedSha256: string): Promise<void> {
  const expected = String(expectedSha256 ?? '').trim().toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    throw new ArchiveSecurityError('CLOUD_SHA256_MISMATCH', '归档 SHA-256 期望值格式非法')
  }
  if (!fs.existsSync(toWinLongPath(archivePath))) {
    throw new ArchiveSecurityError('CLOUD_SHA256_MISMATCH', `归档文件不存在，无法校验: ${archivePath}`)
  }
  const actual = await sha256File(archivePath)
  if (actual !== expected) {
    throw new ArchiveSecurityError(
      'CLOUD_SHA256_MISMATCH',
      `归档 SHA-256 校验失败（期望 ${expected.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）`
    )
  }
}

export async function packModArchive(options: PackModArchiveOptions): Promise<PackModArchiveResult> {
  const password = assertArchivePassword(options.password)
  const sevenZip = resolve7zaPath(options.sevenZipPath ?? null)
  if (!sevenZip) {
    throw new Error('未找到用于云端归档打包的 7za 可执行文件')
  }

  const modDir = path.resolve(options.modDir)
  const modStat = await fs.promises.stat(toWinLongPath(modDir))
  if (!modStat.isDirectory()) {
    throw new Error(`待归档的 Mod 目录不存在或不是目录: ${modDir}`)
  }

  const archivePath = path.resolve(options.archivePath)
  if (resolvePathInsideRoot(modDir, archivePath)) {
    throw new Error('临时归档包不能放在 Mod 目录内，否则会被二次快照误判为业务文件')
  }
  if (fs.existsSync(toWinLongPath(archivePath))) {
    throw new Error(`临时归档包路径已存在，拒绝覆盖: ${archivePath}`)
  }

  const compressionLevel = options.compressionLevel
  if (compressionLevel !== 0 && compressionLevel !== 1 && compressionLevel !== 3) {
    throw new Error(`不支持的 7z 压缩等级: ${String(compressionLevel)}（仅允许 0/1/3）`)
  }

  const listFilePath = path.resolve(options.listFilePath ?? `${archivePath}.listfile.txt`)
  if (resolvePathInsideRoot(modDir, listFilePath)) {
    throw new Error('归档清单文件不能放在 Mod 目录内，否则会被二次快照误判为业务文件')
  }

  // S1 与空包拦截必须在调用 7za 之前完成，避免生成只有骨架的无意义归档
  const firstScan = await scanModAssets(modDir)
  if (firstScan.payloadFileCount === 0 || firstScan.unpackedSize <= 0) {
    throw new ArchiveSecurityError(
      'CLOUD_NOTHING_TO_ARCHIVE',
      `Mod 目录没有可归档的业务重资产（保留白名单之外的文件数为 ${firstScan.payloadFileCount}）`
    )
  }

  const args = [
    'a',
    '-t7z',
    `-mx=${compressionLevel}`,
    '-mhe=on',
    '-sccUTF-8',
    '-scsUTF-8',
    '-y',
    `-p${password}`,
    toWinLongPath(archivePath),
    `@${toWinLongPath(listFilePath)}`
  ]

  let keepArchive = false
  try {
    // 清单文件写相对路径，7za 的 cwd 固定在 modDir；UTF-8 无 BOM 配合 -scsUTF-8
    await fs.promises.writeFile(
      toWinLongPath(listFilePath),
      `${firstScan.packRelPaths.join('\n')}\n`,
      { encoding: 'utf8' }
    )

    const result = await run7za(sevenZip, args, modDir, options.signal)
    if (result.code !== 0) {
      // 退出码 1 是“警告并跳过文件”，对自包含归档来说等同于失败
      await removeQuietly(archivePath)
      throw mapPackFailure(result, password)
    }

    let secondScan: ModAssetClassification
    try {
      secondScan = await scanModAssets(modDir)
    } catch (err: any) {
      await removeQuietly(archivePath)
      if (err?.code === 'ENOENT') {
        throw new ArchiveSecurityError(
          'CLOUD_TOCTOU_MODIFIED',
          '打包期间 Mod 文件被删除，已中止并删除临时归档包'
        )
      }
      throw err
    }

    if (secondScan.contentFingerprint !== firstScan.contentFingerprint) {
      await removeQuietly(archivePath)
      throw new ArchiveSecurityError(
        'CLOUD_TOCTOU_MODIFIED',
        '打包期间 Mod 业务文件发生变化（S1 与 S2 不一致），已删除临时归档包'
      )
    }

    const archiveStat = await fs.promises.stat(toWinLongPath(archivePath))
    if (!archiveStat.isFile() || archiveStat.size <= 0) {
      await removeQuietly(archivePath)
      throw new ArchiveSecurityError('CLOUD_7ZA_FAILED', '7za 退出码为 0 但未生成有效的归档包')
    }
    const sha256 = await sha256File(archivePath)
    keepArchive = true

    return {
      archivePath,
      sha256,
      archiveSize: archiveStat.size,
      unpackedSize: firstScan.unpackedSize,
      unpackedFileCount: firstScan.payloadFileCount,
      contentFingerprint: firstScan.contentFingerprint
    }
  } finally {
    // 任何未走到成功返回的路径都删掉半成品，避免临时目录残留可上传的残缺包
    if (!keepArchive) await removeQuietly(archivePath)
    await removeQuietly(listFilePath)
  }
}

/**
 * 先做静态预检，再解压；预检拒绝时不启动 `x`。
 * stageDir 由调用方提供（通常是 Mod 同级 `.__lzt_stage_<shortId>`）。
 */
export async function extractModArchive(
  options: ExtractModArchiveOptions
): Promise<ExtractModArchiveResult> {
  const password = assertArchivePassword(options.password)
  const sevenZip = resolve7zaPath(options.sevenZipPath ?? null)
  if (!sevenZip) {
    throw new Error('未找到用于云端归档解压的 7za 可执行文件')
  }

  const archivePath = path.resolve(options.archivePath)
  if (!fs.existsSync(toWinLongPath(archivePath))) {
    throw new Error(`待解压的归档文件不存在: ${archivePath}`)
  }

  const stageDir = path.resolve(options.stageDir)
  if (fs.existsSync(toWinLongPath(stageDir))) {
    const stageStat = await fs.promises.stat(toWinLongPath(stageDir))
    if (!stageStat.isDirectory()) {
      throw new ArchiveSecurityError('CLOUD_INVALID_PATH', `解压目标已存在且不是目录: ${stageDir}`)
    }
    const existing = await fs.promises.readdir(toWinLongPath(stageDir))
    if (existing.length > 0) {
      // 复用脏目录会把上一轮残留混进恢复结果，必须先由调用方清理
      throw new ArchiveSecurityError('CLOUD_INVALID_PATH', `解压目标目录非空，拒绝复用: ${stageDir}`)
    }
  } else {
    await fs.promises.mkdir(toWinLongPath(stageDir), { recursive: true })
  }

  let freeDiskBytes: number
  if (options.freeDiskBytes !== undefined) {
    if (!isValidFreeDiskBytes(options.freeDiskBytes)) {
      throw new ArchiveSecurityError(
        'CLOUD_DISK_SPACE_CHECK_UNAVAILABLE',
        '无法确认解压目标所在磁盘的剩余空间，已拒绝启动解压；请稍后重试或检查磁盘状态'
      )
    }
    freeDiskBytes = options.freeDiskBytes
  } else {
    const probed = await probeFreeDiskBytes(stageDir)
    if (probed === null) {
      // 探测不到就不能放行 x：解压写满磁盘会破坏目标卷，事后再清临时目录也无法挽回
      throw new ArchiveSecurityError(
        'CLOUD_DISK_SPACE_CHECK_UNAVAILABLE',
        '无法确认解压目标所在磁盘的剩余空间，已拒绝启动解压；请稍后重试或检查磁盘状态'
      )
    }
    freeDiskBytes = probed
  }
  const workDir = getExtractWorkDir()
  const inspection = await inspectArchiveSecurity(archivePath, {
    sevenZipPath: sevenZip,
    format: '7z',
    password,
    sccUtf8: true,
    cwd: workDir,
    maxEntries: options.maxEntries ?? DEFAULT_MAX_ENTRIES,
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
    freeDiskBytes,
    clusterSize: DEFAULT_CLUSTER_SIZE,
    signal: options.signal
  })

  const args = [
    'x',
    '-sccUTF-8',
    '-y',
    `-p${password}`,
    `-o${toWinLongPath(stageDir)}`,
    toWinLongPath(archivePath)
  ]

  const result = await run7za(sevenZip, args, workDir, options.signal)
  if (result.code !== 0) {
    throw mapExtractFailure(result, password)
  }

  // 第三道防线：预检看的是归档属性，解压后还要确认落盘结果里没有链接
  assertNoLinksInDir(stageDir)

  return {
    entriesCount: inspection.entriesCount,
    totalUnpackedBytes: inspection.totalUnpackedBytes,
    allocatedBytes: inspection.allocatedBytes,
    maxDepthObserved: inspection.maxDepthObserved
  }
}

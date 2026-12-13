import fs from 'fs'
import os from 'os'
import path from 'path'

export const LZ_APP_DATA_DIR_NAME = 'LZ Manager'
export const LEGACY_QAQM_APP_DATA_DIR_NAME = 'QAQManager'
export const LEGACY_QAQM_TEMP_DOWNLOAD_DIR_NAME = 'qaqman_gb_downloads'

export function getAppDataBaseDir(): string {
  if (process.env.APPDATA) return process.env.APPDATA
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library/Application Support')
  }
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
}

export function getLocalAppDataBaseDir(): string {
  return process.env.LOCALAPPDATA || process.env.APPDATA || os.tmpdir()
}

export function getLzUserDataDir(): string {
  return path.join(getAppDataBaseDir(), LZ_APP_DATA_DIR_NAME)
}

export function getLegacyQaqUserDataDir(): string {
  return path.join(getAppDataBaseDir(), LEGACY_QAQM_APP_DATA_DIR_NAME)
}

export function getLzDownloadRoot(): string {
  return path.join(getLocalAppDataBaseDir(), LZ_APP_DATA_DIR_NAME, 'cache', 'gb_downloads')
}

export function getLegacyQaqDownloadRoot(): string {
  return path.join(getLocalAppDataBaseDir(), LEGACY_QAQM_APP_DATA_DIR_NAME, 'cache', 'gb_downloads')
}

// ---------------------------------------------------------------------------
// 云端冷归档：路径一律落在 LZ 用户目录，不回退写入旧 QAQManager 目录
// ---------------------------------------------------------------------------

export function getCloudSecretsPath(): string {
  return path.join(getLzUserDataDir(), 'cloud-secrets.bin')
}

export function getCloudCacheDir(gameId: string): string {
  // gameId 直接拼进磁盘路径，先拒绝空值与任何可穿越的形态
  if (typeof gameId !== 'string' || gameId.length === 0) {
    throw new Error('getCloudCacheDir: gameId 不能为空')
  }
  if (
    gameId === '.' ||
    gameId === '..' ||
    /[\\/]/.test(gameId) ||
    /^[A-Za-z]:/.test(gameId) ||
    path.isAbsolute(gameId) ||
    /[\u0000-\u001f]/.test(gameId)
  ) {
    throw new Error(`getCloudCacheDir: 非法 gameId "${gameId}"`)
  }
  return path.join(getLzUserDataDir(), 'cloud-cache', gameId)
}

export function getCloudManifestCachePath(gameId: string): string {
  return path.join(getCloudCacheDir(gameId), 'manifest.json')
}

export function getCloudWalDir(): string {
  return path.join(getLzUserDataDir(), 'cloud-wal')
}

/**
 * 大包临时工作目录优先与 Mod 根同卷，避免归档/恢复时跨盘符整包复制；
 * 同卷目录不可写（只读盘、权限）才回退 LocalAppData。
 */
export function resolveCloudTempRoot(modRoot?: string): string {
  if (modRoot) {
    const candidate = path.join(path.resolve(modRoot), '.lz_cloud_tmp')
    try {
      fs.mkdirSync(toWinLongPath(candidate), { recursive: true })
      fs.accessSync(toWinLongPath(candidate), fs.constants.W_OK)
      return candidate
    } catch {
      // 同卷候选不可用，走下面的回退
    }
  }
  const fallback = path.join(getLocalAppDataBaseDir(), LZ_APP_DATA_DIR_NAME, 'cache', 'cloud_tmp')
  fs.mkdirSync(toWinLongPath(fallback), { recursive: true })
  return fallback
}

/**
 * 独立路径守卫：不依赖全局单例 modEngine，接受显式 modRoot。
 * targetPath 必须严格位于 modRoot 内部且不等于 modRoot 本身。
 */
export function resolvePathInsideRoot(modRoot: string, targetPath: string): string | null {
  try {
    if (!modRoot || !targetPath) return null
    const root = path.resolve(modRoot)
    const resolved = path.resolve(String(targetPath))
    const rel = path.relative(root, resolved)
    // 只认真正的父级跳转；根内合法名 "..foo" 不应被 startsWith('..') 误杀
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null
    return resolved
  } catch {
    return null
  }
}

/**
 * Windows 长路径适配：非 win32 直接返回常规绝对路径；
 * win32 下长度 >= 240（与 mod-storage-inspector 的告警阈值一致）才加 \\?\ / \\?\UNC\ 前缀。
 */
export function toWinLongPath(p: string): string {
  const abs = path.resolve(p)
  if (process.platform !== 'win32') return abs
  if (abs.startsWith('\\\\?\\')) return abs
  if (abs.length < 240) return abs
  if (abs.startsWith('\\\\')) return `\\\\?\\UNC\\${abs.slice(2)}`
  return `\\\\?\\${abs}`
}

function hasConfigData(dir: string): boolean {
  return ['config.json', 'config.json.bak'].some((name) => fs.existsSync(path.join(dir, name)))
}

/**
 * 迁移尚未成功时继续读旧目录，避免配置复制失败后静默丢全部游戏路径和预设。
 * 新目录一旦出现可恢复的 config，就以新目录为准，后续写入不再回到 QAQManager。
 */
export function resolveConfigDir(target = getLzUserDataDir(), legacy = getLegacyQaqUserDataDir()): string {
  if (hasConfigData(target)) return target
  if (hasConfigData(legacy)) return legacy
  return target
}

export function resolveModFixerUserDataDir(target = getLzUserDataDir(), legacy = getLegacyQaqUserDataDir()): string {
  if (fs.existsSync(path.join(target, 'fix'))) return target
  if (fs.existsSync(path.join(legacy, 'fix'))) return legacy
  return target
}

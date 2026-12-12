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

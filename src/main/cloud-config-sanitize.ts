import type { CloudArchiveConfig, CloudBackendProfile } from '../core/types'

/**
 * 云归档配置清洗（T1）。
 *
 * 为什么单独做成纯函数：`config:updateApp` 收到的 patch 来自渲染进程，既可能带未知键，
 * 也可能夹带密码类字段或原型污染键；只有白名单 + 逐键类型校验能保证写进 config.json
 * 的内容始终符合 CloudArchiveConfig，密码永远只能走 CloudSecretStore。
 *
 * 本模块不得 import electron，便于 vitest 直接覆盖。
 */

export const CLOUD_CONFIG_KEYS = [
  'enabled',
  'backendProfile',
  'webdavUrl',
  'remoteBasePath',
  'username',
  'deviceId',
  'uploadLimitKBps',
  'pauseWhenGameRunning',
  'autoSyncMetaOnChange',
  'compressionLevel'
] as const

const BACKEND_PROFILES: readonly CloudBackendProfile[] = ['standard_webdav', 'openlist_115']
const COMPRESSION_LEVELS: readonly number[] = [0, 1, 3]
// C0 控制字符与 DEL：WebDAV 头、文件路径与 JSON 展示都不应包含它们
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
// 只防配置膨胀（例如渲染层误把整段日志当 URL），不是 WebDAV 协议限制
const STRING_LIMITS: Record<'webdavUrl' | 'remoteBasePath' | 'username' | 'deviceId', number> = {
  webdavUrl: 2048,
  remoteBasePath: 512,
  username: 256,
  deviceId: 128
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSafeString(value: unknown): value is string {
  return typeof value === 'string' && !CONTROL_CHARS.test(value)
}

export function sanitizeCloudArchivePatch(patch: unknown): Partial<CloudArchiveConfig> {
  // 用普通对象字面量累积，且只按白名单读取自有属性：
  // __proto__ / constructor 既不会进结果，也不会改写 Object.prototype
  const result: Partial<CloudArchiveConfig> = {}
  if (!isPlainObject(patch)) return result

  const read = (key: (typeof CLOUD_CONFIG_KEYS)[number]): unknown =>
    Object.prototype.hasOwnProperty.call(patch, key) ? patch[key] : undefined

  const enabled = read('enabled')
  if (typeof enabled === 'boolean') result.enabled = enabled

  const backendProfile = read('backendProfile')
  if (typeof backendProfile === 'string' && (BACKEND_PROFILES as readonly string[]).includes(backendProfile)) {
    result.backendProfile = backendProfile as CloudBackendProfile
  }

  // deviceId 允许空串：首次启用时由 4b 的装配逻辑检测空值并生成 UUID，
  // 清洗层只负责类型与字符安全，不在这里替调用方决定何时生成。
  for (const key of ['webdavUrl', 'remoteBasePath', 'username', 'deviceId'] as const) {
    const value = read(key)
    // 超限整键丢弃而不是截断：截断后的 URL/路径会指向错误位置，比不写更危险
    if (!isSafeString(value) || value.length > STRING_LIMITS[key]) continue
    // 空 webdavUrl 表示尚未配置；非空时必须是可解析的 http(s) URL
    if (key === 'webdavUrl' && value !== '' && !isHttpUrl(value)) continue
    result[key] = value
  }

  const uploadLimitKBps = read('uploadLimitKBps')
  if (typeof uploadLimitKBps === 'number' && Number.isFinite(uploadLimitKBps) && uploadLimitKBps >= 0) {
    result.uploadLimitKBps = uploadLimitKBps
  }

  const pauseWhenGameRunning = read('pauseWhenGameRunning')
  if (typeof pauseWhenGameRunning === 'boolean') result.pauseWhenGameRunning = pauseWhenGameRunning

  const autoSyncMetaOnChange = read('autoSyncMetaOnChange')
  if (typeof autoSyncMetaOnChange === 'boolean') result.autoSyncMetaOnChange = autoSyncMetaOnChange

  const compressionLevel = read('compressionLevel')
  if (typeof compressionLevel === 'number' && COMPRESSION_LEVELS.includes(compressionLevel)) {
    result.compressionLevel = compressionLevel as CloudArchiveConfig['compressionLevel']
  }

  return result
}

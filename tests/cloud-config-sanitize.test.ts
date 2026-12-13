import { describe, expect, it } from 'vitest'
import { sanitizeCloudArchivePatch } from '../src/main/cloud-config-sanitize'
import type { CloudArchiveConfig } from '../src/core/types'

const VALID: CloudArchiveConfig = {
  enabled: true,
  backendProfile: 'openlist_115',
  webdavUrl: 'http://127.0.0.1:5244/dav',
  remoteBasePath: '/LZManagerArchive',
  username: 'user',
  deviceId: 'device-123',
  uploadLimitKBps: 2048,
  pauseWhenGameRunning: true,
  autoSyncMetaOnChange: false,
  compressionLevel: 3
}

describe('sanitizeCloudArchivePatch', () => {
  it('10 个白名单键全部合法时逐字保留', () => {
    const result = sanitizeCloudArchivePatch({ ...VALID })
    expect(result).toEqual(VALID)
  })

  it('丢弃密码类与任意未知键，不产生原型污染', () => {
    const result = sanitizeCloudArchivePatch({
      enabled: false,
      webdavPassword: 'secret',
      archivePassword: 'secret',
      password: 'secret',
      evil: 1,
      __proto__: { polluted: true },
      constructor: { polluted: true }
    })

    expect(result).toEqual({ enabled: false })
    expect(Object.keys(result)).toEqual(['enabled'])
    expect(({} as any).polluted).toBeUndefined()

    // JSON.parse 才会产生真正的自有 __proto__ 键；字面量写法只是改原型
    const jsonPolluted = JSON.parse('{"__proto__":{"polluted":true},"enabled":true}')
    expect(sanitizeCloudArchivePatch(jsonPolluted)).toEqual({ enabled: true })
    expect(({} as any).polluted).toBeUndefined()
    expect(Object.getPrototypeOf(sanitizeCloudArchivePatch(jsonPolluted))).toBe(Object.prototype)
  })

  it('逐键类型非法时只丢弃该键，合法键不受影响', () => {
    const malformed = {
      enabled: 'true',
      backendProfile: 'foo',
      webdavUrl: 'https://dav.example.com/dav\n',
      remoteBasePath: '/LZ\u0000',
      username: 42,
      deviceId: null,
      uploadLimitKBps: -1,
      pauseWhenGameRunning: 1,
      autoSyncMetaOnChange: 'false',
      compressionLevel: 2,
      // 保留一个合法键证明清洗是逐键的
      remoteBasePathValidProbe: true
    }

    expect(sanitizeCloudArchivePatch(malformed)).toEqual({})
    expect(sanitizeCloudArchivePatch({ ...malformed, enabled: true })).toEqual({ enabled: true })

    for (const level of [0, 1, 3]) {
      expect(sanitizeCloudArchivePatch({ compressionLevel: level })).toEqual({ compressionLevel: level })
    }
    expect(sanitizeCloudArchivePatch({ compressionLevel: '0' })).toEqual({})
    for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, '100']) {
      expect(sanitizeCloudArchivePatch({ uploadLimitKBps: value })).toEqual({})
    }
    expect(sanitizeCloudArchivePatch({ uploadLimitKBps: 0 })).toEqual({ uploadLimitKBps: 0 })
  })

  it('非对象输入返回空对象', () => {
    for (const input of [null, undefined, 'x', 1, true, [], [VALID]]) {
      expect(sanitizeCloudArchivePatch(input)).toEqual({})
    }
  })

  it('deviceId 允许空串（由装配层决定何时生成）', () => {
    expect(sanitizeCloudArchivePatch({ deviceId: '' })).toEqual({ deviceId: '' })
  })

  it('字符串超长时整键丢弃，不截断', () => {
    const limits = {
      webdavUrl: 2048,
      remoteBasePath: 512,
      username: 256,
      deviceId: 128
    } as const
    const valid: Record<keyof typeof limits, string> = {
      webdavUrl: 'https://dav.example.com/' + 'a'.repeat(2024),
      remoteBasePath: 'a'.repeat(512),
      username: 'a'.repeat(256),
      deviceId: 'a'.repeat(128)
    }
    for (const key of Object.keys(limits) as Array<keyof typeof limits>) {
      expect(valid[key]).toHaveLength(limits[key])
      expect(sanitizeCloudArchivePatch({ [key]: valid[key] })).toEqual({ [key]: valid[key] })
      expect(sanitizeCloudArchivePatch({ [key]: 'a'.repeat(limits[key] + 1) })).toEqual({})
    }
  })

  it('webdavUrl 只接受可解析的 http(s) 地址，空串表示尚未配置', () => {
    for (const bad of [
      'ftp://dav.example.com/dav',
      'file:///tmp/dav',
      'dav.example.com/dav',
      'not a url',
      'https://',
      42
    ]) {
      expect(sanitizeCloudArchivePatch({ webdavUrl: bad })).toEqual({})
    }

    for (const good of [
      'https://dav.example.com/dav',
      'http://127.0.0.1:5244/dav',
      'https://dav.example.com:8443/LZ Archive',
      'HTTPS://DAV.EXAMPLE.COM/dav'
    ]) {
      expect(sanitizeCloudArchivePatch({ webdavUrl: good })).toEqual({ webdavUrl: good })
    }

    expect(sanitizeCloudArchivePatch({ webdavUrl: '' })).toEqual({ webdavUrl: '' })
  })
})

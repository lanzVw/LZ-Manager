import { afterEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  getCloudCacheDir,
  getCloudManifestCachePath,
  getCloudSecretsPath,
  getCloudWalDir,
  getLzUserDataDir,
  resolveCloudTempRoot,
  resolvePathInsideRoot,
  toWinLongPath
} from '../src/core/user-paths'
import { createDefaultCloudArchiveConfig } from '../src/core/types'

const createdDirs: string[] = []

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  createdDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('resolvePathInsideRoot', () => {
  it('accepts a normal child path and returns the resolved absolute path', () => {
    const root = tempDir('lz-cloud-root-')
    const target = path.join(root, 'character', 'mod', 'texture.png')

    expect(resolvePathInsideRoot(root, target)).toBe(path.resolve(target))
  })

  it('rejects the root itself', () => {
    const root = tempDir('lz-cloud-root-')

    expect(resolvePathInsideRoot(root, root)).toBeNull()
  })

  it('rejects traversal outside the root', () => {
    const root = tempDir('lz-cloud-root-')
    const outside = path.join(root, '..', 'escape.txt')

    expect(resolvePathInsideRoot(root, outside)).toBeNull()
  })

  it('accepts a child whose name merely starts with dots', () => {
    const root = tempDir('lz-cloud-root-')
    const target = path.join(root, '..foo', 'archive.7z')

    expect(resolvePathInsideRoot(root, target)).toBe(path.resolve(target))
  })

  it('rejects a sibling directory sharing the root prefix', () => {
    const root = tempDir('lz-cloud-root-')
    const sibling = `${root}-sibling/archive.7z`

    expect(resolvePathInsideRoot(root, sibling)).toBeNull()
  })

  it('rejects empty arguments', () => {
    const root = tempDir('lz-cloud-root-')

    expect(resolvePathInsideRoot('', path.join(root, 'a'))).toBeNull()
    expect(resolvePathInsideRoot(root, '')).toBeNull()
  })

  it('resolves a relative target against the current working directory', () => {
    expect(resolvePathInsideRoot(process.cwd(), 'package.json')).toBe(path.resolve('package.json'))
  })
})

describe('toWinLongPath', () => {
  it('returns a resolved absolute path on the current platform', () => {
    const result = toWinLongPath('some/relative/path.txt')

    expect(path.isAbsolute(result)).toBe(true)
    expect(result).toBe(path.resolve('some/relative/path.txt'))
    // 注：win32 下 >=240 字符的 \\?\ / \\?\UNC\ 前缀分支在 darwin 不可达，未在本机验证
  })
})

describe('createDefaultCloudArchiveConfig', () => {
  it('locks every default value from the v5 contract', () => {
    expect(createDefaultCloudArchiveConfig('device-x')).toEqual({
      enabled: false,
      backendProfile: 'standard_webdav',
      webdavUrl: '',
      remoteBasePath: '/LZManagerArchive',
      username: '',
      deviceId: 'device-x',
      uploadLimitKBps: 2048,
      pauseWhenGameRunning: true,
      autoSyncMetaOnChange: true,
      compressionLevel: 0
    })
  })
})

describe('cloud archive paths', () => {
  it('keeps secrets, cache and WAL under the LZ user data directory', () => {
    const base = getLzUserDataDir()

    expect(getCloudSecretsPath()).toBe(path.join(base, 'cloud-secrets.bin'))
    expect(getCloudCacheDir('zzz')).toBe(path.join(base, 'cloud-cache', 'zzz'))
    expect(getCloudCacheDir('honkai-star-rail')).toBe(path.join(base, 'cloud-cache', 'honkai-star-rail'))
    expect(getCloudManifestCachePath('zzz')).toBe(path.join(base, 'cloud-cache', 'zzz', 'manifest.json'))
    expect(getCloudWalDir()).toBe(path.join(base, 'cloud-wal'))
  })

  it('rejects game ids that could escape or corrupt the cache path', () => {
    expect(() => getCloudCacheDir('../x')).toThrow(/getCloudCacheDir/)
    expect(() => getCloudCacheDir('a/b')).toThrow(/getCloudCacheDir/)
    expect(() => getCloudCacheDir('a\\b')).toThrow(/getCloudCacheDir/)
    expect(() => getCloudCacheDir('..')).toThrow(/getCloudCacheDir/)
    expect(() => getCloudCacheDir('.')).toThrow(/getCloudCacheDir/)
    expect(() => getCloudCacheDir('C:x')).toThrow(/getCloudCacheDir/)
    expect(() => getCloudCacheDir('/abs')).toThrow(/getCloudCacheDir/)
    expect(() => getCloudCacheDir('')).toThrow(/getCloudCacheDir/)
  })

  it('prefers a same-volume temp root next to the mod root', () => {
    const modRoot = tempDir('lz-cloud-modroot-')
    const tempRoot = resolveCloudTempRoot(modRoot)

    expect(tempRoot).toBe(path.join(path.resolve(modRoot), '.lz_cloud_tmp'))
    expect(fs.statSync(tempRoot).isDirectory()).toBe(true)
  })

  it('falls back to LocalAppData cache when the mod root cannot host the temp dir', () => {
    const modRoot = path.join(tempDir('lz-cloud-file-'), 'not-a-directory')
    fs.writeFileSync(modRoot, 'file, not dir')

    const tempRoot = resolveCloudTempRoot(modRoot)
    createdDirs.push(tempRoot)

    expect(tempRoot.endsWith(path.join('cache', 'cloud_tmp'))).toBe(true)
    expect(fs.statSync(tempRoot).isDirectory()).toBe(true)
    expect(tempRoot.startsWith(path.resolve(modRoot) + path.sep)).toBe(false)
  })
})

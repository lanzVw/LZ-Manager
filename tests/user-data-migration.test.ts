import { afterEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { migrateLegacyUserData, USER_DATA_MIGRATION_MARKER } from '../src/main/user-data-migration'
import { resolveConfigDir, resolveModFixerUserDataDir } from '../src/core/user-paths'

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

describe('user data migration', () => {
  it('copies only app-owned files and keeps the old directory intact', () => {
    const source = tempDir('lz-migrate-source-')
    const target = tempDir('lz-migrate-target-')
    fs.writeFileSync(path.join(source, 'config.json'), '{"version":1}')
    fs.writeFileSync(path.join(source, 'config.json.bak'), '{"version":0}')
    fs.writeFileSync(path.join(source, 'presets.json'), '{"presetsByGame":{}}')
    fs.mkdirSync(path.join(source, 'fix', 'wuwa'), { recursive: true })
    fs.writeFileSync(path.join(source, 'fix', 'wuwa', 'rules.json'), '{}')
    fs.mkdirSync(path.join(source, 'Local Storage'), { recursive: true })
    fs.writeFileSync(path.join(source, 'Local Storage', 'state'), 'secret')

    const result = migrateLegacyUserData({
      sourceDir: source,
      targetDir: target,
      now: new Date('2026-01-02T03:04:05.000Z')
    })

    expect(result.migrated).toBe(true)
    expect(fs.readFileSync(path.join(target, 'config.json'), 'utf8')).toBe('{"version":1}')
    expect(fs.readFileSync(path.join(target, 'config.json.bak'), 'utf8')).toBe('{"version":0}')
    expect(fs.readFileSync(path.join(target, 'presets.json'), 'utf8')).toBe('{"presetsByGame":{}}')
    expect(fs.readFileSync(path.join(target, 'fix', 'wuwa', 'rules.json'), 'utf8')).toBe('{}')
    expect(fs.existsSync(path.join(target, 'Local Storage'))).toBe(false)
    expect(fs.existsSync(path.join(source, 'config.json'))).toBe(true)
    const marker = JSON.parse(fs.readFileSync(path.join(target, USER_DATA_MIGRATION_MARKER), 'utf8'))
    expect(marker.sourceDir).toBe(source)
  })

  it('does not overwrite target files and is idempotent', () => {
    const source = tempDir('lz-migrate-source-')
    const target = tempDir('lz-migrate-target-')
    fs.writeFileSync(path.join(source, 'config.json'), 'legacy')
    fs.writeFileSync(path.join(target, 'config.json'), 'current')

    const first = migrateLegacyUserData({ sourceDir: source, targetDir: target })
    const second = migrateLegacyUserData({ sourceDir: source, targetDir: target })

    expect(first.migrated).toBe(true)
    expect(second.migrated).toBe(true)
    expect(fs.readFileSync(path.join(target, 'config.json'), 'utf8')).toBe('current')
    expect(fs.existsSync(path.join(target, USER_DATA_MIGRATION_MARKER))).toBe(true)
  })

  it('returns a no-op result when the legacy directory is absent', () => {
    const source = path.join(tempDir('lz-migrate-missing-'), 'missing')
    const target = tempDir('lz-migrate-target-')
    const result = migrateLegacyUserData({ sourceDir: source, targetDir: target })

    expect(result.migrated).toBe(false)
    expect(result.sourceExists).toBe(false)
    expect(fs.existsSync(target)).toBe(true)
  })

  it('does not create a migration marker for unrelated legacy directories', () => {
    const source = tempDir('lz-migrate-source-')
    const target = tempDir('lz-migrate-target-')
    fs.mkdirSync(path.join(source, 'Local Storage'))
    fs.writeFileSync(path.join(source, 'Local Storage', 'state'), 'old')

    const result = migrateLegacyUserData({ sourceDir: source, targetDir: target })

    expect(result.migrated).toBe(false)
    expect(fs.existsSync(path.join(target, USER_DATA_MIGRATION_MARKER))).toBe(false)
  })
})

describe('user path fallback', () => {
  it('uses the new config directory once it has recoverable config data', () => {
    const target = tempDir('lz-user-target-')
    const legacy = tempDir('lz-user-legacy-')
    fs.writeFileSync(path.join(target, 'config.json'), '{}')
    fs.writeFileSync(path.join(legacy, 'config.json'), '{}')

    expect(resolveConfigDir(target, legacy)).toBe(target)
  })

  it('falls back to legacy config when migration has not produced a new config', () => {
    const target = tempDir('lz-user-target-')
    const legacy = tempDir('lz-user-legacy-')
    fs.writeFileSync(path.join(legacy, 'config.json'), '{}')

    expect(resolveConfigDir(target, legacy)).toBe(legacy)
  })

  it('prefers the new fixer data only when it exists', () => {
    const target = tempDir('lz-user-target-')
    const legacy = tempDir('lz-user-legacy-')
    fs.mkdirSync(path.join(legacy, 'fix'))

    expect(resolveModFixerUserDataDir(target, legacy)).toBe(legacy)
    fs.mkdirSync(path.join(target, 'fix'))
    expect(resolveModFixerUserDataDir(target, legacy)).toBe(target)
  })
})

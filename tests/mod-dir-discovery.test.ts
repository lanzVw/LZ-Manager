import { afterEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  findLogicalModDirs,
  stripDisabledPrefixes
} from '../src/core/mod-dir-discovery'

const roots: string[] = []

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-mod-dirs-'))
  roots.push(root)
  return root
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!
    fs.rmSync(root, { recursive: true, force: true })
  }
})

describe('逻辑同名 Mod 目录发现（R8 主进程与引擎共用）', () => {
  it('剥离任意个 DISABLED_ 前缀；没有前缀或只剩前缀时保持可判定', () => {
    expect(stripDisabledPrefixes('Foo')).toBe('Foo')
    expect(stripDisabledPrefixes('DISABLED_Foo')).toBe('Foo')
    expect(stripDisabledPrefixes('DISABLED_DISABLED_DISABLED_Foo')).toBe('Foo')
    expect(stripDisabledPrefixes('DISABLED_')).toBe('')
  })

  it('返回启用目录与所有重复前缀副本，启用形态优先，相似名称不混入', () => {
    const modRoot = makeRoot()
    const charDir = path.join(modRoot, '角色A')
    const folders = [
      'DISABLED_DISABLED_Many',
      'Many_backup',
      'DISABLED_Many2',
      'Many',
      'DISABLED_Many',
      'DISABLED_DISABLED_DISABLED_Many'
    ]
    for (const folder of folders) fs.mkdirSync(path.join(charDir, folder), { recursive: true })

    const scan = findLogicalModDirs(modRoot, charDir, 'Many')

    expect(scan.ok).toBe(true)
    if (!scan.ok) return
    const names = scan.dirs.map((dir) => path.basename(dir))
    expect(names[0]).toBe('Many')
    expect(names.slice(1)).toEqual(['DISABLED_DISABLED_DISABLED_Many', 'DISABLED_DISABLED_Many', 'DISABLED_Many'].sort((a, b) => a.localeCompare(b)))
    expect(scan.dirs.every((dir) => path.isAbsolute(dir))).toBe(true)
    expect(names).not.toContain('Many_backup')
    expect(names).not.toContain('DISABLED_Many2')
  })

  it('大小写策略显式可控：Windows 默认不敏感，非 Windows 默认严格', () => {
    const modRoot = makeRoot()
    const charDir = path.join(modRoot, '角色A')
    for (const folder of ['Dual', 'DISABLED_Dual', 'DISABLED_DISABLED_Dual']) {
      fs.mkdirSync(path.join(charDir, folder), { recursive: true })
    }

    const insensitive = findLogicalModDirs(modRoot, charDir, 'dual', { caseInsensitive: true })
    expect(insensitive.ok).toBe(true)
    if (insensitive.ok) {
      expect(insensitive.dirs.map((dir) => path.basename(dir))).toHaveLength(3)
      expect(path.basename(insensitive.dirs[0])).toBe('Dual')
    }

    const strict = findLogicalModDirs(modRoot, charDir, 'dual', { caseInsensitive: false })
    expect(strict).toEqual({ ok: true, dirs: [] })
    if (process.platform !== 'win32') {
      expect(findLogicalModDirs(modRoot, charDir, 'dual')).toEqual({ ok: true, dirs: [] })
    }
  })

  it('不存在的角色目录返回可告警的失败，而不是伪装成没有匹配', () => {
    const modRoot = makeRoot()
    const scan = findLogicalModDirs(modRoot, path.join(modRoot, '不存在'), 'Any')
    expect(scan.ok).toBe(false)
    if (!scan.ok) expect(scan.error.length).toBeGreaterThan(0)
    expect(findLogicalModDirs(modRoot, '', 'Any')).toEqual({ ok: true, dirs: [] })
  })
})

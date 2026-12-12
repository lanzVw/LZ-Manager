import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ModEngine } from '../src/core/mod-engine'
import { clampMenuPosition, ContextMenu } from '../src/renderer/components/ui/ContextMenu'
import { findMarketCharacter } from '../src/renderer/utils/gamebanana-character-label'
import { readModPins, toggleModPin, migrateModPins, removeModPin, toggleCharacterPin, sortPinned } from '../src/renderer/utils/pinned-state'

vi.mock('react-dom', async (original) => ({ ...(await original<typeof import('react-dom')>()), createPortal: (node: React.ReactNode) => node }))

describe('右键菜单和置顶', () => {
  beforeEach(() => {
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => values.set(k, v), removeItem: (k: string) => values.delete(k) })
  })
  afterEach(() => vi.unstubAllGlobals())
  it('夹紧并在窗口边缘翻转菜单', () => {
    expect(clampMenuPosition({ x: 790, y: 590 }, { width: 180, height: 240 }, { width: 800, height: 600 })).toEqual({ x: 610, y: 350 })
    expect(clampMenuPosition({ x: 0, y: 0 }, { width: 180, height: 240 }, { width: 800, height: 600 })).toEqual({ x: 8, y: 8 })
  })
  it('菜单使用 CDS 表面、分组、危险和禁用样式', () => {
    vi.stubGlobal('document', { body: {} })
    const html = renderToStaticMarkup(React.createElement(ContextMenu, { position: { x: 20, y: 30 }, onClose: () => {}, groups: [[{ label: '置顶', onSelect: () => {}, icon: '图标' }], [{ label: '删除', danger: true, disabled: true, onSelect: () => {} }]] }))
    for (const part of ['role="menu"', 'bg-surface-popover', 'border-black/10', 'shadow-popover', 'inline-flex items-center align-neg-125', 'border-black/[0.06]', 'text-danger', 'disabled=""']) expect(html).toContain(part)
  })
  it('角色库右键菜单图标具备语义配色区分', () => {
    const modsPageSource = fs.readFileSync(path.join(process.cwd(), 'src/renderer/pages/ModsPage.tsx'), 'utf8')
    expect(modsPageSource).toContain("text-primary ${charPinned ? 'fill-current' : ''}")
    expect(modsPageSource).toContain("text-primary ${modPinned ? 'fill-current' : ''}")
    expect(modsPageSource).toContain('text-cyan-600 dark:text-cyan-400')
    expect(modsPageSource).toContain('text-amber-500')
    expect(modsPageSource).toContain('text-amber-600 dark:text-amber-400')
    expect(modsPageSource).toContain('text-emerald-600 dark:text-emerald-400')
    expect(modsPageSource).toContain('text-danger')
  })
  it('置顶启停和重命名迁移并清除，角色按游戏隔离', () => {
    toggleModPin('C:\\Mods\\A')
    migrateModPins([{ oldFullPath: 'c:/mods/a', newFullPath: 'C:\\Mods\\DISABLED_A', enabled: false }])
    expect(readModPins()).toEqual({ 'C:\\Mods\\DISABLED_A': true })
    migrateModPins([{ oldFullPath: 'C:\\Mods\\DISABLED_A', newFullPath: 'C:\\Mods\\DISABLED_B', enabled: false }])
    expect(removeModPin('C:\\Mods\\DISABLED_B')).toEqual({})
    toggleCharacterPin('zzz', '角色')
    expect(toggleCharacterPin('endfield', '角色')).toEqual({ zzz: { 角色: true }, endfield: { 角色: true } })
  })
  it('置顶排序保持原组内顺序', () => {
    const rows = [{ name: '甲', pinned: false }, { name: '乙', pinned: true }, { name: '丙', pinned: false }, { name: '丁', pinned: true }]
    expect(sortPinned(rows, (x) => x.pinned).map((x) => x.name)).toEqual(['乙', '丁', '甲', '丙'])
    expect(rows.map((x) => x.name)).toEqual(['甲', '乙', '丙', '丁'])
  })
  it('通过中英文名称匹配市场角色，无法匹配时回退', () => {
    const characters = [{ id: '1', name: '维琳娜', enName: 'Velina Airgid', gbCatId: 2 }]
    expect(findMarketCharacter(characters, 'velina airgid')?.id).toBe('1')
    expect(findMarketCharacter(characters, '维琳娜')?.id).toBe('1')
    expect(findMarketCharacter(characters, '未知')).toBeUndefined()
  })
  it('扫描透传元数据并省略不存在的字段', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-context-'))
    try {
      const first = path.join(root, '角色', '模组')
      const second = path.join(root, '角色', '空模组')
      fs.mkdirSync(first, { recursive: true }); fs.mkdirSync(second, { recursive: true })
      fs.writeFileSync(path.join(first, 'mod.json'), JSON.stringify({ modId: 42, url: 'https://gamebanana.com/mods/42', originalName: '原名' }))
      const data = await new ModEngine(root).scanMods()
      expect(data['角色'].find((m) => m.name === '模组')).toMatchObject({ modId: 42, sourceUrl: 'https://gamebanana.com/mods/42', originalName: '原名' })
      const empty = data['角色'].find((m) => m.name === '空模组')!
      expect(empty).not.toHaveProperty('modId'); expect(empty).not.toHaveProperty('sourceUrl'); expect(empty).not.toHaveProperty('originalName')
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })
})

import { afterEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { ConfigStore } from '../src/core/config-store'
import { ConflictDetector } from '../src/core/conflict-detector'
import { ModEngine } from '../src/core/mod-engine'
import { PresetEngine } from '../src/core/preset-engine'

const roots: string[] = []

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-appearance-exclusivity-'))
  roots.push(root)
  return root
}

function addMod(root: string, name: string, options: {
  enabled?: boolean
  sectionId?: string
  tagsSectionId?: string
  tags?: Record<string, any>
  baseMod?: boolean
  ini?: string
} = {}): string {
  const folder = options.enabled === false ? `DISABLED_${name}` : name
  const modDir = path.join(root, '安比', folder)
  fs.mkdirSync(modDir, { recursive: true })
  if (options.sectionId || options.baseMod) {
    fs.writeFileSync(path.join(modDir, 'mod.json'), JSON.stringify({
      ...(options.sectionId ? { appearanceSectionId: options.sectionId } : {}),
      ...(options.baseMod ? { baseMod: true } : {})
    }))
  }
  if (options.tags) {
    fs.writeFileSync(path.join(modDir, 'tags.json'), JSON.stringify(options.tags))
  } else if (options.tagsSectionId) {
    fs.writeFileSync(path.join(modDir, 'tags.json'), JSON.stringify({ qaqm: { appearanceSectionId: options.tagsSectionId } }))
  }
  if (options.ini) fs.writeFileSync(path.join(modDir, 'mod.ini'), options.ini)
  return modDir
}

function enabled(root: string, name: string): boolean {
  return fs.existsSync(path.join(root, '安比', name))
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('外观分区互斥', () => {
  it('section 模式允许 base、skin 与 custom 跨区并存，并只互斥同分区非基底 Mod', async () => {
    const root = makeRoot()
    addMod(root, '原皮一', { sectionId: 'base', enabled: false })
    addMod(root, '原皮二', { sectionId: 'base', enabled: false })
    addMod(root, '付费皮', { sectionId: 'skin:paid', enabled: false })
    addMod(root, '自定义外观', { sectionId: 'custom:hat', enabled: false })
    addMod(root, '基底', { baseMod: true })
    const engine = new ModEngine(root, 'section')

    await engine.toggleMod('安比', '原皮一', true)
    await engine.toggleMod('安比', '付费皮', true)
    await engine.toggleMod('安比', '自定义外观', true)
    expect(enabled(root, '原皮一')).toBe(true)
    expect(enabled(root, '付费皮')).toBe(true)
    expect(enabled(root, '自定义外观')).toBe(true)
    expect(enabled(root, '基底')).toBe(true)

    const result = await engine.toggleMod('安比', '原皮二', true)
    expect(result.disabledSiblings?.map((item) => item.name)).toEqual(['原皮一'])
    expect(enabled(root, '原皮一')).toBe(false)
    expect(enabled(root, '原皮二')).toBe(true)
    expect(enabled(root, '付费皮')).toBe(true)
    expect(enabled(root, '基底')).toBe(true)
  })

  it('character 模式仍整角色互斥，off 模式完全并存', async () => {
    const characterRoot = makeRoot()
    addMod(characterRoot, '原皮', { sectionId: 'base' })
    addMod(characterRoot, '付费皮', { sectionId: 'skin:paid', enabled: false })
    const characterEngine = new ModEngine(characterRoot, 'character')
    await characterEngine.toggleMod('安比', '付费皮', true)
    expect(enabled(characterRoot, '原皮')).toBe(false)

    const offRoot = makeRoot()
    addMod(offRoot, '原皮', { sectionId: 'base' })
    addMod(offRoot, '付费皮', { sectionId: 'skin:paid', enabled: false })
    const offEngine = new ModEngine(offRoot, 'off')
    await offEngine.toggleMod('安比', '付费皮', true)
    expect(enabled(offRoot, '原皮')).toBe(true)
    expect(enabled(offRoot, '付费皮')).toBe(true)
  })

  it('tags.json 优先于 mod.json，缺省读取 mod.json 并统一用于列表和详情', async () => {
    const root = makeRoot()
    const tagged = addMod(root, 'Tagged', { sectionId: 'skin:old', tagsSectionId: 'skin:new' })
    const metadataOnly = addMod(root, 'Metadata', { sectionId: 'custom:one' })
    const lzOnly = addMod(root, 'LzOnly', {
      sectionId: 'skin:old',
      tags: { lz: { appearanceSectionId: 'custom:lz-only' } }
    })
    const qaqmWins = addMod(root, 'QaqmWins', {
      tags: {
        qaqm: { appearanceSectionId: 'skin:primary' },
        lz: { appearanceSectionId: 'skin:fallback' }
      }
    })
    const engine = new ModEngine(root)
    const mods = await engine.scanMods()
    expect(mods['安比'].find((mod) => mod.name === 'Tagged')?.appearanceSectionId).toBe('skin:new')
    expect(engine.getModDetails(tagged)?.appearanceSectionId).toBe('skin:new')
    expect(mods['安比'].find((mod) => mod.name === 'Metadata')?.appearanceSectionId).toBe('custom:one')
    expect(engine.getModDetails(metadataOnly)?.appearanceSectionId).toBe('custom:one')
    expect(mods['安比'].find((mod) => mod.name === 'LzOnly')?.appearanceSectionId).toBe('custom:lz-only')
    expect(engine.getModDetails(lzOnly)?.appearanceSectionId).toBe('custom:lz-only')
    expect(mods['安比'].find((mod) => mod.name === 'QaqmWins')?.appearanceSectionId).toBe('skin:primary')
    expect(engine.getModDetails(qaqmWins)?.appearanceSectionId).toBe('skin:primary')
  })

  it('setModAppearanceSection 双写 qaqm 与 lz，并保留旧 qaqm 用户字段', () => {
    const root = makeRoot()
    const modDir = addMod(root, 'WriteBoth', { sectionId: 'skin:old' })
    fs.writeFileSync(path.join(modDir, 'tags.json'), JSON.stringify({
      qaqm: { appearanceSectionId: 'skin:old', classificationSource: 'legacy', oldQaqmField: 'keep' },
      lz: { appearanceSectionId: 'skin:fallback', lzField: 'keep' },
      tags: [{ id: 'manual', name: '手工标签' }]
    }))

    const engine = new ModEngine(root)
    expect(engine.setModAppearanceSection(modDir, 'custom:new')).toBe(true)

    const tags = JSON.parse(fs.readFileSync(path.join(modDir, 'tags.json'), 'utf8'))
    expect(tags.qaqm).toMatchObject({
      appearanceSectionId: 'custom:new',
      classificationSource: 'user',
      oldQaqmField: 'keep',
      lzField: 'keep'
    })
    expect(tags.lz).toEqual(tags.qaqm)
    expect(tags.tags).toEqual([{ id: 'manual', name: '手工标签' }])
  })

  it('阻止 setModAppearanceSection 写入 Mod 根目录之外的路径', () => {
    const root = makeRoot()
    const outside = path.join(makeRoot(), 'outside')
    fs.mkdirSync(outside)
    expect(new ModEngine(root).setModAppearanceSection(outside, 'skin:paid')).toBe(false)
    expect(fs.existsSync(path.join(outside, 'mod.json'))).toBe(false)
  })

  it('ConfigStore 将旧布尔配置迁移为 section/off，并使镜像字段一致', () => {
    const root = makeRoot()
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ enableOptionAExclusive: true, games: [] }))
    const legacyEnabled = new ConfigStore(root).getConfig()
    expect(legacyEnabled.exclusivityMode).toBe('section')
    expect(legacyEnabled.enableOptionAExclusive).toBe(true)

    const offRoot = makeRoot()
    fs.writeFileSync(path.join(offRoot, 'config.json'), JSON.stringify({ enableOptionAExclusive: false, games: [] }))
    const legacyDisabled = new ConfigStore(offRoot).getConfig()
    expect(legacyDisabled.exclusivityMode).toBe('off')
    expect(legacyDisabled.enableOptionAExclusive).toBe(false)
  })

  it('section 模式下预设可同时还原同角色 base 与 skin', async () => {
    const root = makeRoot()
    const modsRoot = path.join(root, 'Mods')
    const configRoot = path.join(root, 'config')
    fs.mkdirSync(configRoot)
    addMod(modsRoot, '原皮', { sectionId: 'base' })
    addMod(modsRoot, '付费皮', { sectionId: 'skin:paid' })
    const store = new ConfigStore(configRoot)
    const engine = new ModEngine(modsRoot, 'section')
    const presets = new PresetEngine(store, engine)
    const preset = await presets.createPresetFromCurrent('zzz', '双外观')
    expect(preset.success).toBe(true)
    await engine.toggleMod('安比', '原皮', false)
    await engine.toggleMod('安比', '付费皮', false)
    const applied = await presets.applyPreset('zzz', preset.preset!.id)
    expect(applied.success).toBe(true)
    expect(enabled(modsRoot, '原皮')).toBe(true)
    expect(enabled(modsRoot, '付费皮')).toBe(true)
  })

  it('冲突报告标记跨分区、分区 ID 与各自的 active 门控', async () => {
    const root = makeRoot()
    addMod(root, '原皮', {
      sectionId: 'base',
      ini: '[TextureOverrideFace]\nhash = aabbccdd\nif $active\n'
    })
    addMod(root, '付费皮', {
      sectionId: 'skin:paid',
      ini: '[TextureOverrideFace]\nhash = aabbccdd\n'
    })
    const report = await new ConflictDetector(root).detectCharacterConflicts('安比')
    expect(report.allCollisions).toHaveLength(1)
    const collision = report.allCollisions[0]
    expect(collision.isCrossSection).toBe(true)
    const baseSide = collision.modA === '原皮' ? 'A' : 'B'
    expect(collision[`sectionId${baseSide}` as 'sectionIdA' | 'sectionIdB']).toBe('base')
    const skinSide = baseSide === 'A' ? 'B' : 'A'
    expect(collision[`sectionId${skinSide}` as 'sectionIdA' | 'sectionIdB']).toBe('skin:paid')
    expect([collision.hasActiveGateA, collision.hasActiveGateB].sort()).toEqual([false, true])
  })

  it('冲突检测读取 lz-only tags.json 的外观分区', async () => {
    const root = makeRoot()
    addMod(root, '原皮', {
      sectionId: 'base',
      ini: '[TextureOverrideFace]\nhash = aabbccdd\n'
    })
    addMod(root, '新皮', {
      tags: { lz: { appearanceSectionId: 'skin:lz-only' } },
      ini: '[TextureOverrideFace]\nhash = aabbccdd\n'
    })

    const report = await new ConflictDetector(root).detectCharacterConflicts('安比')
    expect(report.allCollisions).toHaveLength(1)
    const collision = report.allCollisions[0]
    expect(collision.isCrossSection).toBe(true)
    expect([collision.sectionIdA, collision.sectionIdB].sort()).toEqual(['base', 'skin:lz-only'])
  })
})

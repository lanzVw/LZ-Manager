import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { getCharactersForGame } from '../src/core/characters-data'

/**
 * 角色库与官方时装目录是两份数据：
 * characters-data.ts 只负责「有哪些角色」，皮肤在 character-skins/catalog.json。
 * 这里守住两者的一致性，避免新增角色后又漏同步时装。
 */
describe('绝区零官方时装目录', () => {
  const catalogPath = path.resolve(
    __dirname,
    '../resources/games/zzz/character-skins/catalog.json'
  )
  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf-8'))
  const roster = getCharactersForGame('zzz')

  it('每个时装角色都能在角色库中找到', () => {
    const names = new Set(roster.map((c) => c.name))
    for (const character of catalog.characters) {
      expect(names.has(character.nameZh), `角色库缺少 ${character.nameZh}`).toBe(true)
    }
  })

  it('计数字段与实际条目一致', () => {
    const actual = catalog.characters.reduce(
      (sum: number, c: any) => sum + c.skins.length,
      0
    )
    expect(catalog.outfitCount).toBe(actual)
    expect(catalog.characterCount).toBe(catalog.characters.length)
  })

  it('每个时装条目都有立绘、中文名与唯一 ID', () => {
    const ids = new Set<string>()
    for (const character of catalog.characters) {
      for (const skin of character.skins) {
        expect(skin.nameZh, `${skin.id} 缺少中文名`).toBeTruthy()
        expect(skin.nameEn, `${skin.id} 缺少英文名`).toBeTruthy()
        expect(ids.has(skin.id), `时装 ID 重复: ${skin.id}`).toBe(false)
        ids.add(skin.id)

        const imagePath = path.resolve(path.dirname(catalogPath), skin.image)
        expect(fs.existsSync(imagePath), `${skin.id} 立绘不存在`).toBe(true)
      }
    }
  })

  it('挽昼三个形态各自都有晴夜闲游', () => {
    for (const name of ['挽昼', '艾尔妲·挽昼', '林德薇恩·挽昼', '德蕾琪娜·挽昼']) {
      const character = catalog.characters.find((c: any) => c.nameZh === name)
      expect(character, `时装目录缺少 ${name}`).toBeTruthy()
      expect(
        character.skins.some((s: any) => s.nameZh === '晴夜闲游'),
        `${name} 缺少晴夜闲游`
      ).toBe(true)
    }
  })
})

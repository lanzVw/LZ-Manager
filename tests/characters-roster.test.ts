import { describe, it, expect } from 'vitest'
import {
  getCharactersForGame,
  normalizeCharacterName,
  detectCharacterForMod
} from '../src/core/characters-data'

/**
 * 回归来源：绝区零与终末地版本更新后新增角色未进库，GameBanana 分类里的
 * 菲欧妮 / 星徽·比利 / 祀 等角色在侧边栏与市场筛选里完全看不到。
 * 同时修正了两处旧数据错误：南宫羽、弭弗的 gbCatId 指向了空分类或别的角色。
 */

describe('角色库：新增角色', () => {
  it('绝区零新增角色已入库且带正确 gbCatId', () => {
    const zzz = getCharactersForGame('zzz')
    const expectMap = {
      菲欧妮: 50547,
      '星徽·比利': 46113,
      希格丽德: 47715,
      南宫羽: 43311
    }
    for (const [name, catId] of Object.entries(expectMap)) {
      const entry = zzz.find((c) => c.name === name)
      expect(entry, `缺少角色 ${name}`).toBeTruthy()
      expect(entry.gbCatId, `${name} 的 gbCatId 不对`).toBe(catId)
    }
  })

  it('终末地新增角色已入库且带正确 gbCatId', () => {
    const ef = getCharactersForGame('endfield')
    const expectMap = {
      祀: 50297,
      弭弗: 46272,
      提弗洛斯: 48868
    }
    for (const [name, catId] of Object.entries(expectMap)) {
      const entry = ef.find((c) => c.name === name)
      expect(entry, `缺少角色 ${name}`).toBeTruthy()
      expect(entry.gbCatId, `${name} 的 gbCatId 不对`).toBe(catId)
    }
  })

  it('2026-12 新角色已入库，已有市场分类的角色带正确 gbCatId', () => {
    const zzz = getCharactersForGame('zzz')
    const zzzExpectMap = {
      卡芙卡: 52089,
      知更鸟: 52088,
      挽昼: 52084
    }
    for (const [name, catId] of Object.entries(zzzExpectMap)) {
      const entry = zzz.find((c) => c.name === name)
      expect(entry, `缺少角色 ${name}`).toBeTruthy()
      expect(entry.gbCatId, `${name} 的 gbCatId 不对`).toBe(catId)
    }
    for (const name of ['休琪·赫蒙德', '塞西莉亚·罗蕾']) {
      const entry = zzz.find((c) => c.name === name)
      expect(entry, `缺少角色 ${name}`).toBeTruthy()
      expect(entry.gbCatId, `${name} 暂无独立市场分类`).toBeNull()
    }

    const ef = getCharactersForGame('endfield')
    const kay = ef.find((c) => c.name === '小刻')
    expect(kay, '缺少角色 小刻').toBeTruthy()
    expect(kay.enName).toBe('Kay')
    expect(kay.gbCatId).toBe(51898)
    const mimino = ef.find((c) => c.enName === 'Mimino')
    expect(mimino, '缺少角色 Mimino').toBeTruthy()
    expect(mimino.gbCatId).toBeNull()
  })

  it('2026-11 新增干员已入库，暂无市场分类时 gbCatId 为 null', () => {
    const ef = getCharactersForGame('endfield')
    const expectMap: Array<[string, string]> = [
      ['明河', 'Argent Flow'],
      ['噗切娜', 'Purrchena']
    ]
    for (const [name, enName] of expectMap) {
      const entry = ef.find((c) => c.name === name)
      expect(entry, `缺少角色 ${name}`).toBeTruthy()
      expect(entry.enName).toBe(enName)
      // GameBanana 尚无对应分类，先留 null，市场会降级为按 enName 关键词搜索
      expect(entry.gbCatId, `${name} 的 gbCatId 应为 null`).toBeNull()
    }
  })

  it('卡繆按国服官网统一为卡缪，旧写法仍能归一', () => {
    const ef = getCharactersForGame('endfield')
    expect(ef.find((c) => c.id === 'camille')?.name).toBe('卡缪')
    expect(normalizeCharacterName('卡繆', 'endfield')).toBe('卡缪')
    expect(normalizeCharacterName('卡米尔', 'endfield')).toBe('卡缪')
    expect(normalizeCharacterName('Argent Flow', 'endfield')).toBe('明河')
    expect(normalizeCharacterName('Purrchena', 'endfield')).toBe('噗切娜')
    expect(normalizeCharacterName('Mimino', 'endfield')).toBe('米米诺')
    expect(normalizeCharacterName('米米洛', 'endfield')).toBe('米米诺')
  })

  it('每个角色的 gbCatId 唯一，不会两个角色抢同一个分类', () => {
    for (const game of ['zzz', 'endfield', 'wuwa']) {
      const list = getCharactersForGame(game)
      const seen = new Map()
      for (const c of list) {
        if (!c.gbCatId) continue
        expect(seen.has(c.gbCatId), `${game} 中 ${c.name} 与 ${seen.get(c.gbCatId)} 共用分类 ${c.gbCatId}`).toBe(false)
        seen.set(c.gbCatId, c.name)
      }
    }
  })

  it('挽昼的三个形态按市场分类拆为独立角色', () => {
    const zzz = getCharactersForGame('zzz')
    const sunbringer = zzz.find((c) => c.id === 'sunbringer')
    expect(sunbringer, '缺少角色 挽昼').toBeTruthy()
    expect(sunbringer.gbCatId).toBe(52084)

    const forms: Array<[string, number, string, string]> = [
      ['艾尔妲·挽昼', 52085, 'Eldreda Sunbringer', 'eldreda_sunbringer'],
      ['林德薇恩·挽昼', 52086, 'Lindverne Sunbringer', 'lindverne_sunbringer'],
      ['德蕾琪娜·挽昼', 52087, 'Dracaene Sunbringer', 'dracaene_sunbringer']
    ]
    for (const [name, catId, enName, id] of forms) {
      const entry = zzz.find((c) => c.id === id)
      expect(entry, `缺少角色 ${name}`).toBeTruthy()
      expect(entry.name).toBe(name)
      expect(entry.enName).toBe(enName)
      expect(entry.gbCatId).toBe(catId)
      expect(
        detectCharacterForMod({ subCategory: { id: catId, name: enName } }, 'zzz')
      ).toBe(name)
    }
  })

  /**
   * 赛维里安·洛威尔是新版本角色，GameBanana 上尚无他的 Mod 与分类，
   * gbCatId 只能先留 null —— 代码会降级为按 enName 关键词搜索，功能不受影响。
   * 等市场出现分类后再补 gbCatId。
   */
  it('尚无市场分类的角色允许 gbCatId 为 null，且仍能按英文名检索', () => {
    const zzz = getCharactersForGame('zzz')
    const entry = zzz.find((c) => c.name === '赛维里安·洛威尔')
    expect(entry, '缺少角色 赛维里安·洛威尔').toBeTruthy()
    expect(entry.gbCatId).toBeNull()
    expect(entry.enName).toBe('Severian Lowell')
  })
})

describe('角色库：鸣潮新角色与名称修正', () => {
  it('3.5-3.8 期间新增角色已入库且带正确 gbCatId', () => {
    const wuwa = getCharactersForGame('wuwa')
    const expectById: Record<string, number> = {
      brant: 35523,
      buling: 41161,
      denia: 44602,
      hsin: 46598,
      jingran: 46597,
      lily: 51218,
      lucy: 46187,
      luuk: 43761,
      qiuyuan: 40825,
      rebecca: 46188,
      sigrika: 44420,
      suoming: 46593,
      yangyang_xuanling: 46594
    }
    for (const [id, catId] of Object.entries(expectById)) {
      const entry = wuwa.find((c) => c.id === id)
      expect(entry, `缺少角色 ${id}`).toBeTruthy()
      expect(entry.gbCatId, `${id} 的 gbCatId 不对`).toBe(catId)
    }
  })

  it('旧译名已按国服官方名修正', () => {
    const wuwa = getCharactersForGame('wuwa')
    expect(wuwa.find((c) => c.id === 'ciaccona')?.name).toBe('夏空')
    expect(wuwa.find((c) => c.id === 'roccia')?.name).toBe('洛可可')
    expect(wuwa.find((c) => c.id === 'mornye')?.name).toBe('莫宁')
    expect(wuwa.find((c) => c.id === 'qingxiao')?.name).toBe('清宵')
  })

  it('旧译名与英文名都能归一到官方名', () => {
    const cases: Array<[string, string]> = [
      ['恰空', '夏空'],
      ['洛琪亚', '洛可可'],
      ['青霄', '清宵'],
      ['Qingxiao', '清宵'],
      ['Brant', '布兰特'],
      ['Buling', '卜灵'],
      ['Hsin', '心'],
      ['Jingran', '景燃'],
      ['Luuk', '陆·赫斯'],
      ['陆赫斯', '陆·赫斯'],
      ['Suoming', '锁暝'],
      ['Yangyang: Xuanling', '秧秧·玄翎'],
      ['秧秧玄翎', '秧秧·玄翎']
    ]
    for (const [raw, expected] of cases) {
      expect(normalizeCharacterName(raw, 'wuwa')).toBe(expected)
    }
  })
})

describe('角色库：别名归一', () => {
  const cases: Array<[string, string, string]> = [
    ['菲尼克斯', 'zzz', '菲欧妮'],
    ['Phoenix Reffaella', 'zzz', '菲欧妮'],
    ['雷菲拉', 'zzz', '菲欧妮'],
    ['Aria (Robot)', 'zzz', '爱芮'],
    ['星光比利', 'zzz', '星徽·比利'],
    ['Starlight Billy', 'zzz', '星徽·比利'],
    ['希格莉德', 'zzz', '希格丽德'],
    ['Si', 'endfield', '祀'],
    ['Typhoeus', 'endfield', '提弗洛斯'],
    ['Mi Fu', 'endfield', '弭弗'],
    ['赛维里安', 'zzz', '赛维里安·洛威尔'],
    ['塞维里安', 'zzz', '赛维里安·洛威尔'],
    ['Severian', 'zzz', '赛维里安·洛威尔'],
    ['Severian Lowell', 'zzz', '赛维里安·洛威尔'],
    ['Kafka', 'zzz', '卡芙卡'],
    ['Robin', 'zzz', '知更鸟'],
    ['Hugie', 'zzz', '休琪·赫蒙德'],
    ['Hugie Hermond', 'zzz', '休琪·赫蒙德'],
    ['Cecilia', 'zzz', '塞西莉亚·罗蕾'],
    ['Cecilia Lorei', 'zzz', '塞西莉亚·罗蕾'],
    ['Sunbringer', 'zzz', '挽昼'],
    ['Eldreda', 'zzz', '艾尔妲·挽昼'],
    ['Eldreda Sunbringer', 'zzz', '艾尔妲·挽昼'],
    ['Lindverne', 'zzz', '林德薇恩·挽昼'],
    ['Lindverne Sunbringer', 'zzz', '林德薇恩·挽昼'],
    ['Dracaene', 'zzz', '德蕾琪娜·挽昼'],
    ['Dracaene Sunbringer', 'zzz', '德蕾琪娜·挽昼'],
    ['德雷琪娜', 'zzz', '德蕾琪娜·挽昼'],
    ['Kay', 'endfield', '小刻']
  ]
  for (const [raw, game, expected] of cases) {
    it(`${raw} → ${expected}`, () => {
      expect(normalizeCharacterName(raw, game)).toBe(expected)
    })
  }

  it('提弗洛斯与弭弗是两个独立干员，不能互相归一', () => {
    expect(normalizeCharacterName('提弗洛斯', 'endfield')).not.toBe(normalizeCharacterName('弭弗', 'endfield'))
  })
})

describe('角色库：从市场标题自动识别', () => {
  const cases: Array<[string, string, string]> = [
    ['Phoenix Ballet Heels & Recolor', 'zzz', '菲欧妮'],
    ['Starlight Billy - Pompey', 'zzz', '星徽·比利'],
    ['Si - Blooming Ink', 'endfield', '祀'],
    ['Mi Fu - Battle Maiden', 'endfield', '弭弗'],
    ['Typhoeus Fashionable Clothing', 'endfield', '提弗洛斯'],
    ['Kay - Sweety Fox', 'endfield', '小刻'],
    ['Mimino Support Uniform', 'endfield', '米米诺'],
    ['Hugie Hermond Casual', 'zzz', '休琪·赫蒙德'],
    ['Cecilia Lorei Dress', 'zzz', '塞西莉亚·罗蕾'],
    ['Sunbringer - Eldreda Form', 'zzz', '挽昼'],
    ['Eldreda Sunbringer Outfit', 'zzz', '艾尔妲·挽昼'],
    ['Lindverne Sunbringer Outfit', 'zzz', '林德薇恩·挽昼'],
    ['Dracaene Sunbringer Outfit', 'zzz', '德蕾琪娜·挽昼']
  ]
  for (const [title, game, expected] of cases) {
    it(`"${title}" → ${expected}`, () => {
      expect(detectCharacterForMod({ name: title, title }, game)).toBe(expected)
    })
  }
})

import { describe, it, expect } from 'vitest'
import { buildMoveCharacterCandidates } from '../src/renderer/utils/move-mod-characters'

describe('移动模组的角色候选', () => {
  it('包含角色库里尚未安装 Mod 的角色', () => {
    const result = buildMoveCharacterCandidates({
      roster: [
        { id: 'all', name: '全部角色' },
        { id: 'sunbringer', name: '挽昼' },
        { id: 'eldreda_sunbringer', name: '艾尔妲·挽昼' },
        { id: 'lindverne_sunbringer', name: '林德薇恩·挽昼' },
        { id: 'dracaene_sunbringer', name: '德雷琪娜·挽昼' }
      ],
      mods: [{ characterName: '简' }],
      avatars: { '维琳娜': 'D:/avatars/velina.png' },
      currentCharacter: '挽昼'
    })

    expect(result).toContain('艾尔妲·挽昼')
    expect(result).toContain('林德薇恩·挽昼')
    expect(result).toContain('德雷琪娜·挽昼')
    expect(result).toContain('简')
    expect(result).toContain('维琳娜')
    expect(result).not.toContain('挽昼')
    expect(result).not.toContain('全部角色')
  })

  it('去重并过滤空名称', () => {
    const result = buildMoveCharacterCandidates({
      roster: [{ id: 'a', name: '角色甲' }, { id: 'empty', name: '   ' }],
      mods: [{ characterName: '角色甲' }, { characterName: '' }],
      avatars: { '角色甲': 'a.png', '角色乙': 'b.png' },
      currentCharacter: '角色丙'
    })

    expect(result.filter((name) => name === '角色甲')).toHaveLength(1)
    expect(result).toContain('角色乙')
    expect(result).not.toContain('')
  })

  it('没有任何数据源时返回空列表', () => {
    expect(
      buildMoveCharacterCandidates({ currentCharacter: '挽昼' })
    ).toEqual([])
  })
})

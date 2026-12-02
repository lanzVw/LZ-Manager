import { describe, it, expect } from 'vitest'
import path from 'path'
import os from 'os'
import { GameFocusService } from '../src/main/game-focus-service'
import type { GameConfig } from '../src/core/types'

const game = (overrides: Partial<GameConfig> & Pick<GameConfig, 'id' | 'name'>): GameConfig => ({
  shortName: overrides.name,
  gamePath: '',
  modFolderPath: '',
  modLoaderPath: '',
  ...overrides
})

const makeService = () => {
  const service = new GameFocusService(path.join(os.tmpdir(), 'lz-fake-binaries'))
  service.setGames([
    game({
      id: 'endfield',
      name: '明日方舟终末地',
      shortName: '终末地',
      gamePath: 'E:\\Hypergryph Launcher\\games\\Endfield Game\\Endfield.exe'
    }),
    game({
      id: 'zzz',
      name: '绝区零',
      shortName: '绝区零',
      gamePath: 'E:\\miHoYo Launcher\\games\\ZenlessZoneZero Game\\ZenlessZoneZero.exe'
    }),
    game({
      id: 'honkai-star-rail',
      name: '崩坏：星穹铁道',
      shortName: '星穹铁道'
    })
  ])
  return service
}

describe('GameFocusService 前台游戏匹配', () => {
  it('普通应用的窗口标题包含游戏名时不得识别为游戏', () => {
    const service = makeService()

    expect(service.findMatchingGame('chrome.exe', '终末地攻略 - Google Chrome')).toBeNull()
    expect(service.findMatchingGame('Code.exe', '绝区零 - Visual Studio Code')).toBeNull()
    expect(service.findMatchingGame('explorer.exe', '明日方舟终末地')).toBeNull()
  })

  it('配置的游戏进程仍可正常匹配', () => {
    const service = makeService()

    expect(service.findMatchingGame('Endfield.exe')?.id).toBe('endfield')
    expect(service.findMatchingGame('ZenlessZoneZero.exe')?.id).toBe('zzz')
  })

  it('未配置 gamePath 时仍可通过内置官方进程清单匹配', () => {
    const service = makeService()

    expect(service.findMatchingGame('StarRail.exe')?.id).toBe('honkai-star-rail')
  })

  it('进程名优先于窗口标题，真实游戏不会被标题带偏', () => {
    const service = makeService()

    expect(service.findMatchingGame('ZenlessZoneZero.exe', '终末地攻略')).toMatchObject({
      id: 'zzz'
    })
  })

  it('目标进程判定同样不接受仅标题命中', () => {
    const service = makeService()

    expect(service.isTargetGameProcess('chrome.exe')).toBe(false)
    expect(service.isTargetGameProcess('Endfield.exe')).toBe(true)
  })
})

import { describe, it, expect } from 'vitest'
import type { HotkeyConflictReport } from '../src/core/types'
import {
  createInitialHotkeyConflictState,
  hotkeyConflictReducer,
  shouldStartHotkeyScan
} from '../src/renderer/components/hotkeyConflictState'

function makeReport(enabledModCount: number): HotkeyConflictReport {
  return {
    scannedAt: 1000,
    enabledModCount,
    scannedIniCount: enabledModCount,
    groups: [],
    warnings: []
  }
}

describe('hotkeyConflictState 切游戏竞态', () => {
  it('扫描途中切换游戏会重置 scanning，并允许新游戏立即扫描', () => {
    let state = createInitialHotkeyConflictState('zzz')
    state = hotkeyConflictReducer(state, { type: 'SCAN_START' })
    expect(state.scanning).toBe(true)

    state = hotkeyConflictReducer(state, { type: 'SWITCH_GAME', gameId: 'wuwa', nextSeq: 2 })

    expect(state.activeGameId).toBe('wuwa')
    expect(state.scanning).toBe(false)
    expect(state.report).toBeNull()
    expect(shouldStartHotkeyScan(true, state, 'wuwa')).toBe(true)
  })

  it('旧游戏的迟到结果不会写入新游戏', () => {
    let state = createInitialHotkeyConflictState('zzz')
    state = hotkeyConflictReducer(state, { type: 'SCAN_START' })
    state = hotkeyConflictReducer(state, { type: 'SWITCH_GAME', gameId: 'wuwa', nextSeq: 2 })
    state = hotkeyConflictReducer(state, { type: 'SCAN_START' })

    state = hotkeyConflictReducer(state, {
      type: 'SCAN_SUCCESS',
      gameId: 'zzz',
      report: makeReport(9),
      fingerprint: 'zzz'
    })

    expect(state.scanning).toBe(true)
    expect(state.report).toBeNull()
  })

  it('无 Mod 目录时结束加载并给出错误文案', () => {
    let state = createInitialHotkeyConflictState('zzz')
    state = hotkeyConflictReducer(state, { type: 'SCAN_START' })
    state = hotkeyConflictReducer(state, {
      type: 'SCAN_SUCCESS',
      gameId: 'zzz',
      report: null,
      fingerprint: '',
      errorMsg: '当前游戏未配置 Mod 目录，无法扫描热键冲突'
    })

    expect(state.scanning).toBe(false)
    expect(state.report).toBeNull()
    expect(state.errorMsg).toContain('未配置 Mod 目录')
  })
})

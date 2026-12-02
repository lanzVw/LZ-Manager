import { describe, it, expect } from 'vitest'
import type { ModStorageEntry, ModStorageReport } from '../src/core/types'
import {
  buildLiveModPathSet,
  createInitialStorageHealthState,
  normalizeModPathKey,
  shouldStartInitialScan,
  storageHealthReducer
} from '../src/renderer/components/storageHealthState'

function makeReport(modRoot: string, modName: string): ModStorageReport {
  const entry: ModStorageEntry = {
    characterName: '雅',
    modName,
    folderName: modName,
    fullPath: `${modRoot}\\雅\\${modName}`,
    enabled: true,
    sizeBytes: 1024,
    fileCount: 2,
    iniCount: 1,
    maxPathLength: 40,
    longestPath: `${modRoot}\\雅\\${modName}\\mod.ini`,
    isBaseMod: false,
    flags: { duplicate: false, emptyShell: false, longPath: 'none' }
  }
  return {
    scannedAt: 1000,
    modRoot,
    totalSize: 1024,
    totalFiles: 2,
    modCount: 1,
    enabledModCount: 1,
    characterTotals: [{ characterName: '雅', modCount: 1, sizeBytes: 1024 }],
    mods: [entry],
    duplicateGroups: [],
    emptyShells: [],
    longPaths: [],
    warnings: []
  }
}

describe('storageHealthState 竞态与切游戏状态机', () => {
  it('扫描途中切换游戏会立即重置 scanning 且拦截旧游戏报告回写', () => {
    let state = createInitialStorageHealthState('zzz')
    state = storageHealthReducer(state, { type: 'SCAN_START', seq: 1, gameId: 'zzz' })
    expect(state.scanning).toBe(true)

    // 在旧扫描返回前切到鸣潮
    state = storageHealthReducer(state, {
      type: 'SWITCH_GAME',
      gameId: 'wuwa',
      nextScanSeq: 2,
      nextDeleteSeq: 1
    })

    // 关键断言：scanning 必须被清零，新游戏才能立刻自动扫描而不会永久卡死
    expect(state.activeGameId).toBe('wuwa')
    expect(state.scanning).toBe(false)
    expect(state.report).toBeNull()
    expect(shouldStartInitialScan(true, state, 'wuwa')).toBe(true)

    // 新游戏发起扫描 (seq=3)
    state = storageHealthReducer(state, { type: 'SCAN_START', seq: 3, gameId: 'wuwa' })
    expect(state.scanning).toBe(true)

    // 旧游戏 zzz 的延迟结果 (seq=1) 抵达，必须被完全丢弃
    const oldReport = makeReport('F:\\ModsA', 'OldZzzMod')
    state = storageHealthReducer(state, {
      type: 'SCAN_SUCCESS',
      seq: 1,
      gameId: 'zzz',
      report: oldReport,
      fingerprint: 'zzz'
    })
    expect(state.scanning).toBe(true)
    expect(state.report).toBeNull()

    // 新游戏 wuwa 的结果 (seq=3) 抵达，正常落盘
    const newReport = makeReport('F:\\ModsB', 'WuwaMod')
    state = storageHealthReducer(state, {
      type: 'SCAN_SUCCESS',
      seq: 3,
      gameId: 'wuwa',
      report: newReport,
      fingerprint: 'wuwa'
    })
    expect(state.scanning).toBe(false)
    expect(state.report?.mods[0].modName).toBe('WuwaMod')
  })

  it('扫描期间阻止打开删除确认；旧扫描周期的异步删除结果不会污染新扫描', () => {
    const report1 = makeReport('F:\\Mods', 'ModA')
    let state = createInitialStorageHealthState('zzz')
    state = storageHealthReducer(state, { type: 'SCAN_START', seq: 1, gameId: 'zzz' })
    state = storageHealthReducer(state, {
      type: 'SCAN_SUCCESS',
      seq: 1,
      gameId: 'zzz',
      report: report1,
      fingerprint: 'fp1'
    })

    // 开启删除并在途删除
    state = storageHealthReducer(state, { type: 'OPEN_DELETE_CONFIRM', entry: report1.mods[0] })
    expect(state.deleteTarget?.modName).toBe('ModA')
    state = storageHealthReducer(state, {
      type: 'DELETE_START',
      delSeq: 1,
      scanSeq: 1,
      gameId: 'zzz'
    })
    expect(state.deleting).toBe(true)

    // 假设此时发起重扫 (seq=2)
    state = storageHealthReducer(state, { type: 'SCAN_START', seq: 2, gameId: 'zzz' })
    // 扫描中不允许打开删除确认
    state = storageHealthReducer(state, { type: 'OPEN_DELETE_CONFIRM', entry: report1.mods[0] })
    expect(state.deleteTarget).toBeNull()

    // 旧删除 (delSeq=1, scanSeq=1) 晚到，不得污染当前 scanSeq=2 状态
    state = storageHealthReducer(state, {
      type: 'DELETE_SUCCESS',
      delSeq: 1,
      scanSeq: 1,
      gameId: 'zzz',
      fullPath: report1.mods[0].fullPath
    })
    expect(state.mutatedSinceScan).toBe(false)
    expect(state.deletedPaths).toEqual({})
  })

  it('liveModPaths 识别外部改名/停用造成的过期路径', () => {
    const live = buildLiveModPathSet({
      雅: [{ fullPath: 'F:\\Mods\\雅\\DISABLED_ModA' }]
    })
    expect(live.has(normalizeModPathKey('f:/mods/雅/disabled_moda'))).toBe(true)
    expect(live.has(normalizeModPathKey('F:\\Mods\\雅\\ModA'))).toBe(false)
  })
})

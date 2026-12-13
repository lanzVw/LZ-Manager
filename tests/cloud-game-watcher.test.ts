import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GameConfig } from '../src/core/types'
import {
  CloudGameWatcher,
  type CloudGamePauseChange,
  type CloudGameWatcherDeps
} from '../src/main/cloud-game-watcher'

function makeGame(id: string, execName = 'game.exe'): GameConfig {
  return {
    id,
    name: id,
    shortName: id,
    gamePath: `/games/${id}/${execName}`,
    modFolderPath: `/mods/${id}`,
    modLoaderPath: '/loader.exe'
  }
}

interface Harness {
  watcher: CloudGameWatcher
  changes: CloudGamePauseChange[]
  runningCalls: string[][]
  listCalls: number
  setRunning: (value: boolean | Error) => void
  setPending: (value: boolean) => void
  setGames: (games: GameConfig[]) => void
  setPauseEnabled: (value: boolean) => void
  setCandidates: (factory: (game: GameConfig) => string[]) => void
  /** 下一次探测返回该 Promise，之后恢复普通值 */
  setNextRunningPromise: (value: Promise<boolean>) => void
}

function createHarness(
  overrides: Partial<CloudGameWatcherDeps> = {},
  games: GameConfig[] = [makeGame('zzz')]
): Harness {
  const changes: CloudGamePauseChange[] = []
  const runningCalls: string[][] = []
  let runningResult: boolean | Error = false
  let nextRunningPromise: Promise<boolean> | null = null
  let pending = true
  let currentGames = games
  let pauseEnabled = true
  let candidateFactory: (game: GameConfig) => string[] = () => ['GameProcess.exe']

  const harness: Harness = {
    watcher: null as any,
    changes,
    runningCalls,
    listCalls: 0,
    setRunning: (value) => { runningResult = value },
    setPending: (value) => { pending = value },
    setGames: (next) => { currentGames = next },
    setPauseEnabled: (value) => { pauseEnabled = value },
    setCandidates: (factory) => { candidateFactory = factory },
    setNextRunningPromise: (value) => { nextRunningPromise = value }
  }

  harness.watcher = new CloudGameWatcher({
    listGames: () => {
      harness.listCalls += 1
      return currentGames
    },
    hasPendingWork: () => pending,
    getCandidateProcessNames: (game) => (game ? candidateFactory(game) : []),
    isGameRunning: async (names) => {
      runningCalls.push(names)
      if (nextRunningPromise) {
        const promise = nextRunningPromise
        nextRunningPromise = null
        return promise
      }
      if (runningResult instanceof Error) throw runningResult
      return runningResult
    },
    isPauseEnabled: () => pauseEnabled,
    intervalMs: 1000,
    ...overrides
  }, (change) => changes.push(change))

  return harness
}

async function advance(ms = 1000): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('CloudGameWatcher T20 队列级运行态与防抖', () => {
  it('true 立即暂停；连续 2 次 false 才恢复；单次 true 清零计数', async () => {
    const h = createHarness()
    h.setRunning(true)
    h.watcher.start()

    await advance()
    expect(h.watcher.isPaused()).toBe(true)
    expect(h.changes).toEqual([{
      paused: true,
      snapshot: { pausedByGame: true, consecutiveNotRunning: 0, monitoredGameIds: ['zzz'] }
    }])

    await advance()
    expect(h.changes).toHaveLength(1)

    h.setRunning(false)
    await advance()
    expect(h.watcher.isPaused()).toBe(true)
    expect(h.watcher.getSnapshot().consecutiveNotRunning).toBe(1)
    expect(h.changes).toHaveLength(1)

    h.setRunning(true)
    await advance()
    expect(h.watcher.getSnapshot().consecutiveNotRunning).toBe(0)

    // true 已清零：再来一次 false 不足以恢复
    h.setRunning(false)
    await advance()
    expect(h.watcher.isPaused()).toBe(true)
    expect(h.changes).toHaveLength(1)

    await advance()
    expect(h.watcher.isPaused()).toBe(false)
    expect(h.changes).toHaveLength(2)
    expect(h.changes[1].snapshot).toEqual({
      pausedByGame: false,
      consecutiveNotRunning: 0,
      monitoredGameIds: ['zzz']
    })
  })

  it('多游戏一轮只探测一次：候选并集按规格回退口径合并去重', async () => {
    const games = [
      { ...makeGame('aaa'), gamePath: '/games/aaa/fallback-a.exe' },
      { ...makeGame('bbb'), gamePath: '/games/bbb/B.exe' },
      { ...makeGame('ccc'), gamePath: '' }
    ]
    const h = createHarness({}, games)
    h.setCandidates((game) => {
      if (game.id === 'aaa') return ['A.exe', 'Shared.exe']
      if (game.id === 'bbb') return []
      return ['shared.EXE', 'C.exe']
    })
    h.setRunning(true)
    h.watcher.start()

    await advance()

    expect(h.runningCalls).toHaveLength(1)
    expect(h.runningCalls[0].map((name) => name.toLowerCase()).sort()).toEqual(
      ['a.exe', 'shared.exe', 'b.exe', 'c.exe'].sort()
    )
    // 任一游戏候选命中（聚合探测返回 true）即整体暂停
    expect(h.watcher.isPaused()).toBe(true)
  })

  it('候选全空时不调用探测且不改变暂停态', async () => {
    const h = createHarness()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.setRunning(true)
    h.watcher.start()
    await advance()
    expect(h.watcher.isPaused()).toBe(true)
    expect(h.runningCalls).toHaveLength(1)

    h.setGames([{ ...makeGame('zzz'), gamePath: '' }])
    h.setCandidates(() => [])
    h.setRunning(false)
    await advance()

    expect(h.runningCalls).toHaveLength(1)
    expect(h.watcher.isPaused()).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('没有可用候选进程名'))
  })

  it('pauseWhenGameRunning=false 的游戏不探测、不暂停', async () => {
    const h = createHarness()
    h.setPauseEnabled(false)
    h.setRunning(true)
    h.watcher.start()

    await advance()
    await advance()

    expect(h.runningCalls).toHaveLength(0)
    expect(h.watcher.isPaused()).toBe(false)
  })

  it('队列为空时不轮询；清空后已在暂停的队列复位并回调', async () => {
    const h = createHarness()
    h.setRunning(true)
    h.watcher.start()
    await advance()
    expect(h.watcher.isPaused()).toBe(true)

    h.setPending(false)
    await advance()
    expect(h.listCalls).toBe(1)
    expect(h.runningCalls).toHaveLength(1)
    expect(h.watcher.isPaused()).toBe(false)
    expect(h.changes.at(-1)).toEqual({
      paused: false,
      snapshot: { pausedByGame: false, consecutiveNotRunning: 0, monitoredGameIds: ['zzz'] }
    })
  })

  it('stop 后不再轮询，start 幂等', async () => {
    const h = createHarness()
    h.setRunning(true)
    h.watcher.start()
    h.watcher.start()

    await advance()
    expect(h.runningCalls).toHaveLength(1)

    h.watcher.stop()
    await advance(5000)
    expect(h.runningCalls).toHaveLength(1)
    expect(h.watcher.isRunning()).toBe(false)
  })

  it('探测抛错不崩溃、保留上一状态', async () => {
    const h = createHarness()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.setRunning(true)
    h.watcher.start()
    await advance()
    expect(h.watcher.isPaused()).toBe(true)

    h.setRunning(new Error('tasklist failed'))
    await advance()
    expect(h.watcher.isPaused()).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('探测游戏进程失败'))

    h.setRunning(false)
    await advance()
    await advance()
    expect(h.watcher.isPaused()).toBe(false)
  })

  it('单游戏候选计算抛错时其它游戏仍参与聚合探测', async () => {
    const games = [makeGame('bad'), makeGame('good')]
    const h = createHarness({}, games)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.setCandidates((game) => {
      if (game.id === 'bad') throw new Error('candidate boom')
      return ['Good.exe']
    })
    h.setRunning(true)
    h.watcher.start()

    await advance()

    expect(h.runningCalls).toHaveLength(1)
    expect(h.runningCalls[0]).toEqual(['Good.exe'])
    expect(h.watcher.isPaused()).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('计算游戏 bad 候选进程名失败'))
  })
})

describe('CloudGameWatcher generation 与重入', () => {
  it('stop→start 后在途旧结果不写入新周期状态', async () => {
    const h = createHarness()
    const firstProbe = deferred<boolean>()
    h.setNextRunningPromise(firstProbe.promise)
    h.watcher.start()

    await advance()
    expect(h.runningCalls).toHaveLength(1)

    h.watcher.stop()
    h.setRunning(true)
    h.watcher.start()
    await advance()
    expect(h.runningCalls).toHaveLength(2)
    expect(h.watcher.isPaused()).toBe(true)
    expect(h.changes).toHaveLength(1)

    // 旧周期结果此刻返回 false，但 generation 已变，必须丢弃
    firstProbe.resolve(false)
    await vi.advanceTimersByTimeAsync(0)

    expect(h.watcher.isPaused()).toBe(true)
    expect(h.watcher.getSnapshot().consecutiveNotRunning).toBe(0)
    expect(h.changes).toHaveLength(1)
  })

  it('stop 于探测 await 期间后状态不变且无后续回调', async () => {
    const h = createHarness()
    const probe = deferred<boolean>()
    h.setNextRunningPromise(probe.promise)
    h.watcher.start()

    await advance()
    expect(h.runningCalls).toHaveLength(1)

    h.watcher.stop()
    probe.resolve(true)
    await vi.advanceTimersByTimeAsync(0)

    expect(h.watcher.isPaused()).toBe(false)
    expect(h.changes).toHaveLength(0)

    await advance(5000)
    expect(h.runningCalls).toHaveLength(1)
  })

  it('慢探测跨两轮不重入', async () => {
    const h = createHarness()
    const probe = deferred<boolean>()
    h.setNextRunningPromise(probe.promise)
    h.setRunning(true)
    h.watcher.start()

    await advance()
    expect(h.runningCalls).toHaveLength(1)

    await advance(3000)
    expect(h.runningCalls).toHaveLength(1)

    probe.resolve(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.watcher.isPaused()).toBe(true)

    await advance()
    expect(h.runningCalls).toHaveLength(2)
  })
})

describe('CloudGameWatcher 游戏列表变化', () => {
  it('未暂停时连续未运行计数封顶，不无限增长', async () => {
    const h = createHarness()
    h.setRunning(false)
    h.watcher.start()

    for (let i = 0; i < 4; i += 1) await advance()

    expect(h.watcher.isPaused()).toBe(false)
    expect(h.watcher.getSnapshot().consecutiveNotRunning).toBe(2)
    expect(h.changes).toHaveLength(0)
  })

  it('有游戏但暂停开关全部读取失败时保留上一暂停态', async () => {
    let pauseEnabledRead = true
    let failReads = false
    const h = createHarness({
      isPauseEnabled: () => {
        pauseEnabledRead = true
        if (failReads) throw new Error('config broken')
        return true
      }
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.setRunning(true)
    h.watcher.start()
    await advance()
    expect(h.watcher.isPaused()).toBe(true)
    expect(pauseEnabledRead).toBe(true)

    failReads = true
    await advance()

    expect(h.watcher.isPaused()).toBe(true)
    expect(h.changes).toHaveLength(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('所有游戏暂停开关均读取失败'))
  })

  it('删除最后一个游戏后回调与快照一致，暂停态复位', async () => {
    const h = createHarness()
    h.setRunning(true)
    h.watcher.start()
    await advance()
    expect(h.watcher.isPaused()).toBe(true)

    h.setGames([])
    await advance()

    expect(h.watcher.isPaused()).toBe(false)
    expect(h.watcher.getSnapshot()).toEqual({
      pausedByGame: false,
      consecutiveNotRunning: 0,
      monitoredGameIds: []
    })
    const last = h.changes.at(-1)!
    expect(last.paused).toBe(false)
    expect(last.snapshot).toEqual(h.watcher.getSnapshot())
  })

  it('新游戏加入时快照更新，初始未暂停', async () => {
    const h = createHarness({}, [makeGame('zzz')])
    h.watcher.start()
    await advance()
    expect(h.watcher.getSnapshot().monitoredGameIds).toEqual(['zzz'])

    h.setGames([makeGame('zzz'), makeGame('wuwa')])
    await advance()
    expect(h.watcher.getSnapshot()).toEqual({
      pausedByGame: false,
      consecutiveNotRunning: 2,
      monitoredGameIds: ['zzz', 'wuwa']
    })
  })
})

describe('CloudGameWatcher 暂停态订阅', () => {
  it('subscribe 收到变化；取消订阅后不再收到', async () => {
    const h = createHarness()
    const events: boolean[] = []
    const unsubscribe = h.watcher.subscribe((change) => events.push(change.paused))
    h.setRunning(true)
    h.watcher.start()
    await advance()
    expect(events).toEqual([true])

    unsubscribe()
    h.setRunning(false)
    await advance()
    await advance()
    expect(h.watcher.isPaused()).toBe(false)
    expect(events).toEqual([true])
  })
})

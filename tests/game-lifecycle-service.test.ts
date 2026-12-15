import { describe, it, expect, afterEach } from 'vitest'
import {
  GameLifecycleService,
  PERMISSION_DENIED_MESSAGE,
  STOP_TIMEOUT_MESSAGE,
  shouldCleanupGameExitUi
} from '../src/main/game-lifecycle-service'
import type {
  GameLifecycleTimings,
  RequestCloseResult,
  TerminateProcessResult
} from '../src/main/game-lifecycle-service'
import type {
  GameConfig,
  GameProcessFingerprint,
  GameProcessInfo,
  GameRuntimeState
} from '../src/core/types'

const GAME: GameConfig = {
  id: 'zzz',
  name: '绝区零',
  shortName: 'ZZZ',
  gamePath: 'C:\\Games\\ZZZ\\ZenlessZoneZero.exe',
  modFolderPath: '',
  modLoaderPath: ''
}

const FAST_TIMINGS: Partial<GameLifecycleTimings> = {
  ownershipPollMs: 5,
  runningPollMs: 10,
  closePollMs: 5,
  noWindowRetryMs: 5,
  terminateConfirmPollMs: 5,
  closeTimeoutMs: 80,
  terminateConfirmTimeoutMs: 60
}

function makeGameProc(pid: number, creationTimeMs: number): GameProcessInfo {
  return {
    pid,
    name: 'ZenlessZoneZero.exe',
    exePath: 'C:\\Games\\ZZZ\\ZenlessZoneZero.exe',
    creationTimeMs,
    accessible: true
  }
}

async function waitFor(cond: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now()
  while (!cond()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('waitFor timeout')
    }
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

interface Harness {
  service: GameLifecycleService
  env: {
    processes: GameProcessInfo[]
    now: () => number
    jump: (ms: number) => void
    listCalls: number
    closeCalls: GameProcessFingerprint[]
    terminateCalls: GameProcessFingerprint[]
    cleanupCalls: string[]
    stateEvents: Array<{ gameId: string; state: GameRuntimeState }>
    order: string[]
    listImpl: (() => Promise<GameProcessInfo[]>) | null
    closeImpl: ((fp: GameProcessFingerprint) => Promise<RequestCloseResult>) | null
    terminateImpl: ((fp: GameProcessFingerprint) => Promise<TerminateProcessResult>) | null
  }
}

let harness: Harness | null = null

afterEach(() => {
  harness?.service.dispose()
  harness = null
})

function createHarness(
  initialProcesses: GameProcessInfo[] = [],
  timingOverrides: Partial<GameLifecycleTimings> = {}
): Harness {
  let clockOffset = 0
  const env: Harness['env'] = {
    processes: initialProcesses,
    now: () => Date.now() + clockOffset,
    jump: (ms: number) => {
      clockOffset += ms
    },
    listCalls: 0,
    closeCalls: [],
    terminateCalls: [],
    cleanupCalls: [],
    stateEvents: [],
    order: [],
    listImpl: null,
    closeImpl: null,
    terminateImpl: null
  }

  const service = new GameLifecycleService(
    {
      now: env.now,
      listProcesses: async () => {
        env.listCalls++
        env.order.push('list')
        if (env.listImpl) return env.listImpl()
        return env.processes.map((p) => ({ ...p }))
      },
      requestClose: async (fp) => {
        env.closeCalls.push(fp)
        env.order.push('close')
        if (env.closeImpl) return env.closeImpl(fp)
        return { outcome: 'wm_close_sent' }
      },
      terminate: async (fp) => {
        env.terminateCalls.push(fp)
        env.order.push('terminate')
        if (env.terminateImpl) return env.terminateImpl(fp)
        return { outcome: 'terminated' }
      },
      onStateChanged: (gameId, state) => {
        env.stateEvents.push({ gameId, state: { ...state } })
      },
      onExitedCleanup: (gameId) => {
        env.cleanupCalls.push(gameId)
      }
    },
    { ...FAST_TIMINGS, ...timingOverrides }
  )

  harness = { service, env }
  return harness
}

async function launchToRunning(h: Harness): Promise<GameProcessInfo> {
  let candidate: GameProcessInfo | null = null
  const result = await h.service.launchTracked(
    GAME,
    async () => {
      h.env.order.push('launch')
      const created = h.env.now()
      candidate = makeGameProc(200, created)
      h.env.processes = [...h.env.processes, candidate]
      return { success: true }
    },
    false
  )
  expect(result.success).toBe(true)
  await waitFor(() => h.service.getState('zzz').status === 'running_owned')
  return candidate!
}

async function launchToAwaiting(h: Harness): Promise<GameProcessInfo> {
  h.env.closeImpl = async () => ({ outcome: 'wm_close_sent' })
  const candidate = await launchToRunning(h)
  const res = await h.service.stopOwned('zzz')
  expect(res).toMatchObject({
    ok: false,
    code: 'timeout_awaiting_confirm',
    message: STOP_TIMEOUT_MESSAGE
  })
  expect(h.service.getState('zzz').status).toBe('awaiting_force_confirm')
  return candidate
}

describe('GameLifecycleService 启动归属', () => {
  it('启动前拍基线，唯一新增候选确认 running_owned 并只在状态变化时广播', async () => {
    const baseline = makeGameProc(100, Date.now() - 10_000)
    const h = createHarness([baseline])

    const candidate = await launchToRunning(h)
    expect(candidate.pid).toBe(200)

    const state = h.service.getState('zzz')
    expect(state.status).toBe('running_owned')
    expect(state.canStop).toBe(true)
    expect(state.canForceStop).toBe(false)
    expect(state.ownedProcess?.pid).toBe(200)
    expect(state.ownedProcess?.processName).toBe('zenlesszonezero.exe')

    // 基线 list 必须在 launchFn 之前调用
    expect(h.env.order.indexOf('list')).toBeGreaterThanOrEqual(0)
    expect(h.env.order.indexOf('list')).toBeLessThan(h.env.order.indexOf('launch'))

    // 保持运行一段时间，keepalive 轮询不应重复推送相同状态
    await new Promise((resolve) => setTimeout(resolve, 40))
    const statuses = h.env.stateEvents.map((e) => e.state.status)
    expect(statuses).toEqual(['launching', 'running_owned'])
    expect(h.env.cleanupCalls).toEqual([])
  })

  it('多个候选触发 ambiguous abort，清会话回 idle 且不清理不杀进程', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    const result = await h.service.launchTracked(GAME, async () => {
      const created = h.env.now()
      h.env.processes = [
        ...h.env.processes,
        makeGameProc(201, created),
        makeGameProc(202, created + 1)
      ]
      return { success: true }
    })
    expect(result.success).toBe(true)
    await waitFor(() => h.service.getState('zzz').status === 'idle')

    expect(h.env.stateEvents.map((e) => e.state.status)).toEqual(['launching', 'idle'])
    expect(h.env.cleanupCalls).toEqual([])
    expect(h.env.closeCalls).toEqual([])
    expect(h.env.terminateCalls).toEqual([])
  })

  it('归属确认超时后清会话回 idle 且不调用清理', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    const result = await h.service.launchTracked(GAME, async () => ({ success: true }))
    expect(result.success).toBe(true)
    expect(h.service.getState('zzz').status).toBe('launching')

    h.env.jump(200_000)
    await waitFor(() => h.service.getState('zzz').status === 'idle')
    expect(h.env.stateEvents.map((e) => e.state.status)).toEqual(['launching', 'idle'])
    expect(h.env.cleanupCalls).toEqual([])
  })

  it('基线 list 失败仍调用 launchFn 但不追踪', async () => {
    const h = createHarness()
    h.env.listImpl = async () => {
      throw new Error('helper missing')
    }
    let launchCalled = 0
    const result = await h.service.launchTracked(GAME, async () => {
      launchCalled++
      return { success: true }
    })
    expect(result.success).toBe(true)
    expect(launchCalled).toBe(1)
    expect(h.env.listCalls).toBe(1)
    expect(h.service.getState('zzz').status).toBe('idle')
    expect(h.env.stateEvents).toEqual([])
    expect(h.env.cleanupCalls).toEqual([])
  })

  it('scope 无效仍调用 launchFn 但不追踪、不查进程', async () => {
    const h = createHarness()
    let launchCalled = 0
    const invalidGame: GameConfig = { ...GAME, gamePath: '' }
    const result = await h.service.launchTracked(invalidGame, async () => {
      launchCalled++
      return { success: true }
    })
    expect(result.success).toBe(true)
    expect(launchCalled).toBe(1)
    expect(h.env.listCalls).toBe(0)
    expect(h.service.getState('zzz').status).toBe('idle')
    expect(h.env.stateEvents).toEqual([])
  })

  it('launchFn 失败时返回错误且不建立会话', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    const result = await h.service.launchTracked(GAME, async () => ({
      success: false,
      error: 'boom'
    }))
    expect(result).toEqual({ success: false, error: 'boom' })
    expect(h.service.getState('zzz').status).toBe('idle')
    expect(h.env.stateEvents).toEqual([])
  })

  it('重复 launch 被拒绝且不重复调用 launchFn', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    let launchCalls = 0
    let candidate: GameProcessInfo | null = null
    const first = await h.service.launchTracked(GAME, async () => {
      launchCalls++
      return { success: true }
    })
    expect(first.success).toBe(true)
    expect(h.service.getState('zzz').status).toBe('launching')

    // launching 阶段重复启动
    const dupLaunching = await h.service.launchTracked(GAME, async () => {
      launchCalls++
      return { success: true }
    })
    expect(dupLaunching).toEqual({
      success: false,
      error: '该游戏已由 LZ Manager 启动并正在运行'
    })

    // 确认 running 后再次重复启动
    candidate = makeGameProc(200, h.env.now())
    h.env.processes = [...h.env.processes, candidate]
    await waitFor(() => h.service.getState('zzz').status === 'running_owned')

    const dupRunning = await h.service.launchTracked(GAME, async () => {
      launchCalls++
      return { success: true }
    })
    expect(dupRunning).toEqual({
      success: false,
      error: '该游戏已由 LZ Manager 启动并正在运行'
    })
    expect(launchCalls).toBe(1)
  })
})

describe('GameLifecycleService running_owned 保活', () => {
  it('原进程消失后回 idle 并调用一次 cleanup', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    await launchToRunning(h)

    h.env.processes = []
    await waitFor(() => h.service.getState('zzz').status === 'idle')
    expect(h.env.cleanupCalls).toEqual(['zzz'])
    expect(h.env.terminateCalls).toEqual([])
    expect(h.env.closeCalls).toEqual([])
  })

  it('PID 被复用（创建时间不同）视为原进程已退出，不触碰新进程', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    const candidate = await launchToRunning(h)

    h.env.processes = [makeGameProc(candidate.pid, candidate.creationTimeMs + 5000)]
    await waitFor(() => h.service.getState('zzz').status === 'idle')
    expect(h.env.cleanupCalls).toEqual(['zzz'])
    expect(h.env.terminateCalls).toEqual([])
  })
})

describe('GameLifecycleService stopOwned', () => {
  it('WM_CLOSE 成功且进程退出 → closed_gracefully + idle + cleanup', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    const candidate = await launchToRunning(h)

    h.env.closeImpl = async () => {
      h.env.processes = h.env.processes.filter((p) => p.pid !== candidate.pid)
      return { outcome: 'wm_close_sent' }
    }
    const res = await h.service.stopOwned('zzz')
    expect(res).toEqual({ ok: true, code: 'closed_gracefully' })
    expect(h.service.getState('zzz').status).toBe('idle')
    expect(h.env.cleanupCalls).toEqual(['zzz'])
    expect(h.env.closeCalls.length).toBe(1)
    expect(h.env.closeCalls[0].pid).toBe(candidate.pid)
    expect(h.env.terminateCalls).toEqual([])
  })

  it('WM_CLOSE 后进程不退出 → 8s 超时 awaiting_force_confirm，且不重复发送 WM_CLOSE；cancel 回到 running_owned', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    await launchToAwaiting(h)

    expect(h.env.closeCalls.length).toBe(1)
    const awaitingState = h.service.getState('zzz')
    expect(awaitingState.canStop).toBe(false)
    expect(awaitingState.canForceStop).toBe(true)
    expect(awaitingState.message).toBe(STOP_TIMEOUT_MESSAGE)
    expect(h.env.cleanupCalls).toEqual([])

    const afterCancel = await h.service.cancelStop('zzz')
    expect(afterCancel.status).toBe('running_owned')
    expect(afterCancel.canStop).toBe(true)
    expect(afterCancel.canForceStop).toBe(false)
    expect(afterCancel.message).toBe('')
    expect(h.env.cleanupCalls).toEqual([])
    expect(h.env.closeCalls.length).toBe(1)

    // 取消后恢复保活：进程自行退出会被发现并清理
    h.env.processes = []
    await waitFor(() => h.service.getState('zzz').status === 'idle')
    expect(h.env.cleanupCalls).toEqual(['zzz'])
  })

  it('close 返回 ACCESS_DENIED → 恢复 running_owned 并返回 permission_denied 提示', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    await launchToRunning(h)

    h.env.closeImpl = async () => ({ outcome: 'ACCESS_DENIED' })
    const res = await h.service.stopOwned('zzz')
    expect(res).toEqual({
      ok: false,
      code: 'permission_denied',
      message: PERMISSION_DENIED_MESSAGE
    })
    const state = h.service.getState('zzz')
    expect(state.status).toBe('running_owned')
    expect(state.canStop).toBe(true)
    expect(h.env.cleanupCalls).toEqual([])
    expect(h.env.terminateCalls).toEqual([])

    // 恢复保活后进程消失仍能清理
    h.env.processes = []
    await waitFor(() => h.service.getState('zzz').status === 'idle')
    expect(h.env.cleanupCalls).toEqual(['zzz'])
  })

  it('NO_WINDOW 后窗口出现并重试成功 → closed_gracefully', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    const candidate = await launchToRunning(h)

    let attempt = 0
    h.env.closeImpl = async (fp) => {
      attempt++
      if (attempt === 1) return { outcome: 'NO_WINDOW' }
      h.env.processes = h.env.processes.filter((p) => p.pid !== fp.pid)
      return { outcome: 'wm_close_sent' }
    }
    const res = await h.service.stopOwned('zzz')
    expect(res).toEqual({ ok: true, code: 'closed_gracefully' })
    expect(attempt).toBe(2)
    expect(h.service.getState('zzz').status).toBe('idle')
    expect(h.env.cleanupCalls).toEqual(['zzz'])
    expect(h.env.closeCalls.length).toBe(2)
    expect(h.env.closeCalls[0].pid).toBe(candidate.pid)
  })

  it('NO_WINDOW 持续重试直到超时 → awaiting_force_confirm', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    await launchToRunning(h)

    h.env.closeImpl = async () => ({ outcome: 'NO_WINDOW' })
    const res = await h.service.stopOwned('zzz')
    expect(res).toMatchObject({
      ok: false,
      code: 'timeout_awaiting_confirm',
      message: STOP_TIMEOUT_MESSAGE
    })
    expect(h.service.getState('zzz').status).toBe('awaiting_force_confirm')
    expect(h.env.closeCalls.length).toBeGreaterThan(1)
    expect(h.env.cleanupCalls).toEqual([])
  })

  it('停止前复核发现原进程已消失 → already_exited 且不调用 close', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    const candidate = await launchToRunning(h)

    // 直接替换快照模拟恰好退出（keepalive 尚未触发前进入 stop）
    h.env.processes = h.env.processes.filter((p) => p.pid !== candidate.pid)
    const res = await h.service.stopOwned('zzz')
    expect(res).toEqual({ ok: true, code: 'already_exited' })
    expect(h.env.closeCalls).toEqual([])
    expect(h.env.cleanupCalls).toEqual(['zzz'])
    expect(h.service.getState('zzz').status).toBe('idle')
  })

  it('close 返回 IDENTITY_MISMATCH → 视为原进程已退出，不碰新进程', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    await launchToRunning(h)

    h.env.closeImpl = async () => ({ outcome: 'IDENTITY_MISMATCH' })
    const res = await h.service.stopOwned('zzz')
    expect(res).toEqual({ ok: true, code: 'already_exited' })
    expect(h.env.cleanupCalls).toEqual(['zzz'])
    expect(h.service.getState('zzz').status).toBe('idle')
    expect(h.env.terminateCalls).toEqual([])
  })

  it('close 返回 FAILED → 恢复 running_owned 并返回 failed+message', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    await launchToRunning(h)

    h.env.closeImpl = async () => ({ outcome: 'FAILED', message: 'PostMessage failed: 5' })
    const res = await h.service.stopOwned('zzz')
    expect(res).toEqual({ ok: false, code: 'failed', message: 'PostMessage failed: 5' })
    expect(h.service.getState('zzz').status).toBe('running_owned')
    expect(h.env.cleanupCalls).toEqual([])
  })
})

describe('GameLifecycleService confirmForceStop / cancelStop', () => {
  it('确认强杀成功 → forced_terminated + idle + cleanup 一次', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    const candidate = await launchToAwaiting(h)

    h.env.terminateImpl = async (fp) => {
      h.env.processes = h.env.processes.filter((p) => p.pid !== fp.pid)
      return { outcome: 'terminated' }
    }
    const res = await h.service.confirmForceStop('zzz')
    expect(res).toEqual({ ok: true, code: 'forced_terminated' })
    expect(h.service.getState('zzz').status).toBe('idle')
    expect(h.env.cleanupCalls).toEqual(['zzz'])
    expect(h.env.terminateCalls.length).toBe(1)
    expect(h.env.terminateCalls[0].pid).toBe(candidate.pid)
    expect(h.env.terminateCalls[0].creationTimeMs).toBe(candidate.creationTimeMs)
  })

  it('强杀前 PID 被复用（指纹不匹配）→ 不调用 terminate，返回 already_exited', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    const candidate = await launchToAwaiting(h)

    h.env.processes = [makeGameProc(candidate.pid, candidate.creationTimeMs + 5000)]
    const res = await h.service.confirmForceStop('zzz')
    expect(res).toEqual({ ok: true, code: 'already_exited' })
    expect(h.env.terminateCalls).toEqual([])
    expect(h.env.cleanupCalls).toEqual(['zzz'])
    expect(h.service.getState('zzz').status).toBe('idle')
  })

  it('强杀前原进程已消失 → 不调用 terminate，返回 already_exited', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    await launchToAwaiting(h)

    h.env.processes = []
    const res = await h.service.confirmForceStop('zzz')
    expect(res).toEqual({ ok: true, code: 'already_exited' })
    expect(h.env.terminateCalls).toEqual([])
    expect(h.env.cleanupCalls).toEqual(['zzz'])
  })

  it('confirm 在非 awaiting 状态返回 not_owned 且不调用 terminate', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])

    // 无会话
    const idleRes = await h.service.confirmForceStop('zzz')
    expect(idleRes).toMatchObject({ ok: false, code: 'not_owned' })

    // running_owned
    await launchToRunning(h)
    const runningRes = await h.service.confirmForceStop('zzz')
    expect(runningRes).toMatchObject({ ok: false, code: 'not_owned' })
    expect(h.service.getState('zzz').status).toBe('running_owned')
    expect(h.env.terminateCalls).toEqual([])
    expect(h.env.cleanupCalls).toEqual([])
  })

  it('confirm 强杀返回 ACCESS_DENIED → 恢复 running_owned 并返回 permission_denied', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    await launchToAwaiting(h)

    h.env.terminateImpl = async () => ({ outcome: 'ACCESS_DENIED' })
    const res = await h.service.confirmForceStop('zzz')
    expect(res).toEqual({
      ok: false,
      code: 'permission_denied',
      message: PERMISSION_DENIED_MESSAGE
    })
    expect(h.service.getState('zzz').status).toBe('running_owned')
    expect(h.env.cleanupCalls).toEqual([])
  })

  it('confirm 强杀返回 IDENTITY_MISMATCH / already_exited → already_exited + cleanup', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    await launchToAwaiting(h)

    h.env.terminateImpl = async () => ({ outcome: 'IDENTITY_MISMATCH' })
    const res = await h.service.confirmForceStop('zzz')
    expect(res).toEqual({ ok: true, code: 'already_exited' })
    expect(h.service.getState('zzz').status).toBe('idle')
    expect(h.env.cleanupCalls).toEqual(['zzz'])
  })

  it('confirm 强杀后进程仍在 → 超时恢复 running_owned 并返回 failed', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    await launchToAwaiting(h)

    h.env.terminateImpl = async () => ({ outcome: 'terminated' })
    const res = await h.service.confirmForceStop('zzz')
    expect(res).toMatchObject({ ok: false, code: 'failed' })
    expect(h.service.getState('zzz').status).toBe('running_owned')
    expect(h.env.cleanupCalls).toEqual([])
  })

  it('cancelStop 在 awaiting 时发现进程已消失 → idle + cleanup', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    await launchToAwaiting(h)

    h.env.processes = []
    const state = await h.service.cancelStop('zzz')
    expect(state.status).toBe('idle')
    expect(h.env.cleanupCalls).toEqual(['zzz'])
    expect(h.service.getState('zzz').status).toBe('idle')
  })
})

describe('GameLifecycleService 无会话与幂等', () => {
  it('无会话时 stop/confirm/cancel 不报错且不产生任何进程操作', async () => {
    const h = createHarness()

    const stopRes = await h.service.stopOwned('zzz')
    expect(stopRes).toMatchObject({ ok: false, code: 'not_owned' })

    const confirmRes = await h.service.confirmForceStop('zzz')
    expect(confirmRes).toMatchObject({ ok: false, code: 'not_owned' })

    const cancelRes = await h.service.cancelStop('zzz')
    expect(cancelRes).toEqual({
      gameId: 'zzz',
      status: 'idle',
      canStop: false,
      canForceStop: false,
      ownedProcess: null,
      message: ''
    })

    expect(h.env.listCalls).toBe(0)
    expect(h.env.closeCalls).toEqual([])
    expect(h.env.terminateCalls).toEqual([])
    expect(h.env.cleanupCalls).toEqual([])
    expect(h.env.stateEvents).toEqual([])
  })

  it('getState 对未知/空 gameId 返回 idle 契约', () => {
    const h = createHarness()
    expect(h.service.getState('unknown')).toEqual({
      gameId: 'unknown',
      status: 'idle',
      canStop: false,
      canForceStop: false,
      ownedProcess: null,
      message: ''
    })
    expect(h.service.getState(null)).toEqual({
      gameId: null,
      status: 'idle',
      canStop: false,
      canForceStop: false,
      ownedProcess: null,
      message: ''
    })
  })

  it('dispose 清理定时器后可安全重复调用且不再广播', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    await launchToRunning(h)
    const eventsBefore = h.env.stateEvents.length

    h.service.dispose()
    h.service.dispose()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(h.env.stateEvents.length).toBe(eventsBefore)
  })
})

describe('GameLifecycleService 不可读进程 fail-closed', () => {
  it('keepalive 遇到 inaccessible 进程保留 running_owned，不清理也不杀进程', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    const candidate = await launchToRunning(h)
    const listCallsBefore = h.env.listCalls

    h.env.processes = [{ ...candidate, accessible: false }]
    await new Promise((resolve) => setTimeout(resolve, 45))
    expect(h.env.listCalls).toBeGreaterThan(listCallsBefore)
    expect(h.service.getState('zzz').status).toBe('running_owned')
    expect(h.env.cleanupCalls).toEqual([])
    expect(h.env.closeCalls).toEqual([])
    expect(h.env.terminateCalls).toEqual([])

    // 之后可访问且进程确实消失，才清理
    h.env.processes = []
    await waitFor(() => h.service.getState('zzz').status === 'idle')
    expect(h.env.cleanupCalls).toEqual(['zzz'])
  })

  it('stop 复核发现进程不可访问 → 不调用 requestClose，恢复 running_owned 并返回 permission_denied', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    const candidate = await launchToRunning(h)
    h.env.processes = [{ ...candidate, accessible: false }]

    const res = await h.service.stopOwned('zzz')
    expect(res).toEqual({
      ok: false,
      code: 'permission_denied',
      message: PERMISSION_DENIED_MESSAGE
    })
    expect(h.env.closeCalls).toEqual([])
    expect(h.service.getState('zzz').status).toBe('running_owned')
    expect(h.env.cleanupCalls).toEqual([])
  })

  it('stop 初次列表失败 fail-closed：不调用 requestClose，恢复 running_owned', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    await launchToRunning(h)
    h.env.listImpl = async () => {
      throw new Error('helper list failed')
    }

    const res = await h.service.stopOwned('zzz')
    expect(res).toMatchObject({ ok: false, code: 'failed' })
    expect(res.message).toContain('无法确认游戏进程状态')
    expect(h.env.closeCalls).toEqual([])
    expect(h.service.getState('zzz').status).toBe('running_owned')
    expect(h.env.cleanupCalls).toEqual([])
  })

  it('优雅关闭监控期间进程不可访问不判成功，直到超时进入 awaiting_force_confirm', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    const candidate = await launchToRunning(h)
    h.env.closeImpl = async () => {
      // WM_CLOSE 发出后进程变为不可读：验证监控阶段不会误判已退出
      h.env.processes = [{ ...candidate, accessible: false }]
      return { outcome: 'wm_close_sent' }
    }

    const res = await h.service.stopOwned('zzz')
    expect(res).toMatchObject({
      ok: false,
      code: 'timeout_awaiting_confirm',
      message: STOP_TIMEOUT_MESSAGE
    })
    expect(h.service.getState('zzz').status).toBe('awaiting_force_confirm')
    expect(h.env.cleanupCalls).toEqual([])
  })

  it('强杀前复核进程不可访问 → fail-closed 不调用 terminate，恢复 awaiting 并返回 failed', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    const candidate = await launchToAwaiting(h)
    h.env.processes = [{ ...candidate, accessible: false }]

    const res = await h.service.confirmForceStop('zzz')
    expect(res).toMatchObject({
      ok: false,
      code: 'failed',
      message: '无法确认游戏进程状态，未执行强制结束'
    })
    expect(h.env.terminateCalls).toEqual([])
    const state = h.service.getState('zzz')
    expect(state.status).toBe('awaiting_force_confirm')
    expect(state.canForceStop).toBe(true)
    expect(h.env.cleanupCalls).toEqual([])
  })

  it('强杀后确认阶段进程不可访问不算成功，超时恢复 running_owned failed', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    const candidate = await launchToAwaiting(h)
    h.env.terminateImpl = async () => {
      h.env.processes = [{ ...candidate, accessible: false }]
      return { outcome: 'terminated' }
    }

    const res = await h.service.confirmForceStop('zzz')
    expect(res).toMatchObject({ ok: false, code: 'failed' })
    expect(h.service.getState('zzz').status).toBe('running_owned')
    expect(h.env.cleanupCalls).toEqual([])
  })

  it('cancelStop 复核进程不可访问时保守恢复 running_owned，不清理', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)])
    const candidate = await launchToAwaiting(h)
    h.env.processes = [{ ...candidate, accessible: false }]

    const state = await h.service.cancelStop('zzz')
    expect(state.status).toBe('running_owned')
    expect(h.env.cleanupCalls).toEqual([])
  })
})

describe('GameLifecycleService 超时预算与退出清理作用域', () => {
  it('NO_WINDOW 重试约 7.2s 后才 wm_close_sent，只沿用剩余约 0.8s 预算进入 awaiting，不重置 8 秒超时', async () => {
    const h = createHarness([makeGameProc(100, Date.now() - 10_000)], { closeTimeoutMs: 8000 })
    await launchToRunning(h)
    const stopStart = h.env.now()
    let closeAttempts = 0
    let closeSent = false

    h.env.closeImpl = async () => {
      closeAttempts++
      if (closeAttempts <= 3) {
        h.env.jump(2400)
        return { outcome: 'NO_WINDOW' }
      }
      closeSent = true
      return { outcome: 'wm_close_sent' }
    }
    h.env.listImpl = async () => {
      if (closeSent) {
        const deadline = stopStart + 8000
        if (h.env.now() < deadline) h.env.jump(deadline - h.env.now())
      }
      return h.env.processes.map((p) => ({ ...p }))
    }

    const res = await h.service.stopOwned('zzz')
    expect(res).toMatchObject({
      ok: false,
      code: 'timeout_awaiting_confirm',
      message: STOP_TIMEOUT_MESSAGE
    })
    expect(closeAttempts).toBe(4)
    expect(h.service.getState('zzz').status).toBe('awaiting_force_confirm')
    expect(h.env.cleanupCalls).toEqual([])
    const elapsed = h.env.now() - stopStart
    expect(elapsed).toBeGreaterThanOrEqual(8000)
    expect(elapsed).toBeLessThan(8200)
  })

  it('shouldCleanupGameExitUi 只在未选择游戏或退出者就是当前激活游戏时为 true', () => {
    expect(shouldCleanupGameExitUi(null, 'zzz')).toBe(true)
    expect(shouldCleanupGameExitUi(undefined, 'zzz')).toBe(true)
    expect(shouldCleanupGameExitUi('', 'zzz')).toBe(true)
    expect(shouldCleanupGameExitUi('zzz', 'zzz')).toBe(true)
    expect(shouldCleanupGameExitUi('wuwa', 'zzz')).toBe(false)
  })
})

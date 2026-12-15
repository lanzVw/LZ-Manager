import {
  classifyProcessFingerprint,
  deriveGameOwnershipScope,
  resolveGameOwnership,
  resolveOwnershipTimeoutMs
} from '../core/game-ownership'
import type { GameOwnershipScope, ProcessFingerprintStatus } from '../core/game-ownership'
import type {
  GameConfig,
  GameProcessFingerprint,
  GameProcessInfo,
  GameRuntimeState,
  GameRuntimeStatus,
  StopGameResult
} from '../core/types'

/**
 * 游戏生命周期服务：只依赖注入的进程查询/关闭/强杀能力与时钟，不直接触碰 Electron，
 * 便于单测。所有身份校验都以 GameProcessFingerprint 为准，防止 PID 复用与 TOCTOU。
 */

export const PERMISSION_DENIED_MESSAGE =
  '游戏可能以管理员权限运行或受保护，无法由 LZ Manager 结束，请在游戏内退出，或以管理员身份重启 LZ Manager'

export const STOP_TIMEOUT_MESSAGE = '游戏未响应关闭请求，可能正在保存或等待确认'

export const UNVERIFIABLE_STATE_MESSAGE = '无法确认游戏进程状态，未执行操作'

/**
 * 非当前激活游戏的旧游戏退出时，不能清掉当前游戏的前台记录或收起悬浮窗；
 * 仅未选择游戏或退出者就是当前激活游戏时才执行 UI 清理。
 */
export function shouldCleanupGameExitUi(
  activeGameId: string | null | undefined,
  exitedGameId: string | null | undefined
): boolean {
  if (!activeGameId) return true
  return activeGameId === exitedGameId
}

export type RequestCloseResult =
  | { outcome: 'wm_close_sent'; message?: string }
  | { outcome: 'already_exited'; message?: string }
  | { outcome: 'ACCESS_DENIED'; message?: string }
  | { outcome: 'IDENTITY_MISMATCH'; message?: string }
  | { outcome: 'NO_WINDOW'; message?: string }
  | { outcome: 'FAILED'; message?: string }

export type TerminateProcessResult =
  | { outcome: 'terminated'; message?: string }
  | { outcome: 'already_exited'; message?: string }
  | { outcome: 'ACCESS_DENIED'; message?: string }
  | { outcome: 'IDENTITY_MISMATCH'; message?: string }
  | { outcome: 'FAILED'; message?: string }

export interface GameLifecycleDeps {
  now?: () => number
  listProcesses: () => Promise<GameProcessInfo[]>
  requestClose: (fingerprint: GameProcessFingerprint) => Promise<RequestCloseResult>
  terminate: (fingerprint: GameProcessFingerprint) => Promise<TerminateProcessResult>
  onStateChanged?: (gameId: string, state: GameRuntimeState) => void
  onExitedCleanup?: (gameId: string) => void
}

export interface GameLifecycleTimings {
  ownershipPollMs: number
  runningPollMs: number
  closePollMs: number
  noWindowRetryMs: number
  terminateConfirmPollMs: number
  closeTimeoutMs: number
  terminateConfirmTimeoutMs: number
}

export const DEFAULT_GAME_LIFECYCLE_TIMINGS: GameLifecycleTimings = {
  ownershipPollMs: 900,
  runningPollMs: 2000,
  closePollMs: 250,
  noWindowRetryMs: 500,
  terminateConfirmPollMs: 250,
  closeTimeoutMs: 8000,
  terminateConfirmTimeoutMs: 3000
}

export interface LaunchGameResultLike {
  success: boolean
  error?: string
  message?: string
}

type ActiveStatus = Exclude<GameRuntimeStatus, 'idle'>

interface GameSession {
  gameId: string
  status: ActiveStatus
  scope: GameOwnershipScope
  baselinePids: Set<number>
  startedAtMs: number
  expiresAt: number
  fingerprint: GameProcessFingerprint | null
  message: string
  busy: boolean
  finalized: boolean
  timer: ReturnType<typeof setTimeout> | null
  waitResolve: (() => void) | null
}

export class GameLifecycleService {
  private readonly deps: GameLifecycleDeps
  private readonly timings: GameLifecycleTimings
  private readonly now: () => number
  private readonly sessions = new Map<string, GameSession>()
  private readonly launchInFlight = new Set<string>()
  private readonly lastEmittedState = new Map<string, string>()
  private disposed = false

  constructor(deps: GameLifecycleDeps, timings?: Partial<GameLifecycleTimings>) {
    this.deps = deps
    this.now = deps.now || (() => Date.now())
    this.timings = { ...DEFAULT_GAME_LIFECYCLE_TIMINGS, ...(timings || {}) }
  }

  public getState(gameId?: string | null): GameRuntimeState {
    const gid = typeof gameId === 'string' && gameId ? gameId : null
    const session = gid ? this.sessions.get(gid) : undefined
    if (!gid || !session) {
      return {
        gameId: gid,
        status: 'idle',
        canStop: false,
        canForceStop: false,
        ownedProcess: null,
        message: ''
      }
    }
    const status = session.status
    return {
      gameId: gid,
      status,
      canStop: status === 'running_owned',
      canForceStop: status === 'awaiting_force_confirm',
      ownedProcess: session.fingerprint ? { ...session.fingerprint } : null,
      message: session.message
    }
  }

  public async launchTracked(
    game: GameConfig,
    launchFn: () => Promise<LaunchGameResultLike>,
    _asAdmin: boolean = false
  ): Promise<LaunchGameResultLike> {
    if (!game || !game.id) {
      return launchFn()
    }
    const gameId = game.id
    if (this.sessions.has(gameId) || this.launchInFlight.has(gameId)) {
      return { success: false, error: '该游戏已由 LZ Manager 启动并正在运行' }
    }

    this.launchInFlight.add(gameId)
    try {
      const scope = deriveGameOwnershipScope(game)
      let baselinePids: Set<number> | null = null
      let startedAtMs = 0

      if (scope.valid) {
        startedAtMs = this.now()
        const processes = await this.listProcessesSafely('launch-baseline')
        if (processes) {
          baselinePids = new Set<number>()
          for (const proc of processes) {
            if (proc && Number.isInteger(proc.pid) && proc.pid > 0) {
              baselinePids.add(proc.pid)
            }
          }
        }
      } else {
        console.warn(`[GameLifecycle] ownership scope invalid for ${gameId}: ${scope.reason || 'unknown'}`)
      }

      const result = await launchFn()
      if (!result || result.success !== true) {
        return result || { success: false, error: '启动失败' }
      }
      if (!scope.valid || !baselinePids) {
        return result
      }

      const expiresAt = startedAtMs + resolveOwnershipTimeoutMs(game.launchMode)
      const session: GameSession = {
        gameId,
        status: 'launching',
        scope,
        baselinePids,
        startedAtMs,
        expiresAt,
        fingerprint: null,
        message: '',
        busy: false,
        finalized: false,
        timer: null,
        waitResolve: null
      }
      this.sessions.set(gameId, session)
      this.emitStateIfChanged(gameId)
      this.scheduleLaunchPoll(session)
      return result
    } finally {
      this.launchInFlight.delete(gameId)
    }
  }

  public async stopOwned(gameId: string): Promise<StopGameResult> {
    const session = this.sessions.get(gameId)
    if (!session || session.status !== 'running_owned') {
      return { ok: false, code: 'not_owned', message: '当前游戏未由 LZ Manager 启动或不在可停止状态' }
    }
    if (session.busy) {
      return { ok: false, code: 'failed', message: '正在处理上一个操作' }
    }
    const fp = session.fingerprint
    if (!fp) {
      this.endSession(session, true)
      return { ok: true, code: 'already_exited' }
    }

    session.busy = true
    this.clearTimer(session)
    // 从发起停止起只计算一次绝对截止时间，NO_WINDOW 重试与转交正常关闭监控都共用它
    const deadline = this.now() + this.timings.closeTimeoutMs
    try {
      session.status = 'closing'
      session.message = '正在退出...'
      this.emitStateIfChanged(gameId)

      // 发送关闭请求前立即复核一次指纹：不可访问/列表失败都 fail-closed，绝不当作已退出
      const processes = await this.listProcessesSafely('stop-verify')
      if (!this.isCurrentSession(session)) {
        return { ok: false, code: 'failed', message: '操作已取消' }
      }
      if (!processes) {
        this.restoreRunning(session)
        return { ok: false, code: 'failed', message: '无法确认游戏进程状态，未发送关闭请求' }
      }
      const verifyStatus = this.classifyFingerprint(processes, fp)
      if (verifyStatus === 'absent' || verifyStatus === 'replaced') {
        this.endSession(session, true)
        return { ok: true, code: 'already_exited' }
      }
      if (verifyStatus === 'unverifiable') {
        this.restoreRunning(session)
        return { ok: false, code: 'permission_denied', message: PERMISSION_DENIED_MESSAGE }
      }

      const closeRes = await this.safeRequestClose(fp)
      if (!this.isCurrentSession(session)) {
        return { ok: false, code: 'failed', message: '操作已取消' }
      }

      switch (closeRes.outcome) {
        case 'ACCESS_DENIED':
          this.restoreRunning(session)
          return { ok: false, code: 'permission_denied', message: PERMISSION_DENIED_MESSAGE }
        case 'IDENTITY_MISMATCH':
        case 'already_exited':
          this.endSession(session, true)
          return { ok: true, code: 'already_exited' }
        case 'FAILED':
          this.restoreRunning(session)
          return { ok: false, code: 'failed', message: closeRes.message || '发送关闭请求失败' }
        case 'NO_WINDOW':
          return await this.handleNoWindow(session, fp, deadline)
        case 'wm_close_sent':
          return await this.monitorGracefulClose(session, fp, deadline)
        default:
          this.restoreRunning(session)
          return { ok: false, code: 'failed', message: '关闭请求返回了未知结果' }
      }
    } catch (err: any) {
      console.error('[GameLifecycle] stopOwned failed:', err)
      if (this.isCurrentSession(session)) {
        this.restoreRunning(session)
      }
      return { ok: false, code: 'failed', message: err?.message || '结束游戏失败' }
    } finally {
      if (!session.finalized) session.busy = false
    }
  }

  public async cancelStop(gameId: string): Promise<GameRuntimeState> {
    const session = this.sessions.get(gameId)
    if (!session || session.status !== 'awaiting_force_confirm' || session.busy) {
      return this.getState(gameId)
    }
    const fp = session.fingerprint
    if (!fp) {
      this.endSession(session, true)
      return this.getState(gameId)
    }

    session.busy = true
    try {
      const processes = await this.listProcessesSafely('cancel-stop')
      if (!this.isCurrentSession(session)) return this.getState(gameId)
      if (processes) {
        const status = this.classifyFingerprint(processes, fp)
        if (status === 'absent' || status === 'replaced') {
          this.endSession(session, true)
          return this.getState(gameId)
        }
      }
      // 仍在运行、不可访问或列表暂时失败无法确认已退出：保守回到可操作的 running_owned
      this.restoreRunning(session)
      return this.getState(gameId)
    } finally {
      if (!session.finalized) session.busy = false
    }
  }

  public async confirmForceStop(gameId: string): Promise<StopGameResult> {
    const session = this.sessions.get(gameId)
    if (!session || session.status !== 'awaiting_force_confirm') {
      return { ok: false, code: 'not_owned', message: '当前没有等待确认的强制结束操作' }
    }
    if (session.busy) {
      return { ok: false, code: 'failed', message: '正在处理上一个操作' }
    }
    const fp = session.fingerprint
    if (!fp) {
      this.endSession(session, true)
      return { ok: true, code: 'already_exited' }
    }

    session.busy = true
    try {
      session.status = 'closing'
      session.message = '正在强制结束游戏...'
      this.emitStateIfChanged(gameId)

      // 强杀前先按完整指纹复核；列表失败或进程不可访问都 fail-closed，绝不调用 terminate
      const processes = await this.listProcessesSafely('force-verify')
      if (!this.isCurrentSession(session)) {
        return { ok: false, code: 'failed', message: '操作已取消' }
      }
      if (!processes) {
        return this.restoreAwaitingForce(session)
      }
      const verifyStatus = this.classifyFingerprint(processes, fp)
      if (verifyStatus === 'absent' || verifyStatus === 'replaced') {
        this.endSession(session, true)
        return { ok: true, code: 'already_exited' }
      }
      if (verifyStatus === 'unverifiable') {
        return this.restoreAwaitingForce(session)
      }

      const termRes = await this.safeTerminate(fp)
      if (!this.isCurrentSession(session)) {
        return { ok: false, code: 'failed', message: '操作已取消' }
      }

      switch (termRes.outcome) {
        case 'ACCESS_DENIED':
          this.restoreRunning(session)
          return { ok: false, code: 'permission_denied', message: PERMISSION_DENIED_MESSAGE }
        case 'IDENTITY_MISMATCH':
        case 'already_exited':
          this.endSession(session, true)
          return { ok: true, code: 'already_exited' }
        case 'FAILED':
          this.restoreRunning(session)
          return { ok: false, code: 'failed', message: termRes.message || '强制结束游戏失败' }
        case 'terminated':
          return await this.waitForTermination(session, fp)
        default:
          this.restoreRunning(session)
          return { ok: false, code: 'failed', message: '强制结束返回了未知结果' }
      }
    } catch (err: any) {
      console.error('[GameLifecycle] confirmForceStop failed:', err)
      if (this.isCurrentSession(session)) {
        this.restoreRunning(session)
      }
      return { ok: false, code: 'failed', message: err?.message || '强制结束游戏失败' }
    } finally {
      if (!session.finalized) session.busy = false
    }
  }

  public dispose(): void {
    this.disposed = true
    for (const session of Array.from(this.sessions.values())) {
      session.finalized = true
      this.clearTimer(session)
    }
    this.sessions.clear()
    this.launchInFlight.clear()
    this.lastEmittedState.clear()
  }

  private async handleNoWindow(
    session: GameSession,
    fp: GameProcessFingerprint,
    deadline: number
  ): Promise<StopGameResult> {
    while (true) {
      if (!this.isCurrentSession(session)) {
        return { ok: false, code: 'failed', message: '操作已取消' }
      }
      if (this.now() >= deadline) {
        return this.markAwaitingForce(session)
      }
      await this.waitFor(session, Math.min(this.timings.noWindowRetryMs, Math.max(1, deadline - this.now())))
      if (!this.isCurrentSession(session)) {
        return { ok: false, code: 'failed', message: '操作已取消' }
      }

      const processes = await this.listProcessesSafely('stop-no-window-check')
      if (!this.isCurrentSession(session)) {
        return { ok: false, code: 'failed', message: '操作已取消' }
      }
      if (processes) {
        const status = this.classifyFingerprint(processes, fp)
        if (status === 'absent' || status === 'replaced') {
          this.endSession(session, true)
          return { ok: true, code: 'already_exited' }
        }
        if (status === 'unverifiable') {
          console.warn(`[GameLifecycle] process unverifiable during NO_WINDOW retry for ${session.gameId}`)
          if (this.now() >= deadline) return this.markAwaitingForce(session)
          continue
        }
      } else {
        // 列表暂不可用时同样只继续等待，不在无法确认身份时重发关闭请求
        if (this.now() >= deadline) return this.markAwaitingForce(session)
        continue
      }
      if (this.now() >= deadline) {
        return this.markAwaitingForce(session)
      }

      const retryRes = await this.safeRequestClose(fp)
      if (!this.isCurrentSession(session)) {
        return { ok: false, code: 'failed', message: '操作已取消' }
      }
      switch (retryRes.outcome) {
        case 'wm_close_sent':
          // 沿用同一个绝对截止时间，绝不在转交时重置 8 秒窗口
          return await this.monitorGracefulClose(session, fp, deadline)
        case 'ACCESS_DENIED':
          this.restoreRunning(session)
          return { ok: false, code: 'permission_denied', message: PERMISSION_DENIED_MESSAGE }
        case 'IDENTITY_MISMATCH':
        case 'already_exited':
          this.endSession(session, true)
          return { ok: true, code: 'already_exited' }
        case 'NO_WINDOW':
          continue
        case 'FAILED':
          this.restoreRunning(session)
          return { ok: false, code: 'failed', message: retryRes.message || '发送关闭请求失败' }
        default:
          this.restoreRunning(session)
          return { ok: false, code: 'failed', message: '关闭请求返回了未知结果' }
      }
    }
  }

  private async monitorGracefulClose(
    session: GameSession,
    fp: GameProcessFingerprint,
    deadline: number
  ): Promise<StopGameResult> {
    while (true) {
      if (!this.isCurrentSession(session)) {
        return { ok: false, code: 'failed', message: '操作已取消' }
      }
      const remaining = deadline - this.now()
      if (remaining <= 0) {
        return this.markAwaitingForce(session)
      }
      await this.waitFor(session, Math.min(this.timings.closePollMs, Math.max(1, remaining)))
      if (!this.isCurrentSession(session)) {
        return { ok: false, code: 'failed', message: '操作已取消' }
      }
      const processes = await this.listProcessesSafely('stop-monitor')
      if (!this.isCurrentSession(session)) {
        return { ok: false, code: 'failed', message: '操作已取消' }
      }
      if (processes) {
        const status = this.classifyFingerprint(processes, fp)
        if (status === 'absent' || status === 'replaced') {
          this.endSession(session, true)
          return { ok: true, code: 'closed_gracefully' }
        }
        if (status === 'unverifiable') {
          console.warn(`[GameLifecycle] process unverifiable while monitoring close for ${session.gameId}`)
        }
      }
      if (this.now() >= deadline) {
        return this.markAwaitingForce(session)
      }
    }
  }

  private async waitForTermination(
    session: GameSession,
    fp: GameProcessFingerprint
  ): Promise<StopGameResult> {
    const deadline = this.now() + this.timings.terminateConfirmTimeoutMs
    while (true) {
      if (!this.isCurrentSession(session)) {
        return { ok: false, code: 'failed', message: '操作已取消' }
      }
      const remaining = deadline - this.now()
      if (remaining <= 0) {
        this.restoreRunning(session)
        return { ok: false, code: 'failed', message: '游戏进程仍在运行，强制结束未生效' }
      }
      await this.waitFor(session, Math.min(this.timings.terminateConfirmPollMs, Math.max(1, remaining)))
      if (!this.isCurrentSession(session)) {
        return { ok: false, code: 'failed', message: '操作已取消' }
      }
      const processes = await this.listProcessesSafely('force-confirm')
      if (!this.isCurrentSession(session)) {
        return { ok: false, code: 'failed', message: '操作已取消' }
      }
      if (processes) {
        const status = this.classifyFingerprint(processes, fp)
        if (status === 'absent' || status === 'replaced') {
          this.endSession(session, true)
          return { ok: true, code: 'forced_terminated' }
        }
        if (status === 'unverifiable') {
          // 无法确认时绝不报强杀成功，继续轮询直到超时恢复 running_owned
          console.warn(`[GameLifecycle] process unverifiable while confirming termination for ${session.gameId}`)
        }
      }
      if (this.now() >= deadline) {
        this.restoreRunning(session)
        return { ok: false, code: 'failed', message: '游戏进程仍在运行，强制结束未生效' }
      }
    }
  }

  private restoreAwaitingForce(session: GameSession): StopGameResult {
    if (!this.isCurrentSession(session)) {
      return { ok: false, code: 'failed', message: '操作已取消' }
    }
    session.status = 'awaiting_force_confirm'
    session.message = STOP_TIMEOUT_MESSAGE
    this.emitStateIfChanged(session.gameId)
    return { ok: false, code: 'failed', message: '无法确认游戏进程状态，未执行强制结束' }
  }

  private markAwaitingForce(session: GameSession): StopGameResult {
    session.status = 'awaiting_force_confirm'
    session.message = STOP_TIMEOUT_MESSAGE
    session.busy = false
    this.emitStateIfChanged(session.gameId)
    return { ok: false, code: 'timeout_awaiting_confirm', message: STOP_TIMEOUT_MESSAGE }
  }

  private restoreRunning(session: GameSession): void {
    if (!this.isCurrentSession(session)) return
    session.status = 'running_owned'
    session.message = ''
    this.emitStateIfChanged(session.gameId)
    this.scheduleKeepalive(session)
  }

  private scheduleLaunchPoll(session: GameSession): void {
    if (!this.isCurrentSession(session) || session.status !== 'launching') return
    this.clearTimer(session)
    const timer = setTimeout(() => {
      session.timer = null
      void this.pollLaunch(session)
    }, this.timings.ownershipPollMs)
    timer.unref?.()
    session.timer = timer
  }

  private async pollLaunch(session: GameSession): Promise<void> {
    if (!this.isCurrentSession(session) || session.status !== 'launching') return
    const processes = await this.listProcessesSafely('launch-poll')
    if (!this.isCurrentSession(session) || session.status !== 'launching') return

    if (!processes) {
      if (this.now() >= session.expiresAt) {
        console.warn(`[GameLifecycle] ownership confirmation expired for ${session.gameId}`)
        this.endSession(session, false)
        return
      }
      this.scheduleLaunchPoll(session)
      return
    }

    const resolution = resolveGameOwnership({
      scope: session.scope,
      processes,
      baselinePids: session.baselinePids,
      startedAtMs: session.startedAtMs,
      expiresAt: session.expiresAt,
      nowMs: this.now()
    })

    if (resolution.outcome === 'pending') {
      this.scheduleLaunchPoll(session)
      return
    }
    if (resolution.outcome === 'confirmed') {
      session.status = 'running_owned'
      session.fingerprint = resolution.fingerprint
      session.message = ''
      this.emitStateIfChanged(session.gameId)
      this.scheduleKeepalive(session)
      return
    }
    console.warn(`[GameLifecycle] ownership aborted (${resolution.reason}) for ${session.gameId}`)
    this.endSession(session, false)
  }

  private scheduleKeepalive(session: GameSession): void {
    if (!this.isCurrentSession(session) || session.status !== 'running_owned') return
    this.clearTimer(session)
    const timer = setTimeout(() => {
      session.timer = null
      void this.pollKeepalive(session)
    }, this.timings.runningPollMs)
    timer.unref?.()
    session.timer = timer
  }

  private async pollKeepalive(session: GameSession): Promise<void> {
    if (!this.isCurrentSession(session) || session.status !== 'running_owned') return
    const fp = session.fingerprint
    if (!fp) {
      this.endSession(session, true)
      return
    }
    const processes = await this.listProcessesSafely('keepalive')
    if (!this.isCurrentSession(session) || session.status !== 'running_owned') return
    if (!processes) {
      this.scheduleKeepalive(session)
      return
    }
    const status = this.classifyFingerprint(processes, fp)
    if (status === 'unverifiable') {
      // 进程可能仍以管理员权限运行，只是当前读不到身份：保留会话继续轮询，绝不清理
      console.warn(`[GameLifecycle] owned game process unverifiable during keepalive for ${session.gameId}`)
      this.scheduleKeepalive(session)
      return
    }
    if (status === 'absent' || status === 'replaced') {
      console.log(
        `[GameLifecycle] owned game process exited (${status}) for ${session.gameId}`
      )
      this.endSession(session, true)
      return
    }
    this.scheduleKeepalive(session)
  }

  private async listProcessesSafely(context: string): Promise<GameProcessInfo[] | null> {
    try {
      const processes = await this.deps.listProcesses()
      if (!Array.isArray(processes)) {
        throw new Error('process list is not an array')
      }
      return processes
    } catch (err: any) {
      console.warn(`[GameLifecycle] listProcesses failed (${context}): ${err?.message || err}`)
      return null
    }
  }

  private async safeRequestClose(fp: GameProcessFingerprint): Promise<RequestCloseResult> {
    try {
      const result = await this.deps.requestClose(fp)
      if (!result || typeof result.outcome !== 'string') {
        return { outcome: 'FAILED', message: 'helper 返回无效结果' }
      }
      return result
    } catch (err: any) {
      console.warn('[GameLifecycle] requestClose failed:', err?.message || err)
      return { outcome: 'FAILED', message: err?.message || '发送关闭请求失败' }
    }
  }

  private async safeTerminate(fp: GameProcessFingerprint): Promise<TerminateProcessResult> {
    try {
      const result = await this.deps.terminate(fp)
      if (!result || typeof result.outcome !== 'string') {
        return { outcome: 'FAILED', message: 'helper 返回无效结果' }
      }
      return result
    } catch (err: any) {
      console.warn('[GameLifecycle] terminate failed:', err?.message || err)
      return { outcome: 'FAILED', message: err?.message || '强制结束游戏失败' }
    }
  }

  private classifyFingerprint(
    processes: GameProcessInfo[],
    fp: GameProcessFingerprint
  ): ProcessFingerprintStatus {
    return classifyProcessFingerprint(processes, fp)
  }

  private isCurrentSession(session: GameSession): boolean {
    return !this.disposed && !session.finalized && this.sessions.get(session.gameId) === session
  }

  private endSession(session: GameSession, runCleanup: boolean): void {
    if (session.finalized) return
    session.finalized = true
    this.clearTimer(session)
    if (this.sessions.get(session.gameId) === session) {
      this.sessions.delete(session.gameId)
    }
    session.busy = false
    session.message = ''
    if (runCleanup) {
      try {
        this.deps.onExitedCleanup?.(session.gameId)
      } catch (err) {
        console.warn('[GameLifecycle] onExitedCleanup failed:', err)
      }
    }
    this.emitStateIfChanged(session.gameId)
  }

  private emitStateIfChanged(gameId: string): void {
    if (this.disposed) return
    const state = this.getState(gameId)
    const key = JSON.stringify(state)
    if (this.lastEmittedState.get(gameId) === key) return
    this.lastEmittedState.set(gameId, key)
    try {
      this.deps.onStateChanged?.(gameId, state)
    } catch (err) {
      console.warn('[GameLifecycle] onStateChanged failed:', err)
    }
  }

  private clearTimer(session: GameSession): void {
    if (session.timer) {
      clearTimeout(session.timer)
      session.timer = null
    }
    if (session.waitResolve) {
      const resolve = session.waitResolve
      session.waitResolve = null
      resolve()
    }
  }

  private waitFor(session: GameSession, ms: number): Promise<void> {
    this.clearTimer(session)
    return new Promise((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const finish = () => {
        if (settled) return
        settled = true
        if (session.timer === timer) session.timer = null
        if (session.waitResolve === finish) session.waitResolve = null
        resolve()
      }
      timer = setTimeout(finish, Math.max(1, ms))
      timer.unref?.()
      session.timer = timer
      session.waitResolve = finish
    })
  }
}

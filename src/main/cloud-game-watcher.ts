import path from 'path'
import type { GameConfig } from '../core/types'

/**
 * 云端冷归档的游戏运行态监测器（§4.5 / T20）。
 *
 * 为什么不用 GameFocusService 判定：它只监听前台窗口焦点，Helper 缺失时还会
 * 回退成 isGame=true，不能代表进程是否存活；这里只复用它的候选进程名计算。
 *
 * 聚合模型：每轮把所有目标游戏的候选进程名合并去重，单次调用 isGameRunning；
 * 任一游戏命中即整体 pausedByGame=true。状态是队列级的单个布尔值，不按游戏拆分。
 *
 * 两点裁定注记：
 * - 队列为空即没有可暂停的对象，pausedByGame 复位为 false。
 * - isPauseEnabled 预期由 M3-4 以全局 config.cloudArchive.pauseWhenGameRunning 恒定注入。
 *
 * 依赖全部以函数注入，避免 main 进程单例在模块加载期互相引用成环；生产接线
 * 由 M3-4 在 main/index.ts 完成。
 */

export const DEFAULT_GAME_WATCH_INTERVAL_MS = 5000
const RESUME_FALSE_THRESHOLD = 2

export interface CloudGameWatcherDeps {
  /** 待监测游戏集合（activeGame 与队列中任务涉及的 games 去重后） */
  listGames: () => GameConfig[]
  /** 是否存在待调度/进行中的云任务；为空时不轮询进程 */
  hasPendingWork: () => boolean
  /** 复用 gameFocusService.getCandidateProcessNames；返回空时回退 gamePath 文件名 */
  getCandidateProcessNames: (game: GameConfig | null) => string[]
  /** 复用 gameLauncher.isGameRunning，一次 tasklist 匹配全部候选名 */
  isGameRunning: (processNames: string[]) => Promise<boolean>
  /** 是否启用「游戏运行时暂停云任务」；M3-4 以全局配置恒定注入 */
  isPauseEnabled: (game: GameConfig) => boolean
  /** 轮询间隔，默认 5000ms；仅测试注入短间隔 */
  intervalMs?: number
}

/**
 * 队列级快照，供 M3 service 调度消费。服务侧以本结构为准，回调只是通知。
 */
export interface CloudGameWatcherSnapshot {
  /** 任一被监测游戏正在运行即 true */
  pausedByGame: boolean
  /** 连续未运行轮数；达到 2 后复位 pausedByGame */
  consecutiveNotRunning: number
  /** 本轮参与监测的游戏 id（已去重） */
  monitoredGameIds: string[]
}

export interface CloudGamePauseChange {
  paused: boolean
  snapshot: CloudGameWatcherSnapshot
}

export class CloudGameWatcher {
  private readonly listGames: CloudGameWatcherDeps['listGames']
  private readonly hasPendingWork: CloudGameWatcherDeps['hasPendingWork']
  private readonly getCandidateProcessNames: CloudGameWatcherDeps['getCandidateProcessNames']
  private readonly isGameRunning: CloudGameWatcherDeps['isGameRunning']
  private readonly isPauseEnabled: CloudGameWatcherDeps['isPauseEnabled']
  private readonly intervalMs: number

  private pausedByGame = false
  private consecutiveNotRunning = 0
  private monitoredGameIds: string[] = []
  private readonly pauseListeners = new Set<(change: CloudGamePauseChange) => void>()
  private generation = 0
  /** 当前在途 tick 的令牌；跨轮不重入，stop 时可释放给新周期 */
  private tickToken: object | null = null
  private timer: NodeJS.Timeout | null = null
  private running = false

  public constructor(
    deps: CloudGameWatcherDeps,
    private readonly onPauseChanged?: (change: CloudGamePauseChange) => void
  ) {
    this.listGames = deps.listGames
    this.hasPendingWork = deps.hasPendingWork
    this.getCandidateProcessNames = deps.getCandidateProcessNames
    this.isGameRunning = deps.isGameRunning
    this.isPauseEnabled = deps.isPauseEnabled
    this.intervalMs = Math.max(1, Math.floor(deps.intervalMs ?? DEFAULT_GAME_WATCH_INTERVAL_MS))
  }

  /** 幂等启动；每轮间隔轮询，首轮不立即执行 */
  public start(): void {
    if (this.running) return
    this.running = true
    this.generation += 1
    this.timer = setInterval(() => { void this.tick() }, this.intervalMs)
    // 后台监测不应阻止 Electron 退出
    this.timer.unref?.()
  }

  /** 幂等停止；递增 generation，使在途探测结果被丢弃 */
  public stop(): void {
    this.running = false
    this.generation += 1
    // 释放令牌，允许 stop→start 后的新周期立即开始探测
    this.tickToken = null
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  public isRunning(): boolean {
    return this.running
  }

  /**
   * 订阅暂停状态变化，返回取消订阅函数。
   * 云任务在 packing/uploading/downloading 期间靠它立即中断活跃流，
   * 不能等下一次轮询（默认 5s）才反应。
   */
  public subscribe(listener: (change: CloudGamePauseChange) => void): () => void {
    this.pauseListeners.add(listener)
    return () => {
      this.pauseListeners.delete(listener)
    }
  }

  /** 队列级暂停状态：任一被监测游戏正在运行 */
  public isPaused(): boolean {
    return this.pausedByGame
  }

  public getSnapshot(): CloudGameWatcherSnapshot {
    return {
      pausedByGame: this.pausedByGame,
      consecutiveNotRunning: this.consecutiveNotRunning,
      monitoredGameIds: [...this.monitoredGameIds]
    }
  }

  private async tick(): Promise<void> {
    if (!this.running || this.tickToken) return
    const token = {}
    this.tickToken = token
    try {
      if (!this.hasPendingWork()) {
        // 队列空即无对象可暂停，复位计数与暂停态
        this.resetPaused()
        return
      }

      let games: GameConfig[]
      try {
        games = this.dedupeGames(this.listGames())
      } catch (err: any) {
        this.warn(`读取待监测游戏列表失败: ${err?.message || err}`)
        return
      }
      this.syncGames(games)
      if (games.length === 0) return

      const enabledGames: GameConfig[] = []
      let pauseEnabledReadFailed = false
      for (const game of games) {
        try {
          if (this.isPauseEnabled(game)) enabledGames.push(game)
        } catch (err: any) {
          pauseEnabledReadFailed = true
          this.warn(`读取游戏 ${game.id} 暂停开关失败: ${err?.message || err}`)
        }
      }
      if (enabledGames.length === 0) {
        // 有游戏但开关全部读取失败时，无法判断是「关闭」还是「配置坏了」；
        // 若此时复位会误恢复上传，保留上一暂停态等下一轮。
        if (pauseEnabledReadFailed && games.length > 0) {
          this.warn('所有游戏暂停开关均读取失败，保留上一暂停状态')
          return
        }
        // 暂停功能关闭时不应让旧暂停态卡住队列
        this.resetPaused()
        return
      }

      const generation = this.generation
      const candidates = this.collectCandidates(enabledGames)
      if (candidates.length === 0) {
        // 没有候选进程名就无从判断；保留上一状态，避免误恢复调度
        this.warn('没有可用候选进程名，保留上一暂停状态')
        return
      }

      if (generation !== this.generation || !this.running) return
      let gameRunning: boolean
      try {
        gameRunning = await this.isGameRunning(candidates)
      } catch (err: any) {
        // 探测失败不能当作“未运行”，否则会在游戏仍在运行时恢复上传
        this.warn(`探测游戏进程失败: ${err?.message || err}`)
        return
      }
      if (generation !== this.generation || !this.running) return

      if (gameRunning) {
        this.consecutiveNotRunning = 0
        this.setPaused(true)
        return
      }

      // 未暂停时计数只用于观察，封顶避免长期空跑后出现无意义的大数字
      if (this.consecutiveNotRunning < RESUME_FALSE_THRESHOLD) {
        this.consecutiveNotRunning += 1
      }
      if (this.pausedByGame && this.consecutiveNotRunning >= RESUME_FALSE_THRESHOLD) {
        // 先清零再回调，保证回调里的快照与当前状态一致
        this.consecutiveNotRunning = 0
        this.setPaused(false)
      }
    } catch (err: any) {
      this.warn(`本轮轮询异常: ${err?.message || err}`)
    } finally {
      if (this.tickToken === token) this.tickToken = null
    }
  }

  /**
   * 规格口径：每游戏 getCandidateProcessNames(g) 非空则用之，为空回退
   * path.basename(g.gamePath)；跨游戏合并去重（大小写不敏感）。
   */
  private collectCandidates(games: GameConfig[]): string[] {
    const names: string[] = []
    const seen = new Set<string>()
    const add = (raw: string) => {
      const name = path.basename(String(raw || '').trim())
      if (!name) return
      const key = name.toLowerCase()
      if (seen.has(key)) return
      seen.add(key)
      names.push(name)
    }

    for (const game of games) {
      let fromFocus: string[]
      try {
        fromFocus = this.getCandidateProcessNames(game).filter(Boolean)
      } catch (err: any) {
        this.warn(`计算游戏 ${game.id} 候选进程名失败: ${err?.message || err}`)
        continue
      }
      const fallbackExe = game.gamePath ? path.basename(game.gamePath) : ''
      const candidates = fromFocus.length > 0 ? fromFocus : (fallbackExe ? [fallbackExe] : [])
      for (const candidate of candidates) add(candidate)
    }
    return names
  }

  private dedupeGames(games: GameConfig[]): GameConfig[] {
    const result: GameConfig[] = []
    const seen = new Set<string>()
    for (const game of games) {
      if (!game?.id || seen.has(game.id)) continue
      seen.add(game.id)
      result.push(game)
    }
    return result
  }

  /**
   * 游戏列表变化时同步快照。只有“池中已无任何游戏”能确定暂停态应复位；
   * 候选为空不代表游戏未运行（F1 口径），此时保持原状态等下一轮探测。
   */
  private syncGames(games: GameConfig[]): void {
    this.monitoredGameIds = games.map((game) => game.id)
    if (games.length === 0 && this.pausedByGame) {
      this.resetPaused()
    }
  }

  private resetPaused(): void {
    this.consecutiveNotRunning = 0
    if (!this.pausedByGame) return
    this.pausedByGame = false
    this.emitChange()
  }

  private setPaused(paused: boolean): void {
    if (this.pausedByGame === paused) return
    this.pausedByGame = paused
    this.emitChange()
  }

  private emitChange(): void {
    const change: CloudGamePauseChange = { paused: this.pausedByGame, snapshot: this.getSnapshot() }
    const listeners: Array<(change: CloudGamePauseChange) => void> = [
      ...(this.onPauseChanged ? [this.onPauseChanged] : []),
      ...this.pauseListeners
    ]
    for (const listener of listeners) {
      try {
        listener(change)
      } catch (err: any) {
        // 监听方异常不应中断监测
        this.warn(`暂停状态回调失败: ${err?.message || err}`)
      }
    }
  }

  private warn(message: string): void {
    console.warn(`[cloud-game-watcher] ${message}`)
  }
}

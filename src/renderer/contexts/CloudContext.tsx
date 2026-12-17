import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type {
  CloudArchiveTaskResult,
  CloudCancelResult,
  CloudCancelTaskPayload,
  CloudModActionPayload,
  CloudPullManifestPayload,
  CloudPullManifestResult,
  CloudQueueTask,
  CloudRestoreModPayload,
  CloudResult,
  CloudRetryManualRecoveryPayload,
  CloudRetryResult,
  CloudStateChangedEvent,
  WalQuarantinedFile,
  WalRecoveryItem
} from '../../core/types'
import { createLatestRequestGuard } from '../utils/latest-request'

interface CloudContextType {
  /** 按 taskId 索引，进度事件以 upsert 方式合并 */
  tasks: Record<string, CloudQueueTask>
  pausedByGame: boolean
  manualRecoveries: WalRecoveryItem[]
  quarantinedWal: WalQuarantinedFile[]
  /** 主进程广播的全量事件；消费者按 gameId 自行过滤 */
  lastStateEvent: (CloudStateChangedEvent & { at: number }) | null
  queueError: string | null
  refresh: () => Promise<void>
  archiveMod: (payload: CloudModActionPayload) => Promise<CloudResult<CloudArchiveTaskResult>>
  restoreMod: (payload: CloudRestoreModPayload) => Promise<CloudResult<CloudArchiveTaskResult>>
  cancelTask: (payload: CloudCancelTaskPayload) => Promise<CloudResult<CloudCancelResult>>
  retryManualRecovery: (
    payload: CloudRetryManualRecoveryPayload
  ) => Promise<CloudResult<CloudRetryResult>>
  pullManifest: (payload: CloudPullManifestPayload) => Promise<CloudResult<CloudPullManifestResult>>
}

const CloudContext = createContext<CloudContextType | undefined>(undefined)

// 项目 tsconfig 的 strict 为 false，布尔判别联合（ok: true | false）不会自动收窄，
// 因此统一用 in 操作符取失败信封的 message，避免调用方到处写类型断言
export function cloudErrorOf(res: CloudResult<unknown>): string {
  return 'message' in res && typeof res.message === 'string' ? res.message : '云归档操作失败'
}

const EMPTY_TASKS: Record<string, CloudQueueTask> = {}

export const CloudProvider: React.FC<{
  gameId: string
  children: React.ReactNode
  /** 队列状态之外的消费方（如 Overlay 列表）用同一订阅刷新自己的磁盘视图，避免重复注册 IPC 监听。 */
  onStateChanged?: (event: CloudStateChangedEvent) => void
}> = ({ gameId, children, onStateChanged }) => {
  const [tasks, setTasks] = useState<Record<string, CloudQueueTask>>(EMPTY_TASKS)
  const [pausedByGame, setPausedByGame] = useState(false)
  const [manualRecoveries, setManualRecoveries] = useState<WalRecoveryItem[]>([])
  const [quarantinedWal, setQuarantinedWal] = useState<WalQuarantinedFile[]>([])
  const [lastStateEvent, setLastStateEvent] = useState<
    (CloudStateChangedEvent & { at: number }) | null
  >(null)
  const [queueError, setQueueError] = useState<string | null>(null)
  const [refreshGuard] = useState(createLatestRequestGuard)

  // 请求发出后游戏可能已经切换；用 ref 丢弃过期响应，避免把上一款游戏的任务写进当前面板
  const gameIdRef = useRef(gameId)
  useEffect(() => {
    gameIdRef.current = gameId
  }, [gameId])
  // 回调放进 ref：调用方传内联函数时不应导致 IPC 退订重订，更不能漏掉订阅间隙里的事件
  const onStateChangedRef = useRef(onStateChanged)
  useEffect(() => {
    onStateChangedRef.current = onStateChanged
  }, [onStateChanged])

  const refresh = useCallback(async () => {
    const target = gameIdRef.current
    if (!target) {
      refreshGuard.invalidate()
      return
    }
    // 同一游戏内多个事件/动作也会并发 refresh，仅 gameId 相同不足以识别乱序旧响应
    const token = refreshGuard.begin()
    try {
      const res = await window.lz.cloud.getQueueState({ gameId: target })
      if (gameIdRef.current !== target || !refreshGuard.isCurrent(token)) return
      if (res.ok) {
        const next: Record<string, CloudQueueTask> = {}
        for (const task of res.data.tasks) next[task.taskId] = task
        setTasks(next)
        setPausedByGame(res.data.pausedByGame)
        setManualRecoveries(res.data.manualRecoveries)
        setQuarantinedWal(res.data.quarantinedWal || [])
        setQueueError(null)
      } else {
        // 只暴露错误、保留上一份状态：瞬时读取失败不应把恢复横幅和任务列表清空
        setQueueError(cloudErrorOf(res))
      }
    } catch (err: any) {
      if (gameIdRef.current !== target || !refreshGuard.isCurrent(token)) return
      setQueueError(err?.message || String(err))
    }
  }, [refreshGuard])

  useEffect(() => {
    // 未选游戏（含 overlay 未拿到 activeGame）时不请求、不订阅，保持空状态
    if (!gameId) {
      refreshGuard.invalidate()
      setTasks(EMPTY_TASKS)
      setPausedByGame(false)
      setManualRecoveries([])
      setQuarantinedWal([])
      setQueueError(null)
      return
    }
    // 切换游戏先清空，避免横幅/暂停提示短暂显示上一款游戏的残留状态
    setTasks(EMPTY_TASKS)
    setPausedByGame(false)
    setManualRecoveries([])
    setQuarantinedWal([])
    setQueueError(null)
    void refresh()

    const offProgress = window.lz.cloud.onProgress((task) => {
      if (task.gameId !== gameId) return
      setTasks((prev) => {
        // details 是 getQueueState 的 IPC 层增强（如 BaseMod dependents），progress 事件不携带。
        // 用进度覆盖任务态时必须保留上一份快照的 details，否则失败详情会在下一次进度事件后丢失；
        // 若 incoming 自带 details（getQueueState 形状），则以新者为准。
        const incoming = task as CloudQueueTask
        const previous = prev[incoming.taskId]
        const next: CloudQueueTask =
          incoming.details !== undefined
            ? incoming
            : previous?.details !== undefined
              ? { ...incoming, details: previous.details }
              : incoming
        return { ...prev, [incoming.taskId]: next }
      })
    })
    const offStateChanged = window.lz.cloud.onStateChanged((event) => {
      setLastStateEvent({ ...event, at: Date.now() })
      onStateChangedRef.current?.(event)
      // 主进程向主窗与 overlay 各广播一份全量事件；这里只对当前游戏刷新，
      // lastStateEvent 仍记录全量，消费方需要时按 gameId 过滤
      if (event.gameId === gameId) void refresh()
    })
    return () => {
      offProgress()
      offStateChanged()
    }
  }, [gameId, refresh, refreshGuard])

  // 发起动作成功后统一刷新一次队列：任务入队/取消/恢复都会改变 manualRecoveries 与任务态
  const archiveMod = useCallback(
    async (payload: CloudModActionPayload) => {
      const res = await window.lz.cloud.archiveMod(payload)
      if (res.ok) void refresh()
      return res
    },
    [refresh]
  )

  const restoreMod = useCallback(
    async (payload: CloudRestoreModPayload) => {
      const res = await window.lz.cloud.restoreMod(payload)
      if (res.ok) void refresh()
      return res
    },
    [refresh]
  )

  const cancelTask = useCallback(
    async (payload: CloudCancelTaskPayload) => {
      const res = await window.lz.cloud.cancelTask(payload)
      if (res.ok) void refresh()
      return res
    },
    [refresh]
  )

  const retryManualRecovery = useCallback(
    async (payload: CloudRetryManualRecoveryPayload) => {
      const res = await window.lz.cloud.retryManualRecovery(payload)
      if (res.ok) void refresh()
      return res
    },
    [refresh]
  )

  const pullManifest = useCallback(
    async (payload: CloudPullManifestPayload) => {
      const res = await window.lz.cloud.pullManifest(payload)
      if (res.ok) void refresh()
      return res
    },
    [refresh]
  )

  const value = useMemo(
    () => ({
      tasks,
      pausedByGame,
      manualRecoveries,
      quarantinedWal,
      lastStateEvent,
      queueError,
      refresh,
      archiveMod,
      restoreMod,
      cancelTask,
      retryManualRecovery,
      pullManifest
    }),
    [
      tasks,
      pausedByGame,
      manualRecoveries,
      quarantinedWal,
      lastStateEvent,
      queueError,
      refresh,
      archiveMod,
      restoreMod,
      cancelTask,
      retryManualRecovery,
      pullManifest
    ]
  )

  return <CloudContext.Provider value={value}>{children}</CloudContext.Provider>
}

export function useCloud(): CloudContextType {
  const ctx = useContext(CloudContext)
  if (!ctx) throw new Error('useCloud 必须在 CloudProvider 内使用')
  return ctx
}

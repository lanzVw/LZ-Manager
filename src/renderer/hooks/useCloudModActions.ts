import { useCallback, useEffect, useRef, useState } from 'react'
import type { CloudQueueTask, ModCloudStatus } from '../../core/types'
import { cloudErrorOf, useCloud } from '../contexts/CloudContext'
import { useToast } from '../components/ui/Toast'

/** 调用方只需给出云端寻址所需的三段信息；角色名/Mod 名必须是盘上单级目录名 */
export interface CloudModTarget {
  characterName: string
  modName: string
  /** local_synced 的「重新归档」需要 forceReupload，否则主进程会命中即时归档而跳过上传 */
  cloudStatus?: ModCloudStatus
}

/** 统一动作结果：本 hook 只回执，不直接弹 Toast，由页面决定文案与去重 */
export interface CloudActionOutcome {
  ok: boolean
  message?: string
}

/** BaseMod 二次确认只透出 UI 需要的字段；其余细节由主进程任务态保留 */
export interface BaseModConfirmState {
  modId: string
  modName: string
  details: Record<string, unknown>
  taskId: string
}

const TERMINAL_PHASES: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled'])

/**
 * 单个 Mod 的云归档动作封装。
 *
 * gameId 由页面从 activeGame 传入（CloudProvider 当前不对外暴露 gameId），
 * 切游戏时 hook 内的待确认任务 id 会整体作废，避免旧游戏任务的终态串到新游戏。
 */
export function useCloudModActions(gameId?: string) {
  const { tasks, archiveMod, restoreMod, cancelTask } = useCloud()
  const toast = useToast()
  const [baseModConfirm, setBaseModConfirm] = useState<BaseModConfirmState | null>(null)

  // 只关心本 hook 发起、且尚未观察到终态的任务；任务态本身由 CloudProvider 维护
  const pendingTaskIdsRef = useRef<Set<string>>(new Set())
  const forceReuploadRef = useRef<Record<string, boolean>>({})

  useEffect(() => {
    pendingTaskIdsRef.current.clear()
    forceReuploadRef.current = {}
    setBaseModConfirm(null)
  }, [gameId])

  useEffect(() => {
    const pending = pendingTaskIdsRef.current
    if (pending.size === 0) return
    for (const task of Object.values(tasks)) {
      if (!pending.has(task.taskId) || !TERMINAL_PHASES.has(task.phase)) continue
      pending.delete(task.taskId)
      if (task.phase !== 'failed') continue
      if (task.errorCode === 'CLOUD_BASE_MOD_CONFIRM_REQUIRED' && task.details) {
        setBaseModConfirm({
          modId: task.modId,
          modName: task.modName,
          details: task.details,
          taskId: task.taskId
        })
        continue
      }
      // 凭据缺失已被入口预检拦下并直接回执；其余异步失败（磁盘不足、7za、WebDAV 等）
      // 只会体现在任务终态上，若不在此提示用户就看不到任何反馈。
      // 只处理本 hook 发起且仍在待决集合里的任务，离开页面后任务由队列面板继续展示。
      toast.error(
        task.type === 'restore' ? '云端恢复失败' : '云端归档失败',
        task.errorMessage || '任务未能完成，请稍后重试'
      )
    }
  }, [tasks, toast])

  const archive = useCallback(
    async (target: CloudModTarget): Promise<CloudActionOutcome> => {
      if (!gameId) return { ok: false, message: '未选择游戏' }
      const modId = `${target.characterName}::${target.modName}`
      const forceReupload = target.cloudStatus === 'local_synced'
      try {
        const res = await archiveMod({ gameId, modId, forceReupload })
        if (!res.ok) return { ok: false, message: cloudErrorOf(res) }
        pendingTaskIdsRef.current.add(res.data.taskId)
        forceReuploadRef.current[modId] = forceReupload
        return { ok: true }
      } catch (err: any) {
        return { ok: false, message: err?.message || String(err) }
      }
    },
    [gameId, archiveMod]
  )

  const restore = useCallback(
    async (target: CloudModTarget): Promise<CloudActionOutcome> => {
      if (!gameId) return { ok: false, message: '未选择游戏' }
      try {
        const res = await restoreMod({ gameId, modId: `${target.characterName}::${target.modName}` })
        if (!res.ok) return { ok: false, message: cloudErrorOf(res) }
        pendingTaskIdsRef.current.add(res.data.taskId)
        return { ok: true }
      } catch (err: any) {
        return { ok: false, message: err?.message || String(err) }
      }
    },
    [gameId, restoreMod]
  )

  const deleteRemote = useCallback(
    async (target: CloudModTarget, deleteLocalSkeleton = false): Promise<CloudActionOutcome> => {
      if (!gameId) return { ok: false, message: '未选择游戏' }
      try {
        // CloudProvider 尚未包装该通道，直接走 preload；成功后主进程广播 remote_deleted 触发列表刷新
        const res = await window.lz.cloud.deleteRemoteArchive({
          gameId,
          modId: `${target.characterName}::${target.modName}`,
          deleteLocalSkeleton
        })
        if (!res.ok) return { ok: false, message: cloudErrorOf(res) }
        return { ok: true }
      } catch (err: any) {
        return { ok: false, message: err?.message || String(err) }
      }
    },
    [gameId]
  )

  const confirmBaseMod = useCallback(async (): Promise<CloudActionOutcome> => {
    const pending = baseModConfirm
    if (!pending) return { ok: false, message: '确认信息已失效，请重新发起归档' }
    if (!gameId) return { ok: false, message: '未选择游戏' }
    try {
      const res = await archiveMod({
        gameId,
        modId: pending.modId,
        confirmDisableBaseMod: true,
        forceReupload: Boolean(forceReuploadRef.current[pending.modId])
      })
      if (!res.ok) return { ok: false, message: cloudErrorOf(res) }
      pendingTaskIdsRef.current.add(res.data.taskId)
      setBaseModConfirm(null)
      return { ok: true }
    } catch (err: any) {
      return { ok: false, message: err?.message || String(err) }
    }
  }, [baseModConfirm, gameId, archiveMod])

  const dismissBaseModConfirm = useCallback(() => setBaseModConfirm(null), [])

  /** 同一 Mod 同时只允许一个非终态任务；取最近更新的一条用于卡片进度展示 */
  const taskForMod = useCallback(
    (characterName: string, modName: string): CloudQueueTask | undefined => {
      let latest: CloudQueueTask | undefined
      for (const task of Object.values(tasks)) {
        if (task.characterName !== characterName || task.modName !== modName) continue
        if (TERMINAL_PHASES.has(task.phase)) continue
        if (!latest || task.updatedAt > latest.updatedAt) latest = task
      }
      return latest
    },
    [tasks]
  )

  const cancel = useCallback(
    async (taskId: string): Promise<CloudActionOutcome> => {
      try {
        const res = await cancelTask({ taskId })
        if (!res.ok) return { ok: false, message: cloudErrorOf(res) }
        return { ok: true }
      } catch (err: any) {
        return { ok: false, message: err?.message || String(err) }
      }
    },
    [cancelTask]
  )

  return {
    baseModConfirm,
    confirmBaseMod,
    dismissBaseModConfirm,
    archive,
    restore,
    deleteRemote,
    taskForMod,
    cancel
  }
}

import type {
  CloudStateChangedEvent,
  CloudStateChangedReason,
  CloudTaskState,
  CloudTaskType
} from '../core/types'

export interface CloudTaskStateTransition {
  event: CloudStateChangedEvent
  /** 仅 completed 需要 F10 重载让游戏内 3DMigoto 重新读取 Mod */
  reloadF10: boolean
}

function completedReason(type: CloudTaskType): CloudStateChangedReason {
  if (type === 'archive') return 'archived'
  if (type === 'restore') return 'restored'
  return 'remote_deleted'
}

/**
 * 把云任务终态映射为渲染层需要的 state-changed 事件。
 * cancelled 也必须广播：归档在上传等阶段取消时 Mod 目录已被改名为 DISABLED_*，
 * 主窗只有收到事件才会重扫列表；此时未交换文件，不需要重载 F10。
 * failed 保持原有不广播行为，避免扩大刷新面。
 */
export function resolveCloudTaskStateTransition(task: CloudTaskState): CloudTaskStateTransition | null {
  if (task.phase === 'completed') {
    return {
      event: {
        gameId: task.gameId,
        reason: completedReason(task.type),
        affectedModIds: [task.modId]
      },
      reloadF10: true
    }
  }
  if (task.phase === 'cancelled') {
    return {
      event: {
        gameId: task.gameId,
        reason: 'task_cancelled',
        affectedModIds: [task.modId]
      },
      reloadF10: false
    }
  }
  return null
}

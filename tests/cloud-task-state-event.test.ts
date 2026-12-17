import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import type { CloudTaskPhase, CloudTaskState, CloudTaskType } from '../src/core/types'
import { resolveCloudTaskStateTransition } from '../src/main/cloud-task-state-event'

function makeTask(overrides: Partial<CloudTaskState> = {}): CloudTaskState {
  return {
    taskId: 'task-1',
    gameId: 'zzz',
    modId: '角色A::ModA',
    modName: 'ModA',
    characterName: '角色A',
    type: 'archive',
    phase: 'uploading',
    percent: 40,
    bytesTransferred: 0,
    totalBytes: 0,
    speedBps: 0,
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:01.000Z',
    ...overrides
  }
}

describe('resolveCloudTaskStateTransition', () => {
  it('completed 保留 archived / restored / remote_deleted 映射并要求重载 F10', () => {
    const cases: Array<[CloudTaskType, string]> = [
      ['archive', 'archived'],
      ['restore', 'restored'],
      ['delete_remote', 'remote_deleted']
    ]
    for (const [type, reason] of cases) {
      const transition = resolveCloudTaskStateTransition(makeTask({ type, phase: 'completed' }))
      expect(transition).not.toBeNull()
      expect(transition!.event).toEqual({
        gameId: 'zzz',
        reason,
        affectedModIds: ['角色A::ModA']
      })
      expect(transition!.reloadF10).toBe(true)
    }
  })

  it('cancelled（含归档上传取消、恢复取消、queued 取消）广播 task_cancelled 且不重载 F10', () => {
    const types: CloudTaskType[] = ['archive', 'restore', 'delete_remote']
    for (const type of types) {
      const transition = resolveCloudTaskStateTransition(makeTask({ type, phase: 'cancelled' }))
      expect(transition).not.toBeNull()
      expect(transition!.event).toEqual({
        gameId: 'zzz',
        reason: 'task_cancelled',
        affectedModIds: ['角色A::ModA']
      })
      expect(transition!.reloadF10).toBe(false)
    }
  })

  it('非终态与 failed 不产生 state-changed', () => {
    const phases: CloudTaskPhase[] = [
      'queued',
      'paused_by_game',
      'preflight',
      'packing',
      'uploading',
      'finalizing',
      'downloading',
      'verifying',
      'extracting',
      'swapping',
      'committing_manifest',
      'failed'
    ]
    for (const phase of phases) {
      expect(resolveCloudTaskStateTransition(makeTask({ phase }))).toBeNull()
    }
  })

  it('交换窗口内的取消意图（cancelDeferred）不误报 cancelled，仍按非终态忽略', () => {
    const task = makeTask({ phase: 'swapping', cancelDeferred: true })
    expect(resolveCloudTaskStateTransition(task)).toBeNull()
    // 延迟取消最终由 service 以 completed 终结，此时仍按 completed 语义广播并重载 F10
    const completed = resolveCloudTaskStateTransition({ ...task, phase: 'completed' })
    expect(completed?.event.reason).toBe('archived')
    expect(completed?.reloadF10).toBe(true)
  })
})

describe('主进程 handleCloudTaskUpdate 接线', () => {
  it('终态事件统一经 resolveCloudTaskStateTransition 映射，且 F10 仅随 transition.reloadF10 触发', () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'src/main/index.ts'), 'utf8')
    const start = source.indexOf('function handleCloudTaskUpdate')
    expect(start).toBeGreaterThan(-1)
    const end = source.indexOf('\n}', start)
    expect(end).toBeGreaterThan(start)
    const body = source.slice(start, end)

    expect(body).toContain('resolveCloudTaskStateTransition(task)')
    expect(body).not.toContain("task.phase !== 'completed'")
    expect(body).toContain('broadcastCloudStateChanged(transition.event)')
    expect(body).toContain('transition.reloadF10')
  })
})

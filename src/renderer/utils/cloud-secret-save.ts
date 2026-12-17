import type { CloudSecretStatus } from '../../core/types'

/**
 * 只有主进程明确回读 safeStorage 可用时才允许保存密码。
 * null/undefined（加载中或读取失败）与字段类型异常都按不可用处理，
 * 宁可暂时禁用按钮，也不能先收集口令再在 IPC 处失败或沿用上一次的可用状态。
 */
export function canSaveCloudSecrets(
  status: Pick<CloudSecretStatus, 'safeStorageAvailable'> | null | undefined
): boolean {
  return status?.safeStorageAvailable === true
}

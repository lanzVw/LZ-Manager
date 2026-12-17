import type { PresetApplyResult } from '../../core/types'

type OverlayPresetOutcome = Partial<PresetApplyResult> | null | undefined

const countOf = (value: unknown): number => (Array.isArray(value) ? value.length : 0)

/**
 * 悬浮窗只有一行 toast，且不展示主界面的方案详情。
 * success 只代表没有硬失败；只要目标没有完整落地，文案必须明确说「部分生效」并保留未处理项的数量。
 */
export function formatOverlayPresetToast(res: OverlayPresetOutcome): string {
  if (!res) return '预设应用失败'

  const missing = countOf(res.missing)
  const skippedArchived = countOf(res.skippedArchived)
  const restoreFailed = countOf(res.restoreFailed)
  const failed = countOf(res.failed)

  if (res.success === true) {
    const extras: string[] = []
    if (failed > 0) extras.push(`${failed} 项切换失败`)
    if (missing > 0) extras.push(`跳过 ${missing} 项失效引用`)
    if (skippedArchived > 0) extras.push(`跳过 ${skippedArchived} 个已归档 Mod`)
    if (restoreFailed > 0) extras.push(`${restoreFailed} 个已归档 Mod 恢复失败`)
    const complete = res.fullyApplied === true && extras.length === 0
    const head = `${complete ? '已生效' : '部分生效'}：启用 ${res.enabled || 0} 项 · 停用 ${res.disabled || 0} 项`
    return extras.length > 0 ? `${head} · ${extras.join(' · ')}` : head
  }

  const base =
    typeof res.message === 'string' && res.message.trim() ? res.message : '预设应用失败'
  const notes: string[] = []
  // 核心 message 有优先级：存在切换失败时只讲首个失败，存在归档恢复失败时又先于归档跳过项。
  // 这里按结构化计数补齐被高优先级文案挤掉的部分，不根据展示字符串猜测实际结果。
  if (restoreFailed > 0 && !base.includes('云端恢复失败')) {
    notes.push(`${restoreFailed} 个已归档 Mod 恢复失败`)
  }
  if (skippedArchived > 0 && !base.includes('跳过') && !base.includes('归档 Mod')) {
    notes.push(`跳过 ${skippedArchived} 个已归档 Mod`)
  }
  if (missing > 0 && !base.includes('失效引用')) {
    notes.push(`跳过 ${missing} 项失效引用`)
  }
  return notes.length > 0 ? `${base} · ${notes.join(' · ')}` : base
}

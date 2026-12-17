/**
 * 上传限速输入框的纯解析与失焦归一。
 *
 * 为什么不能一边输入一边 Number(value)：number 输入框在清空、只输入负号或指数的中间态
 * 会给出空串/不完整文本，立即回写会把「还没填完」误存成 0（不限速）。输入期间只保留字符串草稿，
 * 失焦或提交动作时才归一；非法草稿恢复上一个合法值，只有明确输入 0 才表示不限速。
 */
export interface SettledUploadLimit {
  value: number
  input: string
  valid: boolean
}

// 允许前导负号只是为了让 -0 归一为 0；真正为负的值由下方 value < 0 拒绝
const DECIMAL_NUMBER = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/

export function parseUploadLimitKBps(raw: string): number | null {
  const trimmed = raw.trim()
  // Number('') / Number('   ') 是 0，必须先排除空白
  if (!trimmed || !DECIMAL_NUMBER.test(trimmed)) return null
  const value = Number(trimmed)
  if (!Number.isFinite(value) || value < 0) return null
  // 非零的极小值可能下溢成 ±0：若不区分文本零与非零尾数，正数会被当成不限速、负数会绕过错号
  if (value === 0) {
    const mantissa = trimmed.split(/[eE]/)[0]
    return /[1-9]/.test(mantissa) ? null : 0
  }
  return value
}

export function settleUploadLimitInput(raw: string, previousValid: number): SettledUploadLimit {
  const parsed = parseUploadLimitKBps(raw)
  if (parsed !== null) return { value: parsed, input: String(parsed), valid: true }
  return { value: previousValid, input: String(previousValid), valid: false }
}

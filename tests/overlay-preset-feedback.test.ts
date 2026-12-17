import { describe, expect, it } from 'vitest'
import { formatOverlayPresetToast } from '../src/renderer/overlay/overlay-preset-feedback'
import type { PresetApplyResult } from '../src/core/types'

function result(overrides: Partial<PresetApplyResult> = {}): PresetApplyResult {
  return {
    success: true,
    fullyApplied: true,
    applied: 3,
    enabled: 2,
    disabled: 1,
    failed: [],
    missing: [],
    mode: 'replace',
    restored: [],
    restoreFailed: [],
    skippedArchived: [],
    ...overrides
  }
}

describe('Overlay 预设结果提示 (G8)', () => {
  it('完整还原才提示已生效', () => {
    expect(formatOverlayPresetToast(result())).toBe('已生效：启用 2 项 · 停用 1 项')
  })

  it('跳过已归档项时提示部分生效并列出跳过数量', () => {
    const msg = formatOverlayPresetToast(
      result({
        fullyApplied: false,
        applied: 1,
        enabled: 1,
        disabled: 0,
        skippedArchived: [
          { characterName: '安比', modName: 'A', enabled: true },
          { characterName: '安比', modName: 'B', enabled: true }
        ]
      })
    )
    expect(msg).toBe('部分生效：启用 1 项 · 停用 0 项 · 跳过 2 个已归档 Mod')
    expect(msg.startsWith('已生效')).toBe(false)
  })

  it('缺失引用与恢复失败同样不能让提示冒充完整生效', () => {
    const missingOnly = formatOverlayPresetToast(
      result({
        fullyApplied: false,
        applied: 1,
        enabled: 1,
        disabled: 0,
        missing: [{ characterName: '安比', modName: 'M', enabled: true }]
      })
    )
    expect(missingOnly).toBe('部分生效：启用 1 项 · 停用 0 项 · 跳过 1 项失效引用')

    const restoreFailedOnly = formatOverlayPresetToast(
      result({
        fullyApplied: false,
        applied: 0,
        enabled: 0,
        disabled: 0,
        restoreFailed: [{ characterName: '安比', modName: 'R', error: '超时' }]
      })
    )
    expect(restoreFailedOnly).toBe(
      '部分生效：启用 0 项 · 停用 0 项 · 1 个已归档 Mod 恢复失败'
    )
  })

  it('部分失败时保留原因并同时报告被跳过的归档项和失效引用', () => {
    const msg = formatOverlayPresetToast(
      result({
        success: false,
        fullyApplied: false,
        applied: 1,
        enabled: 1,
        disabled: 0,
        failed: [{ characterName: '安比', modName: 'F', error: '目录被占用' }],
        missing: [{ characterName: '安比', modName: 'M', enabled: true }],
        restoreFailed: [{ characterName: '安比', modName: 'R', error: '恢复后仍为归档骨架' }],
        skippedArchived: [{ characterName: '安比', modName: 'A', enabled: true }],
        message: '方案部分生效：1 项成功，1 项失败（如 F: 目录被占用）'
      })
    )
    expect(msg).toContain('方案部分生效：1 项成功，1 项失败（如 F: 目录被占用）')
    expect(msg).toContain('跳过 1 个已归档 Mod')
    expect(msg).toContain('1 个已归档 Mod 恢复失败')
    expect(msg).toContain('跳过 1 项失效引用')
  })

  it('核心消息已包含恢复失败时不再重复计数，但仍补上遗漏的归档跳过数', () => {
    const msg = formatOverlayPresetToast(
      result({
        success: false,
        fullyApplied: false,
        applied: 1,
        enabled: 1,
        disabled: 0,
        restoreFailed: [{ characterName: '安比', modName: 'R', error: '超时' }],
        skippedArchived: [{ characterName: '安比', modName: 'A', enabled: true }],
        message: '方案部分生效：1 项成功，1 项云端恢复失败（如 R: 超时）'
      })
    )
    expect(msg).toBe(
      '方案部分生效：1 项成功，1 项云端恢复失败（如 R: 超时） · 跳过 1 个已归档 Mod'
    )
  })

  it('异常结果缺少原因时回退到通用失败文案', () => {
    expect(formatOverlayPresetToast({ success: false })).toBe('预设应用失败')
    expect(formatOverlayPresetToast(null)).toBe('预设应用失败')
  })
})

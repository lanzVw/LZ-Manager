/**
 * INI 快捷键与键位映射智能解析器（渲染层兼容重导出）
 * 实际解析逻辑已迁移至 src/core/hotkey-parser.ts，确保主进程与渲染进程共享同一实现。
 */
export type { ParsedHotkey, HotkeyBinding } from '../../core/types'
export {
  isNegatedModifierToken,
  parseIniHotkeyBindings,
  parseIniHotkeys
} from '../../core/hotkey-parser'

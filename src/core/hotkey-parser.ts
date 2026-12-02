import { translateTerm, translateValueLabel } from './mod-translator-dict'
import type { HotkeyBinding, HotkeyConflictSeverity, ParsedHotkey } from './types'

// 3DMigoto 的否定修饰词只表达「要求不按该键」，不是可触发的按键；
// 白名单而非 /^no_/，避免吞掉未来可能合法的自定义 token
const NEGATED_MODIFIER_TOKEN = /^(?:no_(?:ctrl|alt|shift|modifiers))$/i

const MODIFIER_TOKENS = new Set([
  'ctrl',
  'lctrl',
  'rctrl',
  'shift',
  'lshift',
  'rshift',
  'alt',
  'lalt',
  'ralt',
  'win',
  'lwin',
  'rwin'
])

const MODIFIER_FAMILIES = ['ctrl', 'alt', 'shift', 'win'] as const
type ModifierFamily = (typeof MODIFIER_FAMILIES)[number]
type FamilyRequirement = 'none' | 'generic' | 'left' | 'right' | 'both'

export function isNegatedModifierToken(token: string): boolean {
  return NEGATED_MODIFIER_TOKEN.test(token.trim().replace(/^[~!@#]+/, ''))
}

function formatSectionName(sec: string): string {
  if (!sec) return '快捷键'
  return sec.replace(/^Key[_\s-]*/i, '') || sec
}

export function formatKey(rawKey: string): string {
  const clean = rawKey.replace(/^[~!@#]/, '').trim()
  const upper = clean.toUpperCase()

  // 虚拟键码映射
  if (upper.startsWith('VK_')) {
    const vk = upper.substring(3)
    switch (vk) {
      case 'UP': return '↑'
      case 'DOWN': return '↓'
      case 'LEFT': return '←'
      case 'RIGHT': return '→'
      case 'RSHIFT': return 'R-Shift'
      case 'LSHIFT': return 'L-Shift'
      case 'SHIFT': return 'Shift'
      case 'RCONTROL':
      case 'RCTRL': return 'R-Ctrl'
      case 'LCONTROL':
      case 'LCTRL': return 'L-Ctrl'
      case 'CONTROL':
      case 'CTRL': return 'Ctrl'
      case 'RMENU':
      case 'RALT': return 'R-Alt'
      case 'LMENU':
      case 'LALT': return 'L-Alt'
      case 'MENU':
      case 'ALT': return 'Alt'
      case 'LWIN': return 'L-Win'
      case 'RWIN': return 'R-Win'
      case 'WIN': return 'Win'
      case 'SPACE': return 'Space'
      case 'RETURN': return 'Enter'
      case 'ESCAPE': return 'Esc'
      case 'BACK': return 'Backspace'
      case 'TAB': return 'Tab'
      case 'CAPITAL': return 'Caps'
      case 'PRIOR': return 'PageUp'
      case 'NEXT': return 'PageDown'
      case 'RBUTTON': return '鼠标右键'
      case 'LBUTTON': return '鼠标左键'
      case 'MBUTTON': return '鼠标中键'
      default: return vk.length === 1 ? vk : (vk.charAt(0) + vk.slice(1).toLowerCase())
    }
  }

  // 常见手柄十六进制编码映射
  switch (upper) {
    case '0XCB': return '🎮 D-Up'
    case '0XCC': return '🎮 D-Down'
    case '0XCD': return '🎮 D-Left'
    case '0XCE': return '🎮 D-Right'
    case '0XC8': return '🎮 A'
    case '0XC9': return '🎮 B'
    case '0XCA': return '🎮 X'
    case '0XC0': return '🎮 Start'
    case '0XC1': return '🎮 Back'
    case '0XC2': return '🎮 L3'
    case '0XC3': return '🎮 R3'
    case '0XC4': return '🎮 LB'
    case '0XC5': return '🎮 RB'
  }

  // 常用普通键标准化
  const lower = clean.toLowerCase()
  switch (lower) {
    case 'alt':
    case 'lalt':
    case 'ralt': return 'Alt'
    case 'ctrl':
    case 'lctrl':
    case 'rctrl': return 'Ctrl'
    case 'shift':
    case 'lshift':
    case 'rshift': return 'Shift'
    case 'win':
    case 'lwin':
    case 'rwin': return 'Win'
    case 'up': return '↑'
    case 'down': return '↓'
    case 'left': return '←'
    case 'right': return '→'
    case 'space': return 'Space'
    case 'enter':
    case 'return': return 'Enter'
    case 'esc':
    case 'escape': return 'Esc'
    case 'tab': return 'Tab'
    case 'backspace': return 'Backspace'
    default:
      return clean.length === 1 ? clean.toUpperCase() : (clean.charAt(0).toUpperCase() + clean.slice(1))
  }
}

/**
 * 将 INI 按键 token 归一化为用于冲突比较的标准小写标识
 */
export function normalizeKeyToken(rawKey: string): string {
  const clean = rawKey.replace(/^[~!@#]+/, '').trim()
  const lower = clean.toLowerCase()
  if (!lower) return ''

  switch (lower) {
    case 'control':
    case 'ctrl':
    case 'vk_control':
    case 'vk_ctrl':
      return 'ctrl'
    case 'lcontrol':
    case 'lctrl':
    case 'vk_lcontrol':
    case 'vk_lctrl':
      return 'lctrl'
    case 'rcontrol':
    case 'rctrl':
    case 'vk_rcontrol':
    case 'vk_rctrl':
      return 'rctrl'
    case 'shift':
    case 'vk_shift':
      return 'shift'
    case 'lshift':
    case 'vk_lshift':
      return 'lshift'
    case 'rshift':
    case 'vk_rshift':
      return 'rshift'
    case 'alt':
    case 'menu':
    case 'vk_alt':
    case 'vk_menu':
      return 'alt'
    case 'lalt':
    case 'lmenu':
    case 'vk_lalt':
    case 'vk_lmenu':
      return 'lalt'
    case 'ralt':
    case 'rmenu':
    case 'vk_ralt':
    case 'vk_rmenu':
      return 'ralt'
    case 'win':
    case 'vk_win':
      return 'win'
    case 'lwin':
    case 'vk_lwin':
      return 'lwin'
    case 'rwin':
    case 'vk_rwin':
      return 'rwin'
    case 'vk_lbutton':
    case 'lbutton':
      return 'mouse-left'
    case 'vk_rbutton':
    case 'rbutton':
      return 'mouse-right'
    case 'vk_mbutton':
    case 'mbutton':
      return 'mouse-middle'
    case 'vk_xbutton1':
    case 'xbutton1':
      return 'mouse-x1'
    case 'vk_xbutton2':
    case 'xbutton2':
      return 'mouse-x2'
    case 'vk_up':
    case 'up':
      return 'up'
    case 'vk_down':
    case 'down':
      return 'down'
    case 'vk_left':
    case 'left':
      return 'left'
    case 'vk_right':
    case 'right':
      return 'right'
    case 'vk_space':
    case 'space':
      return 'space'
    case 'vk_return':
    case 'return':
    case 'enter':
      return 'enter'
    case 'vk_escape':
    case 'escape':
    case 'esc':
      return 'esc'
    case 'vk_back':
    case 'back':
    case 'backspace':
      return 'backspace'
    case 'vk_tab':
    case 'tab':
      return 'tab'
    case 'vk_capital':
    case 'capital':
    case 'caps':
    case 'capslock':
      return 'caps'
    case 'vk_prior':
    case 'prior':
    case 'pageup':
      return 'pageup'
    case 'vk_next':
    case 'next':
    case 'pagedown':
      return 'pagedown'
    case 'vk_home':
    case 'home':
      return 'home'
    case 'vk_end':
    case 'end':
      return 'end'
    case 'vk_insert':
    case 'insert':
      return 'insert'
    case 'vk_delete':
    case 'delete':
    case 'del':
      return 'delete'
    default:
      if (lower.startsWith('vk_')) {
        return lower.substring(3)
      }
      return lower
  }
}

interface InternalBindingEntry {
  binding: HotkeyBinding
  sectionIndex: number
  sectionDesc: string
}

function parseIniHotkeyEntries(iniContent: string): InternalBindingEntry[] {
  if (!iniContent || typeof iniContent !== 'string') return []

  const entries: InternalBindingEntry[] = []
  const lines = iniContent.split(/\r?\n/)

  let currentSection = ''
  let sectionIndex = 0
  let sectionDesc = ''
  let sectionType = ''
  let sectionVariable = ''
  let sectionAllowedValues: string[] = []
  let sectionValueLabels: Record<string, string> = {}
  let sectionEntries: Array<{ binding: HotkeyBinding; inlineDesc: string }> = []

  const keyRegex = /^\s*key\s*=\s*(.+)$/i
  const sectionRegex = /^\s*\[(.*?)\]\s*$/
  const typeRegex = /^\s*type\s*=\s*(.+)$/i
  const varCycleRegex = /^\s*\$([a-zA-Z0-9_\\.]+)\s*=\s*([0-9a-zA-Z_,\s-]+)$/

  const flushSection = () => {
    if (sectionEntries.length > 0) {
      const firstDesc = sectionDesc || sectionEntries.find((e) => e.inlineDesc)?.inlineDesc || ''
      const valueLabelsCopy =
        Object.keys(sectionValueLabels).length > 0 ? { ...sectionValueLabels } : undefined
      const allowedCopy =
        sectionAllowedValues.length > 0 ? [...sectionAllowedValues] : undefined

      for (const entry of sectionEntries) {
        entry.binding.description = entry.inlineDesc || sectionDesc || undefined
        entry.binding.type = sectionType || undefined
        entry.binding.variable = sectionVariable || undefined
        entry.binding.allowedValues = allowedCopy
        entry.binding.valueLabels = valueLabelsCopy
        entries.push({
          binding: entry.binding,
          sectionIndex,
          sectionDesc: firstDesc
        })
      }
    }
    sectionEntries = []
    sectionDesc = ''
    sectionType = ''
    sectionVariable = ''
    sectionAllowedValues = []
    sectionValueLabels = {}
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()

    const sectionMatch = line.match(sectionRegex)
    if (sectionMatch) {
      flushSection()
      currentSection = sectionMatch[1]
      sectionIndex++
      continue
    }

    if (line.startsWith(';') || line.startsWith('//')) {
      const comment = line.replace(/^[;/\s]+/, '').trim()
      const labelMatch = comment.match(/^([0-9]+)\s*[:=\s-]\s*(.+)$/)
      if (labelMatch) {
        sectionValueLabels[labelMatch[1]] = translateValueLabel(labelMatch[2].trim())
      } else if (comment && !comment.startsWith('---') && !sectionDesc) {
        sectionDesc = comment
      }
      continue
    }

    const typeMatch = line.match(typeRegex)
    if (typeMatch) {
      sectionType = typeMatch[1].trim().toLowerCase()
      continue
    }

    const varCycleMatch = line.match(varCycleRegex)
    if (varCycleMatch) {
      const fullVar = varCycleMatch[1]
      const parts = fullVar.split('\\')
      const canonicalVar = parts[parts.length - 1]
      const vals = varCycleMatch[2].split(',').map((s) => s.trim()).filter(Boolean)
      if (vals.length > 0) {
        sectionVariable = canonicalVar
        sectionAllowedValues = vals
      }
      continue
    }

    const keyMatch = line.match(keyRegex)
    if (keyMatch) {
      let rawKeyVal = keyMatch[1].trim()
      let inlineComment = ''

      const commentIdx = rawKeyVal.search(/;|\/\//)
      if (commentIdx !== -1) {
        inlineComment = rawKeyVal.slice(commentIdx).replace(/^[;/\s]+/, '').trim()
        rawKeyVal = rawKeyVal.slice(0, commentIdx).trim()
      }

      const rawTokens = rawKeyVal
        .replace(/[+,]/g, ' ')
        .split(/\s+/)
        .map((k) => k.trim())
        .filter(Boolean)

      const negatedTokens: string[] = []
      const realTokens: string[] = []
      for (const token of rawTokens) {
        if (isNegatedModifierToken(token)) {
          negatedTokens.push(token.replace(/^[~!@#]+/, '').trim().toLowerCase())
        } else {
          realTokens.push(token)
        }
      }

      // 仅含否定词的 key 行不构成可触发快捷键
      if (realTokens.length === 0) continue

      const normalizedReal = realTokens.map(normalizeKeyToken).filter(Boolean)
      if (normalizedReal.length === 0) continue

      const modTokens = normalizedReal.filter((t) => MODIFIER_TOKENS.has(t))
      const nonModTokens = normalizedReal.filter((t) => !MODIFIER_TOKENS.has(t))

      let modifiers: string[]
      let mainKey: string
      if (nonModTokens.length > 0) {
        modifiers = Array.from(new Set(modTokens)).sort()
        mainKey = Array.from(new Set(nonModTokens)).sort().join('+')
      } else {
        // 仅由修饰键组成的绑定（例如 key = VK_SHIFT）将最后一个作为主键
        const lastMod = modTokens[modTokens.length - 1]
        modifiers = Array.from(new Set(modTokens.slice(0, -1))).sort()
        mainKey = lastMod
      }

      const negatedModifiers = Array.from(new Set(negatedTokens)).sort()
      const signature = [...modifiers, ...negatedModifiers, mainKey].filter(Boolean).join('+')

      sectionEntries.push({
        inlineDesc: inlineComment,
        binding: {
          section: currentSection,
          line: i + 1,
          keys: realTokens.map(formatKey),
          modifiers,
          negatedModifiers,
          mainKey,
          signature
        }
      })
    }
  }

  flushSection()
  return entries
}

/**
 * 底层 INI 热键绑定解析器：每个有效 `key =` 行返回一条完整绑定记录
 */
export function parseIniHotkeyBindings(iniContent: string): HotkeyBinding[] {
  return parseIniHotkeyEntries(iniContent).map((e) => e.binding)
}

/**
 * 展示层 INI 热键解析器：按 section 合并并翻译中文名称（与历史输出契约保持一致）
 */
export function parseIniHotkeys(iniContent: string): ParsedHotkey[] {
  const entries = parseIniHotkeyEntries(iniContent)
  if (entries.length === 0) return []

  // 每个 section 仅保留最后一条有效 key 行，避免同一 section 重复产出
  const bySection = new Map<number, InternalBindingEntry>()
  for (const entry of entries) {
    bySection.set(entry.sectionIndex, entry)
  }

  const hotkeys: ParsedHotkey[] = []
  for (const entry of bySection.values()) {
    const b = entry.binding
    const secName = formatSectionName(b.section)
    const chName = translateTerm(secName)
    const rawDesc = entry.sectionDesc || secName
    const chDesc = entry.sectionDesc ? translateTerm(entry.sectionDesc) : chName

    hotkeys.push({
      name: secName,
      chineseName: chName,
      description: rawDesc,
      chineseDescription: chDesc,
      keys: b.keys,
      type: b.type,
      variable: b.variable,
      allowedValues: b.allowedValues,
      valueLabels: b.valueLabels
    })
  }

  const seen = new Set<string>()
  return hotkeys.filter((item) => {
    const keySig = `${item.name}-${item.keys.join('+')}`
    if (seen.has(keySig)) return false
    seen.add(keySig)
    return true
  })
}

function getFamilyRequirement(
  modifiers: readonly string[],
  family: ModifierFamily
): FamilyRequirement {
  const hasLeft = modifiers.includes(`l${family}`)
  const hasRight = modifiers.includes(`r${family}`)
  if (hasLeft && hasRight) return 'both'
  if (hasLeft) return 'left'
  if (hasRight) return 'right'
  if (modifiers.includes(family)) return 'generic'
  return 'none'
}

function isFamilyForbidden(negatedModifiers: readonly string[], family: ModifierFamily): boolean {
  return (
    negatedModifiers.includes('no_modifiers') ||
    negatedModifiers.includes(`no_${family}`)
  )
}

function isModifierSubset(
  sub: Pick<HotkeyBinding, 'modifiers'>,
  sup: Pick<HotkeyBinding, 'modifiers'>
): boolean {
  for (const family of MODIFIER_FAMILIES) {
    const rSub = getFamilyRequirement(sub.modifiers, family)
    const rSup = getFamilyRequirement(sup.modifiers, family)
    if (rSub === 'none') continue
    if (rSub === rSup) continue
    if (rSub === 'generic' && rSup !== 'none') continue
    if (rSup === 'both') continue
    return false
  }
  return true
}

/**
 * 判定两条热键绑定是否冲突及其严重等级：
 * - exact: 主键、必需修饰键与否定修饰键完全一致
 * - potential: 主键相同，一方修饰键需求包含另一方且双方互不禁止
 * - null: 不冲突（含 lctrl vs rctrl、ctrl+h vs alt+h、no_ctrl+h vs ctrl+h）
 */
export function classifyHotkeyConflict(
  a: Pick<HotkeyBinding, 'mainKey' | 'modifiers' | 'negatedModifiers' | 'signature'>,
  b: Pick<HotkeyBinding, 'mainKey' | 'modifiers' | 'negatedModifiers' | 'signature'>
): HotkeyConflictSeverity | null {
  if (!a.mainKey || !b.mainKey || a.mainKey !== b.mainKey) return null
  if (a.signature === b.signature) return 'exact'

  for (const family of MODIFIER_FAMILIES) {
    const aReq = getFamilyRequirement(a.modifiers, family)
    const bReq = getFamilyRequirement(b.modifiers, family)
    if (isFamilyForbidden(a.negatedModifiers, family) && bReq !== 'none') return null
    if (isFamilyForbidden(b.negatedModifiers, family) && aReq !== 'none') return null
  }

  if (isModifierSubset(a, b) || isModifierSubset(b, a)) {
    return 'potential'
  }
  return null
}

/**
 * 生成面向展示的按键标签（包含修饰键、否定修饰约束与主键）
 */
export function formatBindingKeyLabel(
  binding: Pick<HotkeyBinding, 'keys' | 'modifiers' | 'negatedModifiers' | 'mainKey'>
): string {
  const parts: string[] = []
  if (binding.negatedModifiers.length > 0) {
    parts.push(...binding.negatedModifiers)
  }
  if (binding.keys.length > 0) {
    parts.push(...binding.keys)
  } else if (binding.mainKey) {
    parts.push(...binding.modifiers, binding.mainKey)
  }
  return parts.join(' + ')
}

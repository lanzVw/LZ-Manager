import { describe, it, expect } from 'vitest'
import {
  classifyHotkeyConflict,
  parseIniHotkeyBindings,
  parseIniHotkeys
} from '../src/core/hotkey-parser'

describe('hotkey-parser.parseIniHotkeyBindings', () => {
  it('同一 section 内多条 key = 行全部保留并记录行号与元数据', () => {
    const ini = [
      '[KeySwap]',
      '; 切换武器',
      'type = cycle',
      '$weapon = 0, 1',
      'key = F10',
      'key = Ctrl+H'
    ].join('\n')

    const bindings = parseIniHotkeyBindings(ini)
    expect(bindings).toHaveLength(2)
    expect(bindings[0]).toMatchObject({
      section: 'KeySwap',
      description: '切换武器',
      type: 'cycle',
      variable: 'weapon',
      allowedValues: ['0', '1'],
      line: 5,
      keys: ['F10'],
      modifiers: [],
      negatedModifiers: [],
      mainKey: 'f10',
      signature: 'f10'
    })
    expect(bindings[1]).toMatchObject({
      section: 'KeySwap',
      line: 6,
      keys: ['Ctrl', 'H'],
      modifiers: ['ctrl'],
      negatedModifiers: [],
      mainKey: 'h',
      signature: 'ctrl+h'
    })

    // 展示层包装仍只按 section 保留一条
    const displayHotkeys = parseIniHotkeys(ini)
    expect(displayHotkeys).toHaveLength(1)
    expect(displayHotkeys[0].keys).toEqual(['Ctrl', 'H'])
  })

  it('归一化修饰键别名、左右区分与 VK_* / 鼠标 / 手柄按键', () => {
    const ini = [
      '[Key1]',
      'key = control h',
      '[Key2]',
      'key = VK_LCONTROL H',
      '[Key3]',
      'key = VK_RCONTROL H',
      '[Key4]',
      'key = VK_LSHIFT VK_RMENU VK_LWIN VK_F10',
      '[Key5]',
      'key = VK_LBUTTON',
      '[Key6]',
      'key = 0xC8'
    ].join('\n')

    const bindings = parseIniHotkeyBindings(ini)
    expect(bindings.map((b) => b.signature)).toEqual([
      'ctrl+h',
      'lctrl+h',
      'rctrl+h',
      'lshift+lwin+ralt+f10',
      'mouse-left',
      '0xc8'
    ])
    expect(bindings[4].keys).toEqual(['鼠标左键'])
    expect(bindings[5].keys).toEqual(['🎮 A'])
  })

  it('保留 no_ctrl / no_alt / no_shift / no_modifiers 否定修饰约束', () => {
    const ini = [
      '[KeyA]',
      'key = no_ctrl no_alt VK_F10',
      '[KeyB]',
      'key = no_modifiers h',
      '[KeyC]',
      'key = no_modifiers'
    ].join('\n')

    const bindings = parseIniHotkeyBindings(ini)
    expect(bindings).toHaveLength(2)
    expect(bindings[0]).toMatchObject({
      modifiers: [],
      negatedModifiers: ['no_alt', 'no_ctrl'],
      mainKey: 'f10',
      keys: ['F10'],
      signature: 'no_alt+no_ctrl+f10'
    })
    expect(bindings[1]).toMatchObject({
      modifiers: [],
      negatedModifiers: ['no_modifiers'],
      mainKey: 'h',
      keys: ['H'],
      signature: 'no_modifiers+h'
    })
  })

  it('修饰键顺序、大小写、分隔符与别名不同时仍产出稳定签名', () => {
    const a = parseIniHotkeyBindings('[K]\nkey = shift + VK_CONTROL + h')[0]
    const b = parseIniHotkeyBindings('[K]\nkey = ctrl, Shift, H')[0]
    const c = parseIniHotkeyBindings('[K]\nkey = no_alt no_ctrl f10')[0]
    const d = parseIniHotkeyBindings('[K]\nkey = no_ctrl+NO_ALT+VK_F10')[0]

    expect(a.signature).toBe('ctrl+shift+h')
    expect(b.signature).toBe('ctrl+shift+h')
    expect(c.signature).toBe('no_alt+no_ctrl+f10')
    expect(d.signature).toBe('no_alt+no_ctrl+f10')
  })
})

describe('hotkey-parser.classifyHotkeyConflict', () => {
  const parseOne = (keyExpr: string) => parseIniHotkeyBindings(`[K]\nkey = ${keyExpr}`)[0]

  it('完全一致的按键返回 exact', () => {
    expect(classifyHotkeyConflict(parseOne('ctrl+h'), parseOne('VK_CONTROL H'))).toBe('exact')
    expect(classifyHotkeyConflict(parseOne('no_ctrl f10'), parseOne('no_ctrl VK_F10'))).toBe('exact')
  })

  it('ctrl 与 lctrl、无修饰与有修饰返回 potential', () => {
    expect(classifyHotkeyConflict(parseOne('ctrl+h'), parseOne('VK_LCONTROL+h'))).toBe('potential')
    expect(classifyHotkeyConflict(parseOne('h'), parseOne('ctrl+h'))).toBe('potential')
    expect(classifyHotkeyConflict(parseOne('ctrl+h'), parseOne('ctrl+shift+h'))).toBe('potential')
    expect(classifyHotkeyConflict(parseOne('no_ctrl+h'), parseOne('h'))).toBe('potential')
  })

  it('lctrl vs rctrl、ctrl+h vs alt+h、no_ctrl+h vs ctrl+h 不判冲突', () => {
    expect(classifyHotkeyConflict(parseOne('VK_LCONTROL+h'), parseOne('VK_RCONTROL+h'))).toBeNull()
    expect(classifyHotkeyConflict(parseOne('ctrl+h'), parseOne('alt+h'))).toBeNull()
    expect(classifyHotkeyConflict(parseOne('no_ctrl+h'), parseOne('ctrl+h'))).toBeNull()
    expect(classifyHotkeyConflict(parseOne('no_modifiers+h'), parseOne('ctrl+h'))).toBeNull()
  })
})

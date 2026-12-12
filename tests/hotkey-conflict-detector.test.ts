import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import path from 'path'
import os from 'os'
import iconv from 'iconv-lite'
import { HotkeyConflictDetector } from '../src/core/hotkey-conflict-detector'

let tmpDir = ''

function writeFile(filePath: string, content: Buffer | string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content)
}

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-hotkey-conflict-'))
})

afterAll(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  } catch {
    // 忽略临时目录清理错误
  }
})

describe('HotkeyConflictDetector', () => {
  it('检测同角色跨 Mod 与跨角色同键 exact 冲突', async () => {
    const root = path.join(tmpDir, 'cross-mod-and-char')
    writeFile(path.join(root, '雅', 'ModA', 'mod.ini'), '[KeyToggle]\nkey = ctrl + h\n')
    writeFile(path.join(root, '安比', 'ModB', 'sub', 'sub.ini'), '[KeyDress]\nkey = VK_CONTROL H\n')

    const detector = new HotkeyConflictDetector(root)
    const report = await detector.detectAll()

    expect(report.enabledModCount).toBe(2)
    expect(report.scannedIniCount).toBe(2)
    expect(report.groups).toHaveLength(1)
    expect(report.groups[0].severity).toBe('exact')
    expect(report.groups[0].bindings).toHaveLength(2)
    expect(report.groups[0].bindings.map((b) => b.characterName)).toEqual(['安比', '雅'])
  })

  it('忽略 DISABLED_、隐藏目录、备份文件及 .lz_images', async () => {
    const root = path.join(tmpDir, 'ignore-disabled-and-backups')
    writeFile(path.join(root, '雅', 'ModA', 'a.ini'), '[KeyA]\nkey = F10\n')
    writeFile(path.join(root, '雅', 'DISABLED_ModB', 'b.ini'), '[KeyB]\nkey = F10\n')
    writeFile(path.join(root, '雅', '.hiddenMod', 'c.ini'), '[KeyC]\nkey = F10\n')
    writeFile(path.join(root, '雅', 'ModA', '.lz_images', 'd.ini'), '[KeyD]\nkey = F10\n')
    writeFile(path.join(root, '雅', 'ModA', 'a.ini.qaqm-inibak-20260101-120000'), '[KeyE]\nkey = F10\n')
    writeFile(path.join(root, '雅', 'ModA', 'a.ini.qaqm-persistbak'), '[KeyF]\nkey = F10\n')
    writeFile(path.join(root, '雅', 'ModA', 'a.ini.lz-inibak-20260101-120000'), '[KeyH]\nkey = F10\n')
    writeFile(path.join(root, '雅', 'ModA', 'a.ini.lz-persistbak'), '[KeyI]\nkey = F10\n')
    writeFile(path.join(root, '.git', 'ModG', 'g.ini'), '[KeyG]\nkey = F10\n')

    const detector = new HotkeyConflictDetector(root)
    const report = await detector.detectAll()

    expect(report.enabledModCount).toBe(1)
    expect(report.scannedIniCount).toBe(1)
    expect(report.groups).toHaveLength(0)
  })

  it('同 Mod 内多文件或多 section 重复绑定不报冲突', async () => {
    const root = path.join(tmpDir, 'same-mod-duplicate')
    writeFile(path.join(root, '雅', 'ModA', 'a.ini'), '[Key1]\nkey = F10\n[Key2]\nkey = F10\n')
    writeFile(path.join(root, '雅', 'ModA', 'b.ini'), '[Key3]\nkey = F10\n')

    const detector = new HotkeyConflictDetector(root)
    const report = await detector.detectAll()

    expect(report.enabledModCount).toBe(1)
    expect(report.groups).toHaveLength(0)
  })

  it('正确区分 potential（ctrl+h vs lctrl+h）与互不冲突（lctrl+h vs rctrl+h / no_ctrl+h vs ctrl+h）', async () => {
    const root = path.join(tmpDir, 'modifiers-matrix')
    writeFile(path.join(root, '雅', 'ModCtrl', 'a.ini'), '[KeyA]\nkey = ctrl+h\n')
    writeFile(path.join(root, '雅', 'ModLCtrl', 'b.ini'), '[KeyB]\nkey = VK_LCONTROL+h\n')
    writeFile(path.join(root, '雅', 'ModRCtrl', 'c.ini'), '[KeyC]\nkey = VK_RCONTROL+h\n')
    writeFile(path.join(root, '雅', 'ModNoCtrl', 'd.ini'), '[KeyD]\nkey = no_ctrl+h\n')

    const detector = new HotkeyConflictDetector(root)
    const report = await detector.detectAll()

    // 应只有两条 potential：ctrl+h vs lctrl+h、ctrl+h vs rctrl+h；
    // lctrl+h vs rctrl+h 与 no_ctrl+h vs ctrl+h 均不应出现
    expect(report.groups).toHaveLength(2)
    expect(report.groups.every((g) => g.severity === 'potential')).toBe(true)

    const sigPairs = report.groups.map((g) =>
      Array.from(new Set(g.bindings.map((b) => b.signature))).sort().join('|')
    )
    expect(sigPairs).toContain('ctrl+h|lctrl+h')
    expect(sigPairs).toContain('ctrl+h|rctrl+h')
    expect(sigPairs).not.toContain('lctrl+h|rctrl+h')
    expect(report.groups.some((g) => g.bindings.some((b) => b.modName === 'ModNoCtrl'))).toBe(false)
  })

  it('支持 UTF-16LE 与 GBK 编码 INI 以及单 section 内多条 key = 行', async () => {
    const root = path.join(tmpDir, 'encodings-and-multikey')
    const utf16Content = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      iconv.encode('[KeyMulti]\n; 中文描述\nkey = F9\nkey = Alt+K\n', 'utf16-le')
    ])
    const gbkContent = iconv.encode('[KeySwap]\n; 切换发型\nkey = alt + k\n', 'gbk')

    writeFile(path.join(root, '雅', 'ModUtf16', 'a.ini'), utf16Content)
    writeFile(path.join(root, '安比', 'ModGbk', 'b.ini'), gbkContent)

    const detector = new HotkeyConflictDetector(root)
    const report = await detector.detectAll()

    expect(report.enabledModCount).toBe(2)
    expect(report.groups).toHaveLength(1)
    expect(report.groups[0].severity).toBe('exact')
    expect(report.groups[0].bindings.map((b) => b.line).sort()).toEqual([3, 4])
  })

  it('防止符号链接 / Junction 目录死循环', async () => {
    const root = path.join(tmpDir, 'symlink-loop')
    const modDir = path.join(root, '雅', 'ModA')
    const subDir = path.join(modDir, 'sub')
    writeFile(path.join(modDir, 'a.ini'), '[KeyA]\nkey = F8\n')
    fs.mkdirSync(subDir, { recursive: true })
    try {
      fs.symlinkSync(modDir, path.join(subDir, 'loop'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      // 无权限创建符号链接时跳过构造，仍验证常规扫描不出错
    }

    const detector = new HotkeyConflictDetector(root)
    const report = await detector.detectAll()
    expect(report.enabledModCount).toBe(1)
    expect(report.scannedIniCount).toBe(1)
  })

  it('detectForCharacter 与 listCharacterHotkeys 按角色及 all 聚合输出', async () => {
    const root = path.join(tmpDir, 'character-scope')
    writeFile(path.join(root, '雅', 'ModA', 'a.ini'), '[KeyHair]\nkey = Ctrl+H\n')
    writeFile(path.join(root, '雅', 'ModB', 'b.ini'), '[KeyDress]\nkey = Ctrl+H\n')
    writeFile(path.join(root, '雅', 'DISABLED_ModC', 'c.ini'), '[KeyOff]\nkey = J\n')
    writeFile(path.join(root, '安比', 'ModD', 'd.ini'), '[KeyWeapon]\nkey = Ctrl+H\n')

    const detector = new HotkeyConflictDetector(root)

    const charReport = await detector.detectForCharacter('雅')
    expect(charReport.enabledModCount).toBe(2)
    expect(charReport.groups).toHaveLength(1)
    expect(charReport.groups[0].bindings.every((b) => b.characterName === '雅')).toBe(true)

    const charHotkeys = await detector.listCharacterHotkeys('雅')
    expect(charHotkeys.characterName).toBe('雅')
    expect(charHotkeys.enabledModCount).toBe(2)
    expect(charHotkeys.totalHotkeyCount).toBe(2)
    expect(charHotkeys.mods.map((m) => m.modName).sort()).toEqual(['ModA', 'ModB'])

    const allHotkeys = await detector.listCharacterHotkeys('all')
    expect(allHotkeys.characterName).toBe('all')
    expect(allHotkeys.enabledModCount).toBe(3)
    expect(allHotkeys.totalHotkeyCount).toBe(3)
    expect(allHotkeys.mods.map((m) => m.modName).sort()).toEqual(['ModA', 'ModB', 'ModD'])
  })
})

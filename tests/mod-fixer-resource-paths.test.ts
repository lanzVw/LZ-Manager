import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { resolveKeyHelperPath } from '../src/core/game-launcher'
import {
  FIX_EXE_BY_GAME,
  ModFixer,
  resolveWuwaHiyukiFixerPath,
  shouldPreBackupBeforeFix
} from '../src/core/mod-fixer'

describe('LZ/QAQ 资源名兼容', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-resource-paths-'))
  })

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch (_) {}
  })

  function touch(relativePath: string): string {
    const filePath = path.join(tmpDir, relativePath)
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, 'dummy')
    return filePath
  }

  it('按键辅助程序优先使用 LzKeyHelper.exe，缺失时回退旧名', () => {
    const oldHelper = touch('QaqmKeyHelper.exe')
    expect(resolveKeyHelperPath(tmpDir)).toBe(oldHelper)

    const newHelper = touch('LzKeyHelper.exe')
    expect(resolveKeyHelperPath(tmpDir)).toBe(newHelper)

    fs.rmSync(newHelper)
    fs.rmSync(oldHelper)
    expect(resolveKeyHelperPath(tmpDir)).toBeNull()
  })

  it('ZZZ 修复器优先使用 LZ 名，缺失时回退 QAQ 名', () => {
    const fixer = new ModFixer({ userDataPath: path.join(tmpDir, 'user'), resourcesPath: tmpDir })
    const newFixer = touch(path.join('fix', '绝区零', 'LZ_ZZZ_3.0_FixTool.exe'))
    const oldFixer = touch(path.join('fix', '绝区零', 'QAQ_ZZZ_3.0_FixTool.exe'))

    expect(fixer.resolveFixExePath('zzz')).toBe(newFixer)
    expect(FIX_EXE_BY_GAME.zzz).toContain('LZ_ZZZ_3.0_FixTool.exe')

    fs.rmSync(newFixer)
    expect(fixer.resolveFixExePath('zzz')).toBe(oldFixer)
  })

  it('子目录扫描也优先 LZ 名并识别 QAQ 旧名前缀', () => {
    const fixer = new ModFixer({ userDataPath: path.join(tmpDir, 'user'), resourcesPath: tmpDir })
    const generic = touch(path.join('fix', '绝区零', 'custom.exe'))
    expect(fixer.resolveFixExePath('zzz')).toBe(generic)

    const oldNamed = touch(path.join('fix', '绝区零', 'QAQ_ZZZ_3.0_FixTool_backup.exe'))
    expect(fixer.resolveFixExePath('zzz')).toBe(oldNamed)

    const newNamed = touch(path.join('fix', '绝区零', 'LZ_ZZZ_3.0_FixTool_backup.exe'))
    expect(fixer.resolveFixExePath('zzz')).toBe(newNamed)
  })

  it('绯雪独立修复器优先使用 LZ 名，缺失时回退 QAQ 名', () => {
    const oldFixer = touch(path.join('fix', 'wuwa', 'standalone', 'QAQ_Wuwa_Hiyuki_3.5_FixTool.exe'))
    expect(resolveWuwaHiyukiFixerPath(tmpDir)).toBe(oldFixer)

    const newFixer = touch(path.join('fix', 'wuwa', 'standalone', 'LZ_Wuwa_Hiyuki_3.5_FixTool.exe'))
    expect(resolveWuwaHiyukiFixerPath(tmpDir)).toBe(newFixer)
  })

  it('新旧 ZZZ 修复器名都跳过预备份', () => {
    expect(shouldPreBackupBeforeFix('LZ_ZZZ_3.0_FixTool.exe')).toBe(false)
    expect(shouldPreBackupBeforeFix('QAQ_ZZZ_3.0_FixTool.exe')).toBe(false)
    expect(shouldPreBackupBeforeFix('OtherFixTool.exe')).toBe(true)
  })
})

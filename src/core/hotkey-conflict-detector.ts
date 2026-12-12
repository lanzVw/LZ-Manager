import fs from 'fs'
import path from 'path'
import { readTextAuto } from './text-encoding'
import {
  classifyHotkeyConflict,
  formatBindingKeyLabel,
  parseIniHotkeyBindings,
  parseIniHotkeys
} from './hotkey-parser'
import type {
  CharacterHotkeyReference,
  CharacterModHotkeyGroup,
  HotkeyConflictBinding,
  HotkeyConflictGroup,
  HotkeyConflictReport,
  ParsedHotkey
} from './types'

const IGNORED_DIR_NAMES = new Set(['System Volume Information', '.lz_images', '.lz_previews'])

export class HotkeyConflictDetector {
  private modFolderPath: string

  constructor(modFolderPath: string = '') {
    this.modFolderPath = modFolderPath
  }

  public setModFolderPath(p: string): void {
    this.modFolderPath = p
  }

  /**
   * 扫描当前游戏下全部已启用 Mod 的跨 Mod 热键冲突（跨角色）
   */
  public async detectAll(): Promise<HotkeyConflictReport> {
    return this.scanCharacters(this.enumerateCharacterNames())
  }

  /**
   * 扫描指定角色下已启用 Mod 的热键冲突
   */
  public async detectForCharacter(characterName: string): Promise<HotkeyConflictReport> {
    const safeName = this.resolveCharacterDirName(characterName)
    if (!safeName) {
      return {
        scannedAt: Date.now(),
        enabledModCount: 0,
        scannedIniCount: 0,
        groups: [],
        warnings: []
      }
    }
    return this.scanCharacters([safeName])
  }

  /**
   * 聚合指定角色（或 'all'/'全部'/空 表示全部）下所有已启用 Mod 的热键速查清单
   */
  public async listCharacterHotkeys(characterName?: string): Promise<CharacterHotkeyReference> {
    const raw = typeof characterName === 'string' ? characterName.trim() : ''
    const isAll = !raw || raw === 'all' || raw === '全部'
    const targetLabel = isAll ? 'all' : raw
    const warnings: string[] = []
    const mods: CharacterModHotkeyGroup[] = []
    let enabledModCount = 0
    let totalHotkeyCount = 0

    if (!this.modFolderPath || !fs.existsSync(this.modFolderPath)) {
      return {
        characterName: targetLabel,
        scannedAt: Date.now(),
        enabledModCount: 0,
        totalHotkeyCount: 0,
        mods: [],
        warnings
      }
    }

    const charNames = isAll
      ? this.enumerateCharacterNames()
      : (() => {
          const resolved = this.resolveCharacterDirName(raw)
          return resolved ? [resolved] : []
        })()

    for (const charName of charNames) {
      const charDir = path.join(this.modFolderPath, charName)
      const enabledMods = this.enumerateEnabledMods(charDir, warnings)

      for (const modEntry of enabledMods) {
        enabledModCount++
        await this.yieldToLoop()

        const iniFiles = this.findIniFiles(modEntry.fullPath, warnings)
        const allHotkeys: ParsedHotkey[] = []

        for (const iniPath of iniFiles) {
          try {
            const { content } = readTextAuto(iniPath)
            const parsed = parseIniHotkeys(content)
            allHotkeys.push(...parsed)
          } catch (err: any) {
            warnings.push(`${iniPath}: ${err?.message || String(err)}`)
          }
        }

        const seen = new Set<string>()
        const uniqueHotkeys = allHotkeys.filter((item) => {
          const sig = `${item.name}-${item.keys.join('+')}`
          if (seen.has(sig)) return false
          seen.add(sig)
          return true
        })

        if (uniqueHotkeys.length > 0) {
          this.applyModMetadataTranslations(modEntry.fullPath, uniqueHotkeys)
          totalHotkeyCount += uniqueHotkeys.length
          mods.push({
            characterName: charName,
            modName: modEntry.name,
            modFullPath: modEntry.fullPath,
            hotkeys: uniqueHotkeys
          })
        }
      }
    }

    mods.sort((a, b) => {
      const charDiff = a.characterName.localeCompare(b.characterName, 'zh-Hans-CN')
      if (charDiff !== 0) return charDiff
      return a.modName.localeCompare(b.modName, 'zh-Hans-CN')
    })

    return {
      characterName: targetLabel,
      scannedAt: Date.now(),
      enabledModCount,
      totalHotkeyCount,
      mods,
      warnings
    }
  }

  private async scanCharacters(charNames: string[]): Promise<HotkeyConflictReport> {
    const warnings: string[] = []
    const allBindings: HotkeyConflictBinding[] = []
    let enabledModCount = 0
    let scannedIniCount = 0

    if (!this.modFolderPath || !fs.existsSync(this.modFolderPath) || charNames.length === 0) {
      return {
        scannedAt: Date.now(),
        enabledModCount: 0,
        scannedIniCount: 0,
        groups: [],
        warnings
      }
    }

    for (const charName of charNames) {
      const charDir = path.join(this.modFolderPath, charName)
      const enabledMods = this.enumerateEnabledMods(charDir, warnings)

      for (const modEntry of enabledMods) {
        enabledModCount++
        await this.yieldToLoop()

        const iniFiles = this.findIniFiles(modEntry.fullPath, warnings)
        for (const iniPath of iniFiles) {
          scannedIniCount++
          try {
            const { content } = readTextAuto(iniPath)
            const bindings = parseIniHotkeyBindings(content)
            const relIni = path.relative(modEntry.fullPath, iniPath) || path.basename(iniPath)

            for (const b of bindings) {
              allBindings.push({
                characterName: charName,
                modName: modEntry.name,
                modFullPath: modEntry.fullPath,
                iniFile: relIni,
                line: b.line,
                section: b.section || 'global',
                keys: b.keys,
                modifiers: b.modifiers,
                negatedModifiers: b.negatedModifiers,
                mainKey: b.mainKey,
                signature: b.signature
              })
            }
          } catch (err: any) {
            warnings.push(`${iniPath}: ${err?.message || String(err)}`)
          }
        }
      }
    }

    const groups = this.buildConflictGroups(allBindings)

    return {
      scannedAt: Date.now(),
      enabledModCount,
      scannedIniCount,
      groups,
      warnings
    }
  }

  private buildConflictGroups(allBindings: HotkeyConflictBinding[]): HotkeyConflictGroup[] {
    const groups: HotkeyConflictGroup[] = []

    // 先按主键分桶，再在同主键内分 exact 与 potential 两层判定
    const byMainKey = new Map<string, HotkeyConflictBinding[]>()
    for (const b of allBindings) {
      if (!b.mainKey) continue
      const bucket = byMainKey.get(b.mainKey)
      if (bucket) {
        bucket.push(b)
      } else {
        byMainKey.set(b.mainKey, [b])
      }
    }

    for (const bucket of byMainKey.values()) {
      const bySignature = new Map<string, HotkeyConflictBinding[]>()
      for (const b of bucket) {
        const list = bySignature.get(b.signature)
        if (list) {
          list.push(b)
        } else {
          bySignature.set(b.signature, [b])
        }
      }

      // 1. exact 冲突：完全相同签名的跨 Mod 绑定
      for (const bindings of bySignature.values()) {
        const modSet = new Set(bindings.map((b) => b.modFullPath))
        if (modSet.size >= 2) {
          groups.push({
            keyLabel: formatBindingKeyLabel(bindings[0]),
            severity: 'exact',
            bindings: this.sortBindings(bindings)
          })
        }
      }

      // 2. potential 冲突：同主键下不同签名之间存在修饰键包含关系且互不禁止
      const signatures = Array.from(bySignature.keys()).sort()
      for (let i = 0; i < signatures.length; i++) {
        for (let j = i + 1; j < signatures.length; j++) {
          const listA = bySignature.get(signatures[i])!
          const listB = bySignature.get(signatures[j])!
          const severity = classifyHotkeyConflict(listA[0], listB[0])
          if (severity !== 'potential') continue

          const modsA = new Set(listA.map((b) => b.modFullPath))
          const modsB = new Set(listB.map((b) => b.modFullPath))

          // 过滤出确实存在跨 Mod 对手的绑定，避免同 Mod 内部重复误入
          const activeA = listA.filter((b) => {
            for (const m of modsB) {
              if (m !== b.modFullPath) return true
            }
            return false
          })
          const activeB = listB.filter((b) => {
            for (const m of modsA) {
              if (m !== b.modFullPath) return true
            }
            return false
          })

          if (activeA.length === 0 || activeB.length === 0) continue

          const combined = [...activeA, ...activeB]
          const distinctMods = new Set(combined.map((b) => b.modFullPath))
          if (distinctMods.size < 2) continue

          const labelA = formatBindingKeyLabel(listA[0])
          const labelB = formatBindingKeyLabel(listB[0])
          groups.push({
            keyLabel: labelA === labelB ? labelA : `${labelA} / ${labelB}`,
            severity: 'potential',
            bindings: this.sortBindings(combined)
          })
        }
      }
    }

    groups.sort((a, b) => {
      if (a.severity !== b.severity) {
        return a.severity === 'exact' ? -1 : 1
      }
      const modCountA = new Set(a.bindings.map((item) => item.modFullPath)).size
      const modCountB = new Set(b.bindings.map((item) => item.modFullPath)).size
      if (modCountB !== modCountA) return modCountB - modCountA
      return a.keyLabel.localeCompare(b.keyLabel)
    })

    return groups
  }

  private sortBindings(bindings: HotkeyConflictBinding[]): HotkeyConflictBinding[] {
    return [...bindings].sort((a, b) => {
      const cDiff = a.characterName.localeCompare(b.characterName, 'zh-Hans-CN')
      if (cDiff !== 0) return cDiff
      const mDiff = a.modName.localeCompare(b.modName, 'zh-Hans-CN')
      if (mDiff !== 0) return mDiff
      const fDiff = a.iniFile.localeCompare(b.iniFile)
      if (fDiff !== 0) return fDiff
      return a.line - b.line
    })
  }

  private resolveCharacterDirName(characterName: string): string | null {
    if (!this.modFolderPath || !characterName) return null
    const clean = characterName.trim()
    if (!clean || clean.startsWith('.') || clean === 'System Volume Information') return null
    const root = path.resolve(this.modFolderPath)
    const target = path.resolve(root, clean)
    const rel = path.relative(root, target)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
      return null
    }
    try {
      const stat = fs.lstatSync(target)
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null
      return path.basename(target)
    } catch {
      return null
    }
  }

  private enumerateCharacterNames(): string[] {
    if (!this.modFolderPath || !fs.existsSync(this.modFolderPath)) return []
    const names: string[] = []
    try {
      const entries = fs.readdirSync(this.modFolderPath, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue
        if (entry.name.startsWith('.') || entry.name === 'System Volume Information') continue
        names.push(entry.name)
      }
    } catch (err) {
      console.error('[hotkey-conflict-detector] Failed to read mod root:', err)
    }
    return names
  }

  private enumerateEnabledMods(
    charDir: string,
    warnings: string[]
  ): Array<{ name: string; fullPath: string }> {
    const result: Array<{ name: string; fullPath: string }> = []
    if (!fs.existsSync(charDir)) return result
    try {
      const entries = fs.readdirSync(charDir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue
        if (entry.name.startsWith('.') || entry.name.startsWith('DISABLED_')) continue
        if (IGNORED_DIR_NAMES.has(entry.name)) continue
        result.push({
          name: entry.name,
          fullPath: path.join(charDir, entry.name)
        })
      }
    } catch (err: any) {
      warnings.push(`${charDir}: ${err?.message || String(err)}`)
    }
    return result
  }

  private findIniFiles(modDir: string, warnings: string[]): string[] {
    const result: string[] = []
    const visitedDirs = new Set<string>()

    const walk = (dir: string) => {
      let realDir = dir
      try {
        realDir = fs.realpathSync.native(dir)
      } catch {
        realDir = path.resolve(dir)
      }
      const visitKey = process.platform === 'win32' ? realDir.toLowerCase() : realDir
      if (visitedDirs.has(visitKey)) return
      visitedDirs.add(visitKey)

      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch (err: any) {
        warnings.push(`${dir}: ${err?.message || String(err)}`)
        return
      }

      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        const fullPath = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name.startsWith('.') || IGNORED_DIR_NAMES.has(entry.name)) continue
          walk(fullPath)
        } else if (entry.isFile()) {
          const lower = entry.name.toLowerCase()
          if (
            lower.endsWith('.ini') &&
            !lower.includes('.qaqm-inibak-') &&
            !lower.includes('.lz-inibak-') &&
            !lower.endsWith('.qaqm-persistbak') &&
            !lower.endsWith('.lz-persistbak')
          ) {
            result.push(fullPath)
          }
        }
      }
    }

    walk(modDir)
    return result
  }

  private applyModMetadataTranslations(modDir: string, hotkeys: ParsedHotkey[]): void {
    try {
      const metaPath = path.join(modDir, 'mod.json')
      if (!fs.existsSync(metaPath)) return
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
      const hTrans = meta?.hotkeyTranslations || {}
      const vAliases = meta?.variableAliases || {}
      for (const h of hotkeys) {
        if (hTrans[h.name]) h.chineseName = hTrans[h.name]
        if (h.variable && vAliases[h.variable]) h.chineseName = vAliases[h.variable]
        if (h.description && hTrans[h.description]) h.chineseDescription = hTrans[h.description]
      }
    } catch {
      // 元数据损坏或不存在时保留解析器默认翻译即可
    }
  }

  private yieldToLoop(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve))
  }
}

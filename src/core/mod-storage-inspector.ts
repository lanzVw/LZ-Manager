import fs from 'fs'
import path from 'path'
import type {
  ModStorageCharacterTotal,
  ModStorageDuplicateGroup,
  ModStorageEntry,
  ModStorageLongPathLevel,
  ModStorageReport
} from './types'

export const LONG_PATH_WARNING_THRESHOLD = 240
export const LONG_PATH_ERROR_THRESHOLD = 259

export function classifyPathLength(length: number): ModStorageLongPathLevel {
  if (length >= LONG_PATH_ERROR_THRESHOLD) return 'error'
  if (length >= LONG_PATH_WARNING_THRESHOLD) return 'warning'
  return 'none'
}

export class ModStorageInspector {
  private modFolderPath: string

  constructor(modFolderPath: string = '') {
    this.modFolderPath = modFolderPath
  }

  public setModFolderPath(p: string): void {
    this.modFolderPath = p
  }

  public async inspectAll(): Promise<ModStorageReport> {
    const warnings: string[] = []
    const mods: ModStorageEntry[] = []
    const modRoot = this.modFolderPath ? path.resolve(this.modFolderPath) : ''

    if (!modRoot || !fs.existsSync(modRoot)) {
      return {
        scannedAt: Date.now(),
        modRoot: this.modFolderPath || '',
        totalSize: 0,
        totalFiles: 0,
        modCount: 0,
        enabledModCount: 0,
        characterTotals: [],
        mods: [],
        duplicateGroups: [],
        emptyShells: [],
        longPaths: [],
        warnings
      }
    }

    let charDirs: fs.Dirent[]
    try {
      charDirs = fs.readdirSync(modRoot, { withFileTypes: true })
    } catch (err: any) {
      warnings.push(`${modRoot}: ${err?.message || String(err)}`)
      return {
        scannedAt: Date.now(),
        modRoot,
        totalSize: 0,
        totalFiles: 0,
        modCount: 0,
        enabledModCount: 0,
        characterTotals: [],
        mods: [],
        duplicateGroups: [],
        emptyShells: [],
        longPaths: [],
        warnings
      }
    }

    const characterStats = new Map<string, { modCount: number; sizeBytes: number }>()

    for (const charEntry of charDirs) {
      if (charEntry.isSymbolicLink() || !charEntry.isDirectory()) continue
      if (charEntry.name.startsWith('.') || charEntry.name === 'System Volume Information') continue

      const charName = charEntry.name
      const charDir = path.join(modRoot, charName)
      if (!this.isInsideRoot(modRoot, charDir)) continue

      let modDirs: fs.Dirent[]
      try {
        modDirs = fs.readdirSync(charDir, { withFileTypes: true })
      } catch (err: any) {
        warnings.push(`${charDir}: ${err?.message || String(err)}`)
        continue
      }

      for (const modEntry of modDirs) {
        if (modEntry.isSymbolicLink() || !modEntry.isDirectory()) continue
        if (modEntry.name.startsWith('.') || modEntry.name === 'System Volume Information') continue

        const folderName = modEntry.name
        const modDir = path.join(charDir, folderName)
        if (!this.isInsideRoot(modRoot, modDir)) continue

        const enabled = !folderName.startsWith('DISABLED_')
        let modName = folderName
        while (modName.startsWith('DISABLED_')) {
          modName = modName.substring('DISABLED_'.length)
        }
        if (!modName) modName = folderName

        const meta = this.readModMeta(modDir, warnings)
        const stats = this.scanModDirectory(modRoot, modDir, warnings)
        const isBaseMod = meta.explicitBaseMod || this.hasShaderCacheIni(modDir)
        const longPathLevel = classifyPathLength(stats.maxPathLength)

        const entry: ModStorageEntry = {
          characterName: charName,
          modName,
          folderName,
          fullPath: modDir,
          enabled,
          sizeBytes: stats.sizeBytes,
          fileCount: stats.fileCount,
          iniCount: stats.iniCount,
          maxPathLength: stats.maxPathLength,
          longestPath: stats.longestPath,
          modId: meta.modId,
          isBaseMod,
          flags: {
            duplicate: false,
            emptyShell: stats.iniCount === 0 && !isBaseMod,
            longPath: longPathLevel
          }
        }

        mods.push(entry)
        const prevChar = characterStats.get(charName) || { modCount: 0, sizeBytes: 0 }
        prevChar.modCount += 1
        prevChar.sizeBytes += stats.sizeBytes
        characterStats.set(charName, prevChar)

        await this.yieldToLoop()
      }
    }

    // 仅基于有效 modId 判重；无 modId 的本地 Mod 不按名称强行判重
    const byModId = new Map<number, ModStorageEntry[]>()
    for (const entry of mods) {
      if (typeof entry.modId === 'number' && Number.isInteger(entry.modId) && entry.modId > 0) {
        const list = byModId.get(entry.modId)
        if (list) {
          list.push(entry)
        } else {
          byModId.set(entry.modId, [entry])
        }
      }
    }

    const duplicateGroups: ModStorageDuplicateGroup[] = []
    for (const [modId, entries] of byModId.entries()) {
      if (entries.length >= 2) {
        for (const e of entries) {
          e.flags.duplicate = true
        }
        duplicateGroups.push({
          modId,
          entries: [...entries].sort((a, b) => b.sizeBytes - a.sizeBytes)
        })
      }
    }

    duplicateGroups.sort((a, b) => {
      const sumA = a.entries.reduce((acc, item) => acc + item.sizeBytes, 0)
      const sumB = b.entries.reduce((acc, item) => acc + item.sizeBytes, 0)
      if (sumB !== sumA) return sumB - sumA
      return a.modId - b.modId
    })

    mods.sort((a, b) => {
      if (b.sizeBytes !== a.sizeBytes) return b.sizeBytes - a.sizeBytes
      const charDiff = a.characterName.localeCompare(b.characterName, 'zh-Hans-CN')
      if (charDiff !== 0) return charDiff
      return a.modName.localeCompare(b.modName, 'zh-Hans-CN')
    })

    const characterTotals: ModStorageCharacterTotal[] = Array.from(characterStats.entries())
      .map(([characterName, stat]) => ({
        characterName,
        modCount: stat.modCount,
        sizeBytes: stat.sizeBytes
      }))
      .sort((a, b) => {
        if (b.sizeBytes !== a.sizeBytes) return b.sizeBytes - a.sizeBytes
        return a.characterName.localeCompare(b.characterName, 'zh-Hans-CN')
      })

    const emptyShells = mods.filter((m) => m.flags.emptyShell)
    const longPaths = mods
      .filter((m) => m.flags.longPath !== 'none')
      .sort((a, b) => b.maxPathLength - a.maxPathLength)

    let totalSize = 0
    let totalFiles = 0
    let enabledModCount = 0
    for (const m of mods) {
      totalSize += m.sizeBytes
      totalFiles += m.fileCount
      if (m.enabled) enabledModCount++
    }

    return {
      scannedAt: Date.now(),
      modRoot,
      totalSize,
      totalFiles,
      modCount: mods.length,
      enabledModCount,
      characterTotals,
      mods,
      duplicateGroups,
      emptyShells,
      longPaths,
      warnings
    }
  }

  private isInsideRoot(modRoot: string, targetPath: string): boolean {
    try {
      const resolved = path.resolve(targetPath)
      const rel = path.relative(modRoot, resolved)
      return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel)
    } catch {
      return false
    }
  }

  private readModMeta(
    modDir: string,
    warnings: string[]
  ): { modId?: number; explicitBaseMod: boolean } {
    const metaPath = path.join(modDir, 'mod.json')
    if (!fs.existsSync(metaPath)) {
      return { explicitBaseMod: false }
    }
    try {
      const stat = fs.lstatSync(metaPath)
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return { explicitBaseMod: false }
      }
      const raw = fs.readFileSync(metaPath, 'utf8')
      const parsed = JSON.parse(raw)
      const rawModId = parsed?.modId
      const numericId = typeof rawModId === 'number' ? rawModId : Number(rawModId)
      const modId =
        rawModId !== undefined &&
        rawModId !== null &&
        rawModId !== '' &&
        Number.isInteger(numericId) &&
        numericId > 0
          ? numericId
          : undefined
      return {
        modId,
        explicitBaseMod: parsed?.baseMod === true
      }
    } catch (err: any) {
      warnings.push(`${metaPath}: ${err?.message || String(err)}`)
      return { explicitBaseMod: false }
    }
  }

  private hasShaderCacheIni(modDir: string): boolean {
    try {
      return (
        fs.existsSync(path.join(modDir, 'ShaderCacheSettings.ini')) ||
        fs.existsSync(path.join(modDir, 'DISABLED', 'ShaderCacheSettings.ini'))
      )
    } catch {
      return false
    }
  }

  private scanModDirectory(
    modRoot: string,
    modDir: string,
    warnings: string[]
  ): {
    sizeBytes: number
    fileCount: number
    iniCount: number
    maxPathLength: number
    longestPath: string
  } {
    let sizeBytes = 0
    let fileCount = 0
    let iniCount = 0
    let maxPathLength = modDir.length
    let longestPath = modDir

    const visitedDirs = new Set<string>()

    const recordPath = (candidate: string) => {
      if (candidate.length > maxPathLength) {
        maxPathLength = candidate.length
        longestPath = candidate
      }
    }

    const walk = (dir: string) => {
      if (!this.isInsideRoot(modRoot, dir)) return

      let realDir: string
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
        if (!this.isInsideRoot(modRoot, fullPath)) continue

        if (entry.isDirectory()) {
          recordPath(fullPath)
          walk(fullPath)
        } else if (entry.isFile()) {
          recordPath(fullPath)
          fileCount++
          if (entry.name.toLowerCase().endsWith('.ini')) {
            iniCount++
          }
          try {
            const st = fs.statSync(fullPath)
            sizeBytes += st.size
          } catch (err: any) {
            warnings.push(`${fullPath}: ${err?.message || String(err)}`)
          }
        }
      }
    }

    walk(modDir)
    return { sizeBytes, fileCount, iniCount, maxPathLength, longestPath }
  }

  private yieldToLoop(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve))
  }
}

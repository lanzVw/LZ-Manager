import fs from 'fs'
import path from 'path'
import type {
  ModStorageCharacterTotal,
  ModStorageDuplicateGroup,
  ModStorageEntry,
  ModStorageLongPathLevel,
  ModStorageReport,
  RemoveModDirectoryResult
} from './types'

export const LONG_PATH_WARNING_THRESHOLD = 240
export const LONG_PATH_ERROR_THRESHOLD = 259

export function classifyPathLength(length: number): ModStorageLongPathLevel {
  if (length >= LONG_PATH_ERROR_THRESHOLD) return 'error'
  if (length >= LONG_PATH_WARNING_THRESHOLD) return 'warning'
  return 'none'
}

export interface RemoveModDirectoryOptions {
  modFullPath: string
  modRoot: string
  trashItem: (targetPath: string) => Promise<void>
  allowPermanentFallback?: boolean
  removeDir?: (targetPath: string) => void
}

/**
 * 安全移除 Mod 目录（至少为 Mods/<角色>/<Mod> 层级）：
 * 默认仅允许移入回收站；仅当显式开启 allowPermanentFallback 时才允许回退永久删除，
 * 确保存储体检等「移入回收站」入口在 trashItem 失败时绝不静默永久删库。
 */
export async function removeModDirectorySafely(
  options: RemoveModDirectoryOptions
): Promise<RemoveModDirectoryResult> {
  const { modFullPath, modRoot, trashItem, allowPermanentFallback = false, removeDir } = options

  if (!modFullPath || typeof modFullPath !== 'string') {
    return { success: false, error: '无效的模组路径' }
  }
  if (!modRoot || typeof modRoot !== 'string') {
    return { success: false, error: '未配置激活游戏或模组目录，拒绝删除' }
  }

  const resolvedRoot = path.resolve(modRoot)
  const resolvedTarget = path.resolve(modFullPath)
  const rel = path.relative(resolvedRoot, resolvedTarget)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { success: false, error: '非法删除路径：目标超出模组目录范围' }
  }
  const parts = rel.split(/[\\/]/)
  if (parts.length < 2) {
    return { success: false, error: '非法删除路径：无法直接删除角色分类目录或根目录' }
  }

  if (!fs.existsSync(resolvedTarget)) {
    return { success: false, error: '模组目录不存在或已被移除' }
  }

  try {
    const stat = fs.lstatSync(resolvedTarget)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { success: false, error: '非法删除目标：仅允许移除普通 Mod 目录' }
    }
  } catch (err: any) {
    return { success: false, error: err?.message || '读取模组目录信息失败' }
  }

  try {
    await trashItem(resolvedTarget)
    return { success: true, recycled: true }
  } catch (err: any) {
    if (!allowPermanentFallback || !removeDir) {
      return {
        success: false,
        recycled: false,
        error: err?.message ? `移入回收站失败，已取消删除：${err.message}` : '移入回收站失败，已取消删除'
      }
    }

    try {
      removeDir(resolvedTarget)
      return { success: true, recycled: false }
    } catch (rmErr: any) {
      return {
        success: false,
        recycled: false,
        error: rmErr?.message || '删除模组失败'
      }
    }
  }
}

export class ModStorageInspector {
  private modFolderPath: string
  private folderEpoch: number = 0

  constructor(modFolderPath: string = '') {
    this.modFolderPath = modFolderPath
  }

  public setModFolderPath(p: string): void {
    const next = p || ''
    if (next !== this.modFolderPath) {
      this.modFolderPath = next
      this.folderEpoch++
    }
  }

  private createEmptyReport(modRoot: string, warnings: string[], aborted: boolean = false): ModStorageReport {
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
      warnings,
      cloudArchivedCount: 0,
      cloudSavedBytes: 0,
      ...(aborted ? { aborted: true } : {})
    }
  }

  public async inspectAll(): Promise<ModStorageReport> {
    const epochAtStart = this.folderEpoch
    const rawRoot = this.modFolderPath || ''
    const warnings: string[] = []
    const mods: ModStorageEntry[] = []
    const modRoot = rawRoot ? path.resolve(rawRoot) : ''

    if (!modRoot || !fs.existsSync(modRoot)) {
      return this.createEmptyReport(rawRoot, warnings)
    }

    let charDirs: fs.Dirent[]
    try {
      charDirs = fs.readdirSync(modRoot, { withFileTypes: true })
    } catch (err: any) {
      warnings.push(`${modRoot}: ${err?.message || String(err)}`)
      return this.createEmptyReport(modRoot, warnings)
    }

    const characterStats = new Map<string, { modCount: number; sizeBytes: number }>()

    for (const charEntry of charDirs) {
      if (this.folderEpoch !== epochAtStart) {
        return this.createEmptyReport(modRoot, [], true)
      }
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
        if (this.folderEpoch !== epochAtStart) {
          return this.createEmptyReport(modRoot, [], true)
        }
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
            // 已归档骨架本来就只剩白名单文件，不能当空壳清理，否则云端唯一本地锚点也会消失
            emptyShell: stats.iniCount === 0 && !isBaseMod && !meta.cloudArchived,
            longPath: longPathLevel
          },
          ...(meta.cloudArchived ? { cloudArchived: true } : {}),
          ...(meta.cloudArchivedSize !== undefined ? { cloudArchivedSize: meta.cloudArchivedSize } : {})
        }

        mods.push(entry)
        const prevChar = characterStats.get(charName) || { modCount: 0, sizeBytes: 0 }
        prevChar.modCount += 1
        prevChar.sizeBytes += stats.sizeBytes
        characterStats.set(charName, prevChar)

        await this.yieldToLoop()
        if (this.folderEpoch !== epochAtStart) {
          return this.createEmptyReport(modRoot, [], true)
        }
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
    let cloudSavedBytes = 0
    for (const m of mods) {
      totalSize += m.sizeBytes
      totalFiles += m.fileCount
      if (m.enabled) enabledModCount++
      // 只有 archived 才释放了本地空间；local_synced 的本地完整副本仍占盘，不能计入节省
      if (m.cloudArchived && typeof m.cloudArchivedSize === 'number') {
        cloudSavedBytes += m.cloudArchivedSize
      }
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
      warnings,
      cloudArchivedCount: mods.filter((m) => m.cloudArchived === true).length,
      cloudSavedBytes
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
  ): { modId?: number; explicitBaseMod: boolean; cloudArchived: boolean; cloudArchivedSize?: number } {
    const metaPath = path.join(modDir, 'mod.json')
    if (!fs.existsSync(metaPath)) {
      return { explicitBaseMod: false, cloudArchived: false }
    }
    try {
      const stat = fs.lstatSync(metaPath)
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return { explicitBaseMod: false, cloudArchived: false }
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
      const cloud = parsed?.cloudArchive
      const cloudArchived = cloud?.status === 'archived'
      const rawSize = cloud?.unpackedSize
      // 只有 archived 骨架才谈得上“已节省体积”；local_synced 本地仍完整占盘
      const cloudArchivedSize =
        cloudArchived && typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0
          ? rawSize
          : undefined
      return {
        modId,
        explicitBaseMod: parsed?.baseMod === true,
        cloudArchived,
        cloudArchivedSize
      }
    } catch (err: any) {
      warnings.push(`${metaPath}: ${err?.message || String(err)}`)
      return { explicitBaseMod: false, cloudArchived: false }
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

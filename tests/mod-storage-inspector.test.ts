import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import path from 'path'
import os from 'os'
import {
  classifyPathLength,
  LONG_PATH_ERROR_THRESHOLD,
  LONG_PATH_WARNING_THRESHOLD,
  ModStorageInspector,
  removeModDirectorySafely
} from '../src/core/mod-storage-inspector'

let tmpDir = ''

function writeBytes(filePath: string, size: number, content?: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  if (content !== undefined) {
    fs.writeFileSync(filePath, content, 'utf8')
  } else {
    fs.writeFileSync(filePath, Buffer.alloc(size, 0x61))
  }
}

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-storage-inspector-'))
})

afterAll(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  } catch {
    // 忽略临时目录清理错误
  }
})

describe('mod-storage-inspector.classifyPathLength', () => {
  it('正确划分 240 警告与 259 错误阈值', () => {
    expect(classifyPathLength(0)).toBe('none')
    expect(classifyPathLength(LONG_PATH_WARNING_THRESHOLD - 1)).toBe('none')
    expect(classifyPathLength(LONG_PATH_WARNING_THRESHOLD)).toBe('warning')
    expect(classifyPathLength(LONG_PATH_ERROR_THRESHOLD - 1)).toBe('warning')
    expect(classifyPathLength(LONG_PATH_ERROR_THRESHOLD)).toBe('error')
    expect(classifyPathLength(320)).toBe('error')
  })
})

describe('ModStorageInspector', () => {
  it('统计体积（含 .lz_images）、文件数、递归 ini 数并按体积降序及角色汇总', async () => {
    const root = path.join(tmpDir, 'sizes-and-rank')
    writeBytes(path.join(root, '雅', 'BigMod', 'mod.ini'), 0, '[TextureOverride]\nhash = 12345678\n')
    writeBytes(path.join(root, '雅', 'BigMod', 'sub', 'extra.ini'), 0, '[Key]\nkey = F10\n')
    writeBytes(path.join(root, '雅', 'BigMod', '.lz_images', 'market_01.png'), 2048)
    writeBytes(path.join(root, '安比', 'SmallMod', 'a.ini'), 0, '; small')
    writeBytes(path.join(root, '安比', 'SmallMod', 'tex.dds'), 512)

    const inspector = new ModStorageInspector(root)
    const report = await inspector.inspectAll()

    expect(report.modCount).toBe(2)
    expect(report.enabledModCount).toBe(2)
    expect(report.totalFiles).toBe(5)
    expect(report.mods[0].modName).toBe('BigMod')
    expect(report.mods[0].iniCount).toBe(2)
    expect(report.mods[0].fileCount).toBe(3)
    expect(report.mods[0].sizeBytes).toBeGreaterThan(2048)
    expect(report.mods[1].modName).toBe('SmallMod')
    expect(report.mods[1].iniCount).toBe(1)
    expect(report.characterTotals[0].characterName).toBe('雅')
    expect(report.characterTotals[0].modCount).toBe(1)
    expect(report.totalSize).toBe(report.mods[0].sizeBytes + report.mods[1].sizeBytes)
  })

  it('按 modId 聚合同源重复安装，无 modId 的同名本地 Mod 不误报', async () => {
    const root = path.join(tmpDir, 'duplicates')
    writeBytes(path.join(root, '雅', 'ModCopy1', 'mod.ini'), 0, '; 1')
    writeBytes(path.join(root, '雅', 'ModCopy1', 'mod.json'), 0, JSON.stringify({ modId: 500123 }))

    writeBytes(path.join(root, '安比', 'DISABLED_ModCopy2', 'mod.ini'), 0, '; 2')
    writeBytes(path.join(root, '安比', 'DISABLED_ModCopy2', 'mod.json'), 0, JSON.stringify({ modId: 500123 }))

    // 同名但均无 modId 的本地 Mod
    writeBytes(path.join(root, '雅', 'LocalSkin', 'mod.ini'), 0, '; local1')
    writeBytes(path.join(root, '安比', 'LocalSkin', 'mod.ini'), 0, '; local2')

    const inspector = new ModStorageInspector(root)
    const report = await inspector.inspectAll()

    expect(report.duplicateGroups).toHaveLength(1)
    expect(report.duplicateGroups[0].modId).toBe(500123)
    expect(report.duplicateGroups[0].entries).toHaveLength(2)
    expect(report.mods.filter((m) => m.flags.duplicate)).toHaveLength(2)
    expect(report.mods.filter((m) => m.modName === 'LocalSkin').every((m) => !m.flags.duplicate)).toBe(true)
  })

  it('识别可疑空壳目录（无 ini 非 base），baseMod=true 不判为空壳', async () => {
    const root = path.join(tmpDir, 'empty-shells')
    writeBytes(path.join(root, '雅', 'EmptyFolder', 'readme.txt'), 0, 'hello')
    fs.mkdirSync(path.join(root, '雅', 'TrulyEmpty'), { recursive: true })
    writeBytes(path.join(root, '雅', 'ExplicitBase', 'mod.json'), 0, JSON.stringify({ baseMod: true }))

    const inspector = new ModStorageInspector(root)
    const report = await inspector.inspectAll()

    expect(report.modCount).toBe(3)
    expect(report.emptyShells.map((e) => e.modName).sort()).toEqual(['EmptyFolder', 'TrulyEmpty'])
    const baseEntry = report.mods.find((m) => m.modName === 'ExplicitBase')
    expect(baseEntry?.isBaseMod).toBe(true)
    expect(baseEntry?.flags.emptyShell).toBe(false)
  })

  it('DISABLED_ 目录计入体积并标记 enabled=false，忽略隐藏目录与 System Volume Information', async () => {
    const root = path.join(tmpDir, 'disabled-and-hidden')
    writeBytes(path.join(root, '雅', 'DISABLED_DisabledMod', 'a.ini'), 0, '; ok')
    writeBytes(path.join(root, '雅', 'DISABLED_DisabledMod', 'buf.bin'), 1024)
    writeBytes(path.join(root, '雅', '.hiddenDir', 'x.ini'), 0, '; skip')
    writeBytes(path.join(root, '.git', 'SomeMod', 'x.ini'), 0, '; skip')
    writeBytes(path.join(root, 'System Volume Information', 'SomeMod', 'x.ini'), 0, '; skip')

    const inspector = new ModStorageInspector(root)
    const report = await inspector.inspectAll()

    expect(report.modCount).toBe(1)
    expect(report.enabledModCount).toBe(0)
    expect(report.mods[0].modName).toBe('DisabledMod')
    expect(report.mods[0].folderName).toBe('DISABLED_DisabledMod')
    expect(report.mods[0].enabled).toBe(false)
    expect(report.mods[0].sizeBytes).toBeGreaterThanOrEqual(1024)
  })

  it('长路径风险检测记录 maxPathLength 与 longestPath', async () => {
    const root = path.join(tmpDir, 'long-paths')
    const modDir = path.join(root, '雅', 'LongMod')
    fs.mkdirSync(modDir, { recursive: true })
    writeBytes(path.join(modDir, 'mod.ini'), 0, '; ok')

    // 构造超过 240 字符的嵌套文件（若系统未开长路径则至少触发 >=240 warning）
    const seg = 'nested_segment_folder_0123456789'
    let deepDir = modDir
    while (path.join(deepDir, 'deep_file.dds').length < 245) {
      deepDir = path.join(deepDir, seg)
    }
    const targetFile = path.join(deepDir, 'deep_file.dds')
    let createdLongFile = false
    try {
      writeBytes(targetFile, 64)
      createdLongFile = true
    } catch {
      // 未启用 Win32 LongPathsEnabled 时深路径创建可能失败，跳过实体创建
    }

    const inspector = new ModStorageInspector(root)
    const report = await inspector.inspectAll()

    expect(report.modCount).toBe(1)
    if (createdLongFile) {
      expect(report.mods[0].maxPathLength).toBeGreaterThanOrEqual(240)
      expect(report.mods[0].longestPath).toBe(targetFile)
      expect(report.longPaths).toHaveLength(1)
      expect(['warning', 'error']).toContain(report.mods[0].flags.longPath)
    }
  })

  it('防止符号链接 / Junction 循环并容错损坏的 mod.json', async () => {
    const root = path.join(tmpDir, 'symlink-and-corrupt-json')
    const modDir = path.join(root, '雅', 'BrokenJsonMod')
    const subDir = path.join(modDir, 'sub')
    writeBytes(path.join(modDir, 'mod.ini'), 0, '; ok')
    writeBytes(path.join(modDir, 'mod.json'), 0, '{ invalid json !!!')
    fs.mkdirSync(subDir, { recursive: true })

    try {
      fs.symlinkSync(modDir, path.join(subDir, 'loop'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      // 无权限时忽略
    }

    const inspector = new ModStorageInspector(root)
    const report = await inspector.inspectAll()

    expect(report.modCount).toBe(1)
    expect(report.mods[0].modName).toBe('BrokenJsonMod')
    expect(report.mods[0].modId).toBeUndefined()
    expect(report.warnings.some((w) => w.includes('mod.json'))).toBe(true)
  })

  it('扫描中途切换 setModFolderPath 会中止旧扫描且不会混入新游戏数据', async () => {
    const rootA = path.join(tmpDir, 'race-game-a')
    const rootB = path.join(tmpDir, 'race-game-b')
    writeBytes(path.join(rootA, '雅', 'ModA1', 'a1.ini'), 0, '; a1')
    writeBytes(path.join(rootA, '雅', 'ModA2', 'a2.ini'), 0, '; a2')
    writeBytes(path.join(rootB, '安比', 'ModB1', 'b1.ini'), 0, '; b1')

    const inspector = new ModStorageInspector(rootA)
    const pendingOld = inspector.inspectAll()
    // 在第一个 Mod 处理完 yieldToLoop() 前后切换游戏根目录
    inspector.setModFolderPath(rootB)
    const oldReport = await pendingOld

    expect(oldReport.aborted).toBe(true)
    expect(oldReport.mods).toHaveLength(0)

    const freshReport = await inspector.inspectAll()
    expect(freshReport.aborted).toBeUndefined()
    expect(freshReport.mods).toHaveLength(1)
    expect(freshReport.mods[0].modName).toBe('ModB1')
  })

  it('云端归档骨架不判空壳，cloudArchived/cloudSavedBytes 按 archived 口径汇总（T18）', async () => {
    const root = path.join(tmpDir, 'cloud-archive-skeleton')
    const archivedMeta = (archiveId: string, unpackedSize: number, extra: Record<string, any> = {}) =>
      JSON.stringify({
        cloudArchive: {
          schemaVersion: 1,
          status: 'archived',
          archiveId,
          archiveSha256: 'a'.repeat(64),
          archiveSize: 100,
          unpackedSize,
          unpackedFileCount: 1,
          contentFingerprint: 'f',
          archivedAt: '2026-01-01T00:00:00.000Z',
          metaUpdatedAt: '2026-01-01T00:00:00.000Z'
        },
        ...extra
      })

    // 瘦身骨架：只剩 mod.json，无 ini
    writeBytes(path.join(root, '雅', 'ArchivedA', 'mod.json'), 0, archivedMeta('arc-a', 1000))
    writeBytes(path.join(root, '雅', 'ArchivedB', 'mod.json'), 0, archivedMeta('arc-b', 2500))
    // 归档前固化了 baseMod=true 的基底 Mod，瘦身后仍必须被识别为基底
    writeBytes(
      path.join(root, '雅', 'BaseArchived', 'mod.json'),
      0,
      archivedMeta('arc-base', 500, { baseMod: true })
    )
    // local_synced 本地完整，仍占盘，不能算进“已节省”
    writeBytes(
      path.join(root, '安比', 'SyncedC', 'mod.json'),
      0,
      JSON.stringify({ cloudArchive: { schemaVersion: 1, status: 'local_synced', unpackedSize: 9999 } })
    )
    writeBytes(path.join(root, '安比', 'SyncedC', 'mod.ini'), 0, '; synced')
    writeBytes(path.join(root, '安比', 'NormalMod', 'mod.ini'), 0, '; normal')

    const inspector = new ModStorageInspector(root)
    const report = await inspector.inspectAll()

    expect(report.modCount).toBe(5)
    expect(report.emptyShells).toHaveLength(0)

    const archivedA = report.mods.find((m) => m.modName === 'ArchivedA')
    expect(archivedA?.cloudArchived).toBe(true)
    expect(archivedA?.cloudArchivedSize).toBe(1000)
    expect(archivedA?.flags.emptyShell).toBe(false)

    const baseArchived = report.mods.find((m) => m.modName === 'BaseArchived')
    expect(baseArchived?.isBaseMod).toBe(true)
    expect(baseArchived?.cloudArchived).toBe(true)
    expect(baseArchived?.flags.emptyShell).toBe(false)

    const synced = report.mods.find((m) => m.modName === 'SyncedC')
    expect(synced?.cloudArchived).toBeFalsy()
    // local_synced 本地仍完整占盘，inspector 口径不给出“已节省体积”
    expect(synced?.cloudArchivedSize).toBeUndefined()

    expect(report.cloudArchivedCount).toBe(3)
    // 只累加 archived 骨架记录的 unpackedSize（1000 + 2500 + 500），不含 local_synced
    expect(report.cloudSavedBytes).toBe(4000)
  })

  it('local_synced 且无 ini 仍按空壳统计（与 archived 豁免对照）', async () => {
    const root = path.join(tmpDir, 'local-synced-empty-shell')
    writeBytes(
      path.join(root, '雅', 'SyncedEmpty', 'mod.json'),
      0,
      JSON.stringify({ cloudArchive: { schemaVersion: 1, status: 'local_synced', unpackedSize: 888 } })
    )

    const inspector = new ModStorageInspector(root)
    const report = await inspector.inspectAll()

    const entry = report.mods.find((m) => m.modName === 'SyncedEmpty')
    expect(entry?.cloudArchived).toBeFalsy()
    expect(entry?.flags.emptyShell).toBe(true)
    expect(report.emptyShells.map((e) => e.modName)).toEqual(['SyncedEmpty'])
    expect(report.cloudArchivedCount).toBe(0)
    expect(report.cloudSavedBytes).toBe(0)
  })

  it('unpackedSize 非法（负数/字符串）时不投影、不计入 cloudSavedBytes', async () => {
    const root = path.join(tmpDir, 'invalid-unpacked-size')
    const meta = (unpackedSize: unknown) =>
      JSON.stringify({
        cloudArchive: { schemaVersion: 1, status: 'archived', archiveId: 'x', unpackedSize }
      })
    writeBytes(path.join(root, '雅', 'NegSize', 'mod.json'), 0, meta(-5))
    writeBytes(path.join(root, '雅', 'StringSize', 'mod.json'), 0, meta('123'))

    const inspector = new ModStorageInspector(root)
    const report = await inspector.inspectAll()

    expect(report.cloudArchivedCount).toBe(2)
    expect(report.cloudSavedBytes).toBe(0)
    for (const name of ['NegSize', 'StringSize']) {
      const entry = report.mods.find((m) => m.modName === name)
      expect(entry?.cloudArchived).toBe(true)
      expect(entry?.cloudArchivedSize).toBeUndefined()
    }
  })
})

describe('mod-storage-inspector.removeModDirectorySafely', () => {
  it('仅回收站模式下 trashItem 失败绝不调用永久删除，目录保持完整', async () => {
    const root = path.join(tmpDir, 'trash-only-fail')
    const modDir = path.join(root, '雅', 'KeepSafeMod')
    writeBytes(path.join(modDir, 'mod.ini'), 0, '; important')

    let permanentCalled = false
    const res = await removeModDirectorySafely({
      modFullPath: modDir,
      modRoot: root,
      trashItem: async () => {
        throw new Error('Recycle bin unavailable')
      },
      allowPermanentFallback: false,
      removeDir: () => {
        permanentCalled = true
      }
    })

    expect(res.success).toBe(false)
    expect(res.recycled).toBe(false)
    expect(res.error).toContain('移入回收站失败')
    expect(permanentCalled).toBe(false)
    expect(fs.existsSync(path.join(modDir, 'mod.ini'))).toBe(true)
  })

  it('显式开启 allowPermanentFallback 时在 trashItem 失败后回退删除', async () => {
    const root = path.join(tmpDir, 'trash-fallback')
    const modDir = path.join(root, '雅', 'FallbackMod')
    writeBytes(path.join(modDir, 'mod.ini'), 0, '; fallback')

    const res = await removeModDirectorySafely({
      modFullPath: modDir,
      modRoot: root,
      trashItem: async () => {
        throw new Error('Recycle bin failed')
      },
      allowPermanentFallback: true,
      removeDir: (target) => fs.rmSync(target, { recursive: true, force: true })
    })

    expect(res).toEqual({ success: true, recycled: false })
    expect(fs.existsSync(modDir)).toBe(false)
  })

  it('路径守卫拒绝越界路径、兄弟前缀绕过与角色级目录', async () => {
    const root = path.join(tmpDir, 'trash-guard', 'Mods')
    const siblingMod = path.join(tmpDir, 'trash-guard', 'Mods2', '雅', 'EvilMod')
    const charDir = path.join(root, '雅')
    writeBytes(path.join(siblingMod, 'mod.ini'), 0, '; sibling')
    fs.mkdirSync(charDir, { recursive: true })

    let called = false
    const trashSpy = async () => {
      called = true
    }

    const r1 = await removeModDirectorySafely({ modFullPath: siblingMod, modRoot: root, trashItem: trashSpy })
    const r2 = await removeModDirectorySafely({ modFullPath: charDir, modRoot: root, trashItem: trashSpy })
    const r3 = await removeModDirectorySafely({ modFullPath: root, modRoot: root, trashItem: trashSpy })

    expect(r1.success).toBe(false)
    expect(r2.success).toBe(false)
    expect(r3.success).toBe(false)
    expect(called).toBe(false)
  })
})

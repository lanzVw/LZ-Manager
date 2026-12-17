import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'

/**
 * R8 主进程接线（静态源码断言，不是 Electron/真实删除行为测试）：
 * 远端墓碑成功提交后，必须先清全部同名副本的 cloudArchive，再继续本地骨架删除/返回；
 * 两处 remote_deleted 路径都必须调用已修复的多目录清理，不能只在单目录删除失败时才调用。
 */
describe('远端删档后清理所有同名副本的接线 (R8)', () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'src/main/index.ts'), 'utf8')

  it('cloud:deleteRemoteArchive 在墓碑成功后、删除本地骨架前清理，不再依赖 localDeleted !== true', () => {
    const start = source.indexOf("ipcMain.handle('cloud:deleteRemoteArchive'")
    const end = source.indexOf("ipcMain.handle('cloud:pullManifest'", start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const handler = source.slice(start, end)
    const tombstoneAt = handler.indexOf('await deleteCloudRemoteArchive(gameId, modKey')
    const clearAt = handler.indexOf('modEngine.clearCloudArchiveMeta(game.modFolderPath, parsed.characterName, bareName)')
    const removeAt = handler.indexOf('await removeLocalModDir(')
    expect(tombstoneAt).toBeGreaterThan(0)
    expect(clearAt).toBeGreaterThan(tombstoneAt)
    expect(removeAt).toBeGreaterThan(clearAt)
    expect(handler).not.toContain('localDeleted !== true')
    expect(handler).toContain('if (game?.modFolderPath && localDir)')
  })

  it('mods:delete / mods:trash 共用的 local_and_remote 路径在墓碑成功后、返回放行前清理', () => {
    const start = source.indexOf('const cloudAwareDeleteBlock = async')
    const end = source.indexOf("ipcMain.handle('mods:delete'", start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const block = source.slice(start, end)
    const tombstoneAt = block.indexOf('await deleteCloudRemoteArchive(game.id, modKey')
    const catchAt = block.indexOf('} catch (err: any) {', tombstoneAt)
    const clearAt = block.indexOf('modEngine.clearCloudArchiveMeta(game.modFolderPath, characterName, folderName)')
    const broadcastAt = block.indexOf("broadcastCloudStateChanged({ gameId: game.id, reason: 'remote_deleted'", clearAt)
    expect(tombstoneAt).toBeGreaterThan(0)
    expect(catchAt).toBeGreaterThan(tombstoneAt)
    expect(clearAt).toBeGreaterThan(catchAt)
    expect(broadcastAt).toBeGreaterThan(clearAt)
    expect(block.match(/modEngine\.clearCloudArchiveMeta\(/g)?.length).toBe(1)
  })

  it('主进程发现与删除骨架共用可识别重复前缀的 findCloudModDirs，清理失败会记录告警', () => {
    expect(source).toContain("from '../core/mod-dir-discovery'")
    expect(source).toMatch(/const findCloudModDirs = \([\s\S]*?findLogicalModDirs\(modRoot, path\.join\(modRoot, characterName\), stripDisabledPrefix\(bareName\)\)/)

    const removeStart = source.indexOf('const removeLocalModDir = async')
    const removeEnd = source.indexOf("ipcMain.handle('cloud:getSecretStatus'", removeStart)
    const remover = source.slice(removeStart, removeEnd)
    expect(remover).toContain('const target = findCloudModDirs(modRoot, characterName, folderName)[0]')
    expect(remover).not.toContain('DISABLED_${folderName}')

    const handlerStart = source.indexOf("ipcMain.handle('cloud:deleteRemoteArchive'")
    const handler = source.slice(handlerStart, source.indexOf("ipcMain.handle('cloud:pullManifest'", handlerStart))
    expect(handler).toContain('findCloudModDirs(game.modFolderPath, parsed.characterName, bareName)')
    expect(handler).toContain('localDirs.some((dir) => cloudArchiveService.isModLocked(gameId, dir))')
    expect(handler).toContain('const metaCleared = modEngine.clearCloudArchiveMeta(')
    expect(handler).toContain('if (!metaCleared)')

    const awareStart = source.indexOf('const cloudAwareDeleteBlock = async')
    const aware = source.slice(awareStart, source.indexOf("ipcMain.handle('mods:delete'", awareStart))
    expect(aware).toContain('const metaCleared = modEngine.clearCloudArchiveMeta(')
    expect(aware).toContain('if (!metaCleared)')
    expect(source.match(/远端归档已删除，但本地同名副本的云引用未全部清理/g)?.length).toBe(2)
  })
})

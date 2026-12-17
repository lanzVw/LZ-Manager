import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'

const root = path.resolve(__dirname, '..')
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8')

function slice(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  expect(from, `missing start marker: ${start}`).toBeGreaterThanOrEqual(0)
  const to = source.indexOf(end, from + start.length)
  expect(to, `missing end marker: ${end}`).toBeGreaterThan(from)
  return source.slice(from, to)
}

// 这里只锁定渲染源码的关键接线，不执行 React 生命周期；异步时序由核心行为测试与服务独占守卫测试覆盖
describe('孤儿清理确认快照与保护期开关（R4 源码接线，非组件行为测试）', () => {
  const settings = read('src/renderer/pages/SettingsPage.tsx')
  const main = read('src/main/index.ts')
  const modal = read('src/renderer/components/ui/Modal.tsx')

  it('每次打开弹窗或切换保护期都按当前条件 dryRun 重扫，而不是复用顶栏快照', () => {
    const refresh = slice(settings, 'const refreshOrphanPlan = async', 'const handleOpenCleanupModal')
    expect(refresh).toMatch(/cleanupOrphanBlobs\(\{\s*gameId,\s*dryRun: true,\s*ignoreGraceWindow: graceBypass\s*\}\)/)
    expect(refresh).toContain('setCleanupConfirmation(null)')
    expect(refresh).toContain('setCleanupConfirmation({ gameId, ignoreGraceWindow: graceBypass, result: res.data })')
    const open = slice(settings, 'const handleOpenCleanupModal = () => {', 'const handleCloseCleanupModal')
    expect(open).toContain('setIgnoreGraceWindow(false)')
    expect(open).toContain('void refreshOrphanPlan(gameId, false)')
    const toggle = slice(settings, 'const handleIgnoreGraceWindowChange = (checked: boolean) => {', 'const handleCleanOrphanBlobs')
    expect(toggle).toContain('setIgnoreGraceWindow(checked)')
    expect(toggle).toContain('void refreshOrphanPlan(gameId, checked)')
    expect(toggle).toContain('refreshingOrphanPlan')
  })

  it('确认按钮仅绑定同一游戏、同一保护期选项的重扫结果，非就绪或重扫中禁用', () => {
    expect(settings).toMatch(/const cleanupConfirmationReady = Boolean\(\s*cleanupConfirmation &&\s*activeGame\?\.id &&\s*cleanupConfirmation\.gameId === activeGame\.id &&\s*cleanupConfirmation\.ignoreGraceWindow === ignoreGraceWindow\s*\)/)
    const dialog = slice(settings, 'isOpen={showCleanupModal}', '</Modal>')
    expect(dialog).toContain('onClose={handleCloseCleanupModal}')
    expect(dialog).toContain('confirmDisabled={!cleanupConfirmationReady || refreshingOrphanPlan}')
    expect(dialog).toContain('onChange={handleIgnoreGraceWindowChange}')
    expect(dialog).toContain('disabled={cleaningOrphans || refreshingOrphanPlan}')
    expect(dialog).toContain('cleanupConfirmation.result.orphanCount')
    expect(dialog).toContain('cleanupConfirmation.result.freedBytes')
    expect(dialog).not.toContain('orphanScan?.orphanCount')
    expect(dialog).not.toContain('orphanScan?.freedBytes')
    expect(dialog).not.toContain('onChange={setIgnoreGraceWindow}')
    expect(modal).toContain('confirmDisabled?: boolean')
    expect(modal).toContain('disabled={confirmDisabled}')
  })

  it('破坏性请求携带确认快照的 planId 与同一保护期选项，不用可被后续切换的当前开关', () => {
    const clean = slice(settings, 'const handleCleanOrphanBlobs = async () => {', 'const allGames =')
    expect(clean).toMatch(/if \(\s*!gameId \|\|\s*!confirmation \|\|\s*confirmation\.gameId !== gameId \|\|\s*confirmation\.ignoreGraceWindow !== ignoreGraceWindow \|\|\s*refreshingOrphanPlan \|\|\s*cleaningOrphans \|\|\s*orphanCleanupLockRef\.current\s*\)/)
    const call = slice(clean, 'const res = await window.lz.cloud.cleanupOrphanBlobs({', 'if (!res.ok)')
    expect(call).toMatch(/dryRun: false/)
    expect(call).toContain('ignoreGraceWindow: confirmation.ignoreGraceWindow')
    expect(call).toContain('expectedPlanId: confirmation.result.planId')
    expect(call).not.toMatch(/ignoreGraceWindow:\s*ignoreGraceWindow\b/)
    expect(clean).toContain('orphanCleanupLockRef.current = true')
  })

  it('计划过期时取消删除并展示重新扫描结果，等待用户再次确认', () => {
    const clean = slice(settings, 'const handleCleanOrphanBlobs = async () => {', 'const allGames =')
    expect(clean).toContain("'code' in res && res.code === 'CLOUD_CLEANUP_PLAN_STALE'")
    const stale = slice(clean, "'code' in res && res.code === 'CLOUD_CLEANUP_PLAN_STALE'", 'toast.error(\'清理孤儿包失败\'')
    expect(stale).toContain('await refreshOrphanPlan(gameId, confirmation.ignoreGraceWindow, {')
    expect(stale).toContain('本次未删除任何归档包')
    expect(stale).toContain('清理已部分中止')
    expect(stale).toContain('清理中断，已部分删除')
    expect(stale).toContain('removedBeforeStop > 0')
    // 非过期错误只要带部分删除进度也必须重扫，不能保留旧确认让用户当成零删除重试
    expect(stale).toContain('if (removedBeforeStop > 0)')
    expect(clean).toContain("const stalePlan = 'code' in res && res.code === 'CLOUD_CLEANUP_PLAN_STALE'")
    expect(stale).toContain('后续复核失败：${cloudErrorOf(res)}')
    expect(stale).not.toMatch(/setShowCleanupModal\(false\)|dryRun: false/)
  })

  it('主进程透传 planId；切换游戏或关闭弹窗会作废旧请求与确认', () => {
    const handler = slice(main, "ipcMain.handle('cloud:cleanupOrphanBlobs'", "ipcMain.handle('cloud:retryManualRecovery'")
    expect(handler).toMatch(/expectedPlanId: typeof payload\.expectedPlanId === 'string' \? payload\.expectedPlanId : undefined/)
    expect(handler).toContain('cloudArchiveService.cleanupOrphanBlobs({')
    expect(handler).not.toContain('listPendingTransactions')
    const retry = slice(main, "ipcMain.handle('cloud:retryManualRecovery'", "ipcMain.handle('cloud:getQueueState'")
    expect(retry).toContain('cloudArchiveService.runRecoveryExclusive(async () => {')
    // 还原备份、兄弟路径复验与放弃事务统一收口到 WAL 的幂等回滚，主进程不再自行改相为 swapped
    expect(retry).toContain('const rolledBack = await rollbackManualTransaction(tx.txId)')
    expect(retry).not.toContain('renameWithRetry(tx.backupDir, tx.modDir)')
    const reset = slice(settings, 'orphanScanGuard.invalidate()', '}, [activeGame?.id, orphanScanGuard, orphanPlanGuard])')
    expect(reset).toContain('orphanPlanGuard.invalidate()')
    expect(reset).toContain('setCleanupConfirmation(null)')
    expect(reset).toContain('setShowCleanupModal(false)')
    const close = slice(settings, 'const handleCloseCleanupModal = () => {', 'const handleIgnoreGraceWindowChange')
    expect(close).toContain('orphanPlanGuard.invalidate()')
    expect(close).toContain('setRefreshingOrphanPlan(false)')
    expect(close).toContain('setCleanupConfirmation(null)')
  })
})

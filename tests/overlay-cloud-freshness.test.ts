import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'

const read = (relative: string) => fs.readFileSync(path.join(process.cwd(), relative), 'utf8')

describe('Overlay 归档状态 freshness (G7)', () => {
  it('CloudProvider 把同一条 cloud:stateChanged 订阅转发给可选的悬浮窗消费方', () => {
    const provider = read('src/renderer/contexts/CloudContext.tsx')
    const start = provider.indexOf('export const CloudProvider')
    const end = provider.indexOf('const refresh = useCallback', start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const head = provider.slice(start, end)
    expect(head).toContain('onStateChanged?: (event: CloudStateChangedEvent) => void')
    expect(head).toContain('const onStateChangedRef = useRef(onStateChanged)')
    expect(provider).toContain('onStateChangedRef.current?.(event)')
    // 回调不能作为订阅 effect 的依赖，否则悬浮窗重渲染会导致 IPC 退订重订
    expect(provider).toMatch(/const offStateChanged = window\.lz\.cloud\.onStateChanged\(/)
    expect(provider).toMatch(/\}, \[gameId, refresh, refreshGuard\]\)/)
  })

  it('悬浮窗订阅云端状态变化并按当前游戏重读磁盘视图', () => {
    const app = read('src/renderer/overlay/OverlayApp.tsx')
    expect(app).toContain('onStateChanged={handleCloudStateChanged}')
    const start = app.indexOf('const handleCloudStateChanged = useCallback')
    const end = app.indexOf('// 预设变更只影响', start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const handler = app.slice(start, end)
    expect(handler).toContain("if (!activeId || event.gameId !== activeId) return")
    expect(handler).toContain('void loadData(activeId, false)')
    // 必须走带 loadSeqRef 的完整加载，才能同时更新 modsData 与详情快照并丢弃乱序旧响应
    expect(app).toContain('const seq = ++loadSeqRef.current')
    expect(app).toContain('setModsData(mods || {})')
  })

  it('归档拦截仍在 optimistic 更新与 toggle IPC 之前', () => {
    const app = read('src/renderer/overlay/OverlayApp.tsx')
    const start = app.indexOf('const handleToggleMod = async')
    const end = app.indexOf('const applyToggleResultPatch', start)
    const handler = app.slice(start, end)
    const guard = handler.indexOf("if (mod.cloudStatus === 'archived')")
    expect(guard).toBeGreaterThan(0)
    expect(guard).toBeLessThan(handler.indexOf('setModsData('))
    expect(guard).toBeLessThan(handler.indexOf('await window.lz.toggleMod('))
    expect(handler).toContain('showToast(\'已归档，请在主界面从云端恢复\')')
  })
})

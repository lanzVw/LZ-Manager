import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'
import { createDetailLoadScope, createSingleFlight } from '../src/renderer/utils/detail-load-scope'

describe('详情异步加载的组件生命周期守卫 (R7)', () => {
  it('begin 返回的是当前有效性，卸载与重新激活不会复活旧请求', () => {
    const scope = createDetailLoadScope()
    const beforeActivate = scope.begin()
    expect(scope.isActive()).toBe(false)
    expect(beforeActivate()).toBe(false)

    scope.activate()
    expect(beforeActivate()).toBe(false)
    const firstIsCurrent = scope.begin()
    expect(firstIsCurrent(), '当前最新请求必须被调用方视为有效').toBe(true)

    scope.deactivate()
    expect(scope.isActive()).toBe(false)
    expect(firstIsCurrent(), '卸载后旧请求必须失效').toBe(false)

    scope.activate()
    expect(firstIsCurrent()).toBe(false)
    const secondIsCurrent = scope.begin()
    expect(secondIsCurrent()).toBe(true)
    expect(firstIsCurrent()).toBe(false)
  })

  it('详情页必须对 begin 的当前有效性取反后再决定丢弃回写', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/pages/ModDetailPage.tsx'),
      'utf8'
    )
    const start = source.indexOf('const loadDetails = async')
    const end = source.indexOf('// 云端任务结束', start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const loader = source.slice(start, end)
    // begin 返回 true 表示仍是当前加载；若直接把它当 stale，首个请求会丢弃自身且永不收尾 loading。
    expect(loader).toContain('const isCurrent = detailScope.begin()')
    expect(loader).toContain('const stale = () => !isCurrent() || Boolean(isCancelled?.())')
    expect(loader).not.toContain('const isStale = detailScope.begin()')
  })

  it('同一挂载期内新加载使旧加载过期，只有最新请求可以写状态', () => {
    const scope = createDetailLoadScope()
    scope.activate()
    const oldLoad = scope.begin()
    const newLoad = scope.begin()

    expect(oldLoad()).toBe(false)
    expect(newLoad()).toBe(true)
    scope.deactivate()
    expect(oldLoad()).toBe(false)
    expect(newLoad()).toBe(false)
  })

  it('capture 只取当前代而不开启新加载，遇到下一次加载或卸载即失效', () => {
    const scope = createDetailLoadScope()
    scope.activate()
    const currentLoad = scope.begin()
    const action = scope.capture()
    expect(action()).toBe(true)
    // 写操作观察当前代，不能反过来让仍在加载的详情失效。
    expect(currentLoad()).toBe(true)
    expect(scope.begin()).toBeTypeOf('function')
    expect(action(), '新加载开始后旧写操作不得回写').toBe(false)

    const secondAction = scope.capture()
    expect(secondAction()).toBe(true)
    scope.deactivate()
    expect(secondAction(), '卸载后旧写操作必须失效').toBe(false)
    scope.activate()
    expect(secondAction(), '重新激活不能复活旧写操作').toBe(false)
  })

  it('开关与切换外观的异步回写受作用域守卫，忙碌态只在仍挂载时复位', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/pages/ModDetailPage.tsx'),
      'utf8'
    )
    const toggleStart = source.indexOf('const handleToggle = async')
    const toggleEnd = source.indexOf('// 保存元数据', toggleStart)
    expect(toggleStart).toBeGreaterThan(0)
    expect(toggleEnd).toBeGreaterThan(toggleStart)
    const toggle = source.slice(toggleStart, toggleEnd)
    expect(toggle).toContain('const isCurrent = detailScope.capture()')
    const moveStart = source.indexOf('const handleMoveSection = async')
    const moveEnd = source.indexOf('// 一次性提示定时器句柄', moveStart)
    expect(moveStart).toBeGreaterThan(0)
    expect(moveEnd).toBeGreaterThan(moveStart)
    const move = source.slice(moveStart, moveEnd)
    expect(move).toContain('const isCurrent = detailScope.capture()')

    for (const [handler, action] of [
      [toggle, 'await onToggleActive'],
      [move, 'await window.lz.setModAppearanceSection']
    ] as const) {
      const staleGuard = handler.indexOf('if (!isCurrent())')
      expect(staleGuard).toBeGreaterThan(handler.indexOf(action))
      expect(handler.indexOf('setDetails(', staleGuard), '过期分支不得回写详情').toBeGreaterThan(
        handler.indexOf('return', staleGuard)
      )
      expect(handler).toContain('if (res?.success && detailScope.isActive()) void loadDetailsRef.current()')
    }
    expect(toggle).toContain('checkConflicts(details.characterName, details.name, () => !isCurrent())')
    expect(toggle).toContain('enabled: targetEnabled')
    expect(toggle).not.toContain('enabled: !prev.enabled')
    const bannerStart = source.indexOf('立即停用')
    expect(bannerStart).toBeGreaterThan(0)
    const bannerButton = source.slice(source.lastIndexOf('<Button', bannerStart), bannerStart)
    expect(bannerButton).toContain('onClick={handleToggle}')
    expect(bannerButton).toContain('loading={toggling}')
    expect(bannerButton).toContain('disabled={toggling}')
    expect(toggle).toMatch(/finally \{\s*if \(detailScope\.isActive\(\)\) (?:\{\s*)?setToggling\(false\)/)

    expect(move).toContain('await loadSections(details.characterName, () => !isCurrent())')
    expect(move).toMatch(/finally \{\s*(?:\/\/[^\n]*\n\s*)?if \(detailScope\.isActive\(\)\) setChangingSection\(false\)/)
  })

  it('单飞守卫同步拒绝在途重复调用，成功或失败后释放，后续操作可再次执行', async () => {
    const runOnce = createSingleFlight()
    const firstGate = deferred()
    let calls = 0
    const first = runOnce(async () => {
      calls += 1
      return firstGate.promise
    })
    // 未等待首次调用返回就发起第二次，模拟 loading 状态尚未重渲染时的连点。
    expect(await runOnce(async () => {
      calls += 1
      return 'duplicate'
    })).toBeUndefined()
    expect(calls).toBe(1)
    firstGate.resolve('done')
    expect(await first).toBe('done')

    await expect(runOnce(async () => {
      calls += 1
      throw new Error('失败也应释放')
    })).rejects.toThrow('失败也应释放')
    expect(await runOnce(async () => {
      calls += 1
      return 'next'
    })).toBe('next')
    expect(calls).toBe(3)
  })

  it('ModDetailPage 将生命周期守卫接入所有 loadDetails 调用的异步回写点', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/pages/ModDetailPage.tsx'),
      'utf8'
    )
    expect(source).toMatch(/import \{ createDetailLoadScope, createSingleFlight \} from '\.\.\/utils\/detail-load-scope'/)
    expect(source).toContain('const [detailScope] = useState(createDetailLoadScope)')
    expect(source).toMatch(/detailScope\.activate\(\)\s*return \(\) => \{?\s*detailScope\.deactivate\(\)/)
    const start = source.indexOf('const loadDetails = async')
    const end = source.indexOf('// 云端任务结束', start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const loader = source.slice(start, end)
    expect(loader).toContain('if (!detailScope.isActive()) return')
    expect(loader).toContain('const stale = () => !isCurrent() || Boolean(isCancelled?.())')
    expect(loader).not.toMatch(/if \(isCancelled\?\.\(\)\) return/)
    expect(loader.match(/if \(stale\(\)\) return/g)?.length).toBeGreaterThanOrEqual(4)
    expect(loader).toContain('if (stale()) return')
    expect(loader).toContain('checkConflicts(data.characterName, data.name, stale)')
    expect(loader).toContain('await loadSections(data.characterName, stale)')
    expect(loader).toMatch(/if \(!stale\(\)\) \{\s*setLoading\(false\)/)
    // 广播触发的 ref 调用可以不带参数，守卫由 loadDetails 自身统一负责
    expect(source).toContain('void loadDetailsRef.current()')
    // ref 声明之后的全部重载（含市场补全、元数据、备份、分区、冲突等异步续体）都必须走当前渲染的路径闭包；
    // 仅首载 effect 直接调用带取消判定的 loadDetails(() => cancelled)。
    expect(source).not.toMatch(/(?<![.\w])loadDetails\(\)/)
    expect(source).toContain('loadDetails(() => cancelled)')
    expect(source.match(/loadDetailsRef\.current\(\)/g)?.length).toBeGreaterThanOrEqual(19)
  })
})

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

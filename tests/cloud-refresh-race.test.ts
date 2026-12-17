import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'
import { createLatestRequestGuard } from '../src/renderer/utils/latest-request'

describe('云队列刷新只采纳最后一次请求 (R3)', () => {
  it('并发请求乱序返回时旧成功或旧失败都不能覆盖新结果', async () => {
    const guard = createLatestRequestGuard()
    const applied: string[] = []
    const pending: Array<() => void> = []

    const request = (name: string, outcome: 'ok' | 'error'): Promise<void> => {
      const token = guard.begin()
      return new Promise<void>((resolve) => {
        pending.push(() => {
          if (!guard.isCurrent(token)) {
            resolve()
            return
          }
          applied.push(`${name}:${outcome}`)
          resolve()
        })
      })
    }

    const oldSuccess = request('old', 'ok')
    const newError = request('new', 'error')
    // 新请求先失败也应留下新状态，随后迟到的旧成功必须被丢弃
    pending[1]()
    await newError
    pending[0]()
    await oldSuccess
    expect(applied).toEqual(['new:error'])

    const oldError = request('old-error', 'error')
    const newSuccess = request('new-success', 'ok')
    pending[2]()
    await oldError
    pending[3]()
    await newSuccess
    expect(applied).toEqual(['new:error', 'new-success:ok'])
  })

  it('清空游戏或离开旧请求时 invalidate 使在途 token 全部失效，之后新请求从新序号开始', () => {
    const guard = createLatestRequestGuard()
    const first = guard.begin()
    const second = guard.begin()
    expect(guard.isCurrent(second)).toBe(true)
    expect(guard.isCurrent(first)).toBe(false)

    guard.invalidate()
    expect(guard.isCurrent(first)).toBe(false)
    expect(guard.isCurrent(second)).toBe(false)

    const third = guard.begin()
    expect(third).toBeGreaterThan(second)
    expect(guard.isCurrent(third)).toBe(true)
  })

  it('CloudContext.refresh 在 await 前后接入序号守卫，成功与异常都按最新请求判定', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/contexts/CloudContext.tsx'),
      'utf8'
    )
    expect(source).toContain("import { createLatestRequestGuard } from '../utils/latest-request'")
    expect(source).toContain('const [refreshGuard] = useState(createLatestRequestGuard)')
    expect(source).toMatch(/if \(!target\) \{\s*refreshGuard\.invalidate\(\)\s*return\s*\}/)
    expect(source).toContain('const token = refreshGuard.begin()')
    // await 后成功/业务失败共用一次校验，catch 异常另一次；写状态前都同时校验游戏与序号
    expect(
      source.match(/if \(gameIdRef\.current !== target \|\| !refreshGuard\.isCurrent\(token\)\) return/g)
        ?.length
    ).toBeGreaterThanOrEqual(2)
    expect(source).toMatch(/if \(!gameId\) \{[\s\S]*?refreshGuard\.invalidate\(\)/)
    expect(source).toContain('}, [gameId, refresh, refreshGuard])')
  })
})

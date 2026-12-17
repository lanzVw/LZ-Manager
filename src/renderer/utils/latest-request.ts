/**
 * 并发刷新只允许最后一次发出的请求写状态（包括失败与异常）。
 * 序号在调用方 await 之前同步领取；invalidate 用于切换/清空游戏时作废在途请求，
 * 即使切回同一游戏，旧响应也不会因 gameId 相同而重新命中。
 */
export interface LatestRequestGuard {
  begin(): number
  invalidate(): void
  isCurrent(token: number): boolean
}

export function createLatestRequestGuard(): LatestRequestGuard {
  let latest = 0
  return {
    begin() {
      latest += 1
      return latest
    },
    invalidate() {
      latest += 1
    },
    isCurrent(token) {
      return token === latest
    }
  }
}

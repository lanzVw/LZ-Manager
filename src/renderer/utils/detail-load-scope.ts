/**
 * 详情页异步加载的组件生命周期 + 最新请求守卫。
 * begin 返回的判定在 true 时表示“仍激活且仍是当前加载”，调用方必须取反得到 stale；
 * 清理时 deactivate 会使全部在途 token 失效，StrictMode 重新 activate 也不会复活旧请求。
 */
export interface DetailLoadScope {
  activate(): void
  deactivate(): void
  isActive(): boolean
  begin(): () => boolean
  /**
   * 观察当前代而不开启新加载。供已经发起的写操作在 await 后确认组件仍挂载且未被新加载取代；
   * 不能复用 begin，否则写操作自身会作废正在进行的详情加载并让其 loading 无法收尾。
   */
  capture(): () => boolean
}

export function createDetailLoadScope(): DetailLoadScope {
  let active = false
  let latest = 0
  return {
    activate() {
      active = true
      latest += 1
    },
    deactivate() {
      active = false
      latest += 1
    },
    isActive() {
      return active
    },
    begin() {
      const token = ++latest
      return () => active && token === latest
    },
    capture() {
      const token = latest
      return () => active && token === latest
    }
  }
}

/**
 * 详情页写操作的同步单飞守卫。React 的 loading 状态要到下次渲染才禁用按钮，
 * 同一帧内连点或在途时旧闭包被别处调用，都必须在这里立刻拒绝第二次执行。
 */
export function createSingleFlight(): <T>(task: () => Promise<T>) => Promise<T | undefined> {
  let inFlight = false
  return async <T>(task: () => Promise<T>): Promise<T | undefined> => {
    if (inFlight) return undefined
    inFlight = true
    try {
      return await task()
    } finally {
      inFlight = false
    }
  }
}

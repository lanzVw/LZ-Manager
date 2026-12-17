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

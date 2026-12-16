export interface FaultInjectionRule {
  /** 省略则匹配任意方法；可传单个或多个，大小写不敏感 */
  method?: string | string[]
  /** 不含查询串的原始 path 需包含的任一段（数组为任一命中） */
  pathIncludes?: string | string[]
  /** path 需以任一后缀结尾 */
  pathEndsWith?: string | string[]
  /** path 命中任一子串则排除 */
  pathNotIncludes?: string | string[]
  /** 1-based：本规则第 N 次匹配（或 N 列表）才注入；省略则每次匹配都注入 */
  nth?: number | number[]
  /** 最多注入次数；省略不限制 */
  maxInjections?: number
  status: number
  /** 字符串或数字秒数；数字会按字符串发送 */
  retryAfter?: string | number
  headers?: Record<string, string>
  body?: string
}

export interface ProxyRuleInfo {
  id: string
  methods: string[]
  pathIncludes: string[]
  pathEndsWith: string[]
  pathNotIncludes: string[]
  nth: number[] | null
  maxInjections: number | null
  status: number
  retryAfter: string | null
  matchCount: number
  injectedCount: number
}

export interface ProxyEvent {
  seq: number
  at: number
  method: string
  path: string
  attempt: number
  injected: boolean
  status: number | null
  upstreamStatus: number | null
  retryAfter: string | null
  ruleId: string | null
  ruleMatch: number | null
  requestBytes: number
  requestContentLength: number | null
  responseBytes: number
  done: boolean
  completedAt: number | null
  aborted: boolean
  error: string | null
}

export interface ProxyStats {
  total: number
  injected: number
  forwarded: number
  aborted: number
  activeSockets: number
  rules: number
  closed: boolean
}

export class FaultInjectingWebDavProxy {
  /** upstreamBaseUrl 仅保存在内存，不打印；只支持 http/https */
  constructor(upstreamBaseUrl: string)
  readonly port: number
  readonly url: string
  readonly isClosed: boolean
  readonly activeSocketCount: number
  start(): Promise<{ port: number; url: string }>
  addRule(input: FaultInjectionRule): string
  setRules(rules: FaultInjectionRule[]): void
  clearRules(): void
  removeRule(id: string): boolean
  listRules(): ProxyRuleInfo[]
  getEvents(): ProxyEvent[]
  clearEvents(): void
  stats(): ProxyStats
  waitForEvent(predicate: (event: ProxyEvent) => boolean, timeoutMs?: number): Promise<ProxyEvent>
  close(): Promise<void>
}

export function formatProxyEvent(event: ProxyEvent): string

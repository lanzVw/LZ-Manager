import fs from 'fs'
import { toWinLongPath } from './user-paths'

/**
 * 探测目录所在卷对当前用户真实可用的字节数。
 *
 * 为什么失败时返回 null 而不是 0：0 是确定的“已写满”，会映射为空间不足；
 * null 表示无法判断，调用方必须明确拒绝写入，不能把未知量当成空间充足。
 */
export interface DiskSpaceProbeApi {
  statfs?: (target: string) => Promise<unknown>
  statfsSync?: (target: string) => unknown
}

function freeBytesFromStat(stats: unknown): number | null {
  if (!stats || typeof stats !== 'object') return null
  const record = stats as { bavail?: unknown; bsize?: unknown }
  if (typeof record.bavail !== 'number' || typeof record.bsize !== 'number') return null
  if (!Number.isFinite(record.bavail) || !Number.isFinite(record.bsize)) return null
  if (record.bavail < 0 || record.bsize <= 0) return null
  const freeBytes = record.bavail * record.bsize
  return Number.isFinite(freeBytes) && freeBytes >= 0 ? freeBytes : null
}

/** 显式注入值也必须有限且非负，NaN/Infinity 与负数不能用来绕过阈值比较 */
export function isValidFreeDiskBytes(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function defaultProbeApi(): DiskSpaceProbeApi {
  const promises = fs.promises as unknown as {
    statfs?: (target: string) => Promise<unknown>
  }
  const sync = fs as unknown as {
    statfsSync?: (target: string) => unknown
  }
  return {
    ...(typeof promises.statfs === 'function'
      ? { statfs: (target: string) => promises.statfs!.call(fs.promises, target) }
      : {}),
    ...(typeof sync.statfsSync === 'function'
      ? { statfsSync: (target: string) => sync.statfsSync!.call(fs, target) }
      : {})
  }
}

/**
 * 先异步探测，失败或结果畸形时回退到同步 API。
 * 异步返回合法的 0 是确定的已满，不能再用同步结果覆盖。
 */
export async function probeFreeDiskBytes(
  dir: string,
  api?: DiskSpaceProbeApi
): Promise<number | null> {
  const io = api ?? defaultProbeApi()
  const target = toWinLongPath(dir)
  if (typeof io.statfs === 'function') {
    try {
      const freeBytes = freeBytesFromStat(await io.statfs(target))
      if (freeBytes !== null) return freeBytes
    } catch (_) {
      // 某些文件系统不支持异步 statfs；继续尝试同版本的同步入口
    }
  }
  if (typeof io.statfsSync === 'function') {
    try {
      return freeBytesFromStat(io.statfsSync(target))
    } catch (_) {
      return null
    }
  }
  return null
}

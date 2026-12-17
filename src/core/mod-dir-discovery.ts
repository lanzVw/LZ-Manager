import fs from 'fs'
import path from 'path'
import { resolvePathInsideRoot, toWinLongPath } from './user-paths'

/**
 * 本地同名 Mod 副本发现（启用目录、DISABLED_ 目录及历史 DISABLED_DISABLED_ 等半失败残留）。
 * 为什么集中在这里：扫描、云归档清理和本地骨架删除必须对「哪些目录是同一个逻辑 Mod」有同一口径，
 * 否则只识别单个前缀的调用方会在重复前缀残留上跳过清理，甚至把未删除误报为成功。
 */
export function stripDisabledPrefixes(name: string): string {
  let base = name
  while (base.startsWith('DISABLED_')) base = base.slice('DISABLED_'.length)
  return base
}

export interface FindLogicalModDirsOptions {
  /** 默认跟随 Windows 文件系统的大小写不敏感；非 Windows 保持严格匹配 */
  caseInsensitive?: boolean
}

export type LogicalModDirsScan =
  | { ok: true; dirs: string[] }
  | { ok: false; error: string }

/**
 * 返回角色目录下所有逻辑同名的普通目录绝对路径（启用形态优先，其余按名称排序，便于调用方稳定选主目录）。
 * 只读目录项、不跟随符号链接；失败与「确实没有匹配」用 ok 区分，让调用方可以决定是否告警。
 */
export function findLogicalModDirs(
  modRoot: string,
  characterDir: string,
  logicalName: string,
  options: FindLogicalModDirsOptions = {}
): LogicalModDirsScan {
  if (!modRoot || !characterDir || !logicalName) return { ok: true, dirs: [] }
  const caseInsensitive = options.caseInsensitive ?? process.platform === 'win32'
  const wanted = caseInsensitive ? logicalName.toLowerCase() : logicalName
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(toWinLongPath(characterDir), { withFileTypes: true })
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err) }
  }
  const dirs: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const candidateName = stripDisabledPrefixes(entry.name)
    const comparable = caseInsensitive ? candidateName.toLowerCase() : candidateName
    if (comparable !== wanted) continue
    const safeDir = resolvePathInsideRoot(modRoot, path.join(characterDir, entry.name))
    if (safeDir) dirs.push(safeDir)
  }
  const disabledRank = (dir: string): number => (path.basename(dir).startsWith('DISABLED_') ? 1 : 0)
  dirs.sort((a, b) => disabledRank(a) - disabledRank(b) || a.localeCompare(b))
  return { ok: true, dirs }
}

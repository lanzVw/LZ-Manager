import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Copy,
  FileWarning,
  FolderOpen,
  HardDrive,
  RefreshCw,
  Trash2
} from 'lucide-react'
import type { ModStorageDuplicateGroup, ModStorageEntry } from '../../core/types'
import { formatFileSize } from '../utils/gamebanana-format'
import { Badge } from './ui/Badge'
import { Button } from './ui/Button'
import { Modal } from './ui/Modal'
import { CloudDeleteConfirmModal, type CloudDeleteMode } from './CloudDeleteConfirmModal'
import { ScrollContainer } from './ui/ScrollContainer'
import { SegmentedControl } from './ui/SegmentedControl'
import { useToast } from './ui/Toast'
import {
  buildLiveModPathSet,
  computeModsFingerprint,
  createInitialStorageHealthState,
  normalizeModPathKey,
  shouldStartInitialScan,
  storageHealthReducer
} from './storageHealthState'

export interface StorageHealthModalProps {
  isOpen: boolean
  onClose: () => void
  onSelectMod: (modFullPath: string) => void
  onRefreshMods: () => void
  modsData: Record<string, any[]>
  activeGameId?: string
}

type StorageFilterTab = 'all' | 'duplicate' | 'emptyShell' | 'longPath'

function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  }
  return formatFileSize(bytes)
}

export const StorageHealthModal: React.FC<StorageHealthModalProps> = ({
  isOpen,
  onClose,
  onSelectMod,
  onRefreshMods,
  modsData,
  activeGameId
}) => {
  const toast = useToast()
  const [state, dispatch] = useReducer(
    storageHealthReducer,
    activeGameId,
    createInitialStorageHealthState
  )
  const [filterTab, setFilterTab] = useState<StorageFilterTab>('all')
  const [showWarnings, setShowWarnings] = useState<boolean>(false)
  const [showCharTotals, setShowCharTotals] = useState<boolean>(true)
  // 云端备份的本地/远端去留二选一；与 reducer 的 deleteTarget 分开，避免两层确认同时存在
  const [cloudDeleteTarget, setCloudDeleteTarget] = useState<ModStorageEntry | null>(null)

  const scanSeqRef = useRef<number>(0)
  const deleteSeqRef = useRef<number>(0)
  const activeGameIdRef = useRef<string | undefined>(activeGameId)
  activeGameIdRef.current = activeGameId

  const currentFingerprint = useMemo(
    () => computeModsFingerprint(modsData, activeGameId),
    [modsData, activeGameId]
  )
  const liveModPaths = useMemo(() => buildLiveModPathSet(modsData), [modsData])

  // 切换游戏时作废在途扫描与删除状态，并立即重置 scanning，避免新游戏卡在加载态
  useEffect(() => {
    if (state.activeGameId !== activeGameId) {
      dispatch({
        type: 'SWITCH_GAME',
        gameId: activeGameId,
        nextScanSeq: ++scanSeqRef.current,
        nextDeleteSeq: ++deleteSeqRef.current
      })
      setFilterTab('all')
      setShowWarnings(false)
    }
  }, [activeGameId, state.activeGameId])

  const runScan = useCallback(async () => {
    if (state.deleting) return
    const seq = ++scanSeqRef.current
    const fpAtStart = currentFingerprint
    const gameIdAtStart = activeGameId

    dispatch({ type: 'SCAN_START', seq, gameId: gameIdAtStart })
    try {
      const res = await window.flairx.inspectModStorage()
      if (seq !== scanSeqRef.current || activeGameIdRef.current !== gameIdAtStart) return
      if (!res || res.aborted) {
        dispatch({
          type: 'SCAN_ERROR',
          seq,
          gameId: gameIdAtStart,
          errorMsg: '当前游戏未配置 Mod 目录或扫描已切换，请重试',
          clearReport: true
        })
        return
      }
      dispatch({
        type: 'SCAN_SUCCESS',
        seq,
        gameId: gameIdAtStart,
        report: res,
        fingerprint: fpAtStart
      })
    } catch (err: any) {
      if (seq !== scanSeqRef.current || activeGameIdRef.current !== gameIdAtStart) return
      dispatch({
        type: 'SCAN_ERROR',
        seq,
        gameId: gameIdAtStart,
        errorMsg: err?.message || '存储体检扫描失败'
      })
    }
  }, [activeGameId, currentFingerprint, state.deleting])

  // 仅在弹窗首次打开且无报告时按需扫描，不随 modsData 变化自动重扫
  useEffect(() => {
    if (shouldStartInitialScan(isOpen, state, activeGameId)) {
      runScan()
    }
  }, [isOpen, state, activeGameId, runScan])

  const { report, scanning, deleting, errorMsg, deleteTarget, deletedPaths } = state

  const isStale = Boolean(
    report &&
      (state.mutatedSinceScan ||
        (state.scannedFingerprint && state.scannedFingerprint !== currentFingerprint))
  )

  const duplicateEntryCount = useMemo(
    () => (report?.mods || []).filter((m) => m.flags.duplicate).length,
    [report]
  )

  const isEntryExpired = useCallback(
    (entry: ModStorageEntry) => {
      if (deletedPaths[entry.fullPath]) return true
      return !liveModPaths.has(normalizeModPathKey(entry.fullPath))
    },
    [deletedPaths, liveModPaths]
  )

  const handleOpenFolder = async (e: React.MouseEvent, entry: ModStorageEntry) => {
    e.stopPropagation()
    if (isEntryExpired(entry)) {
      toast.warning('目录状态已变化', '请先重新扫描存储体检报告')
      return
    }
    try {
      await window.flairx.openModFolder(entry.fullPath)
    } catch (err: any) {
      toast.error('打开目录失败', err?.message || String(err))
    }
  }

  const handleSelectEntry = (entry: ModStorageEntry) => {
    if (deleting || isEntryExpired(entry)) return
    onClose()
    onSelectMod(entry.fullPath)
  }

  /**
   * 统一执行回收站删除。云端 Mod 未指定 cloudDeleteMode 时主进程会返回 needsCloudConfirm，
   * 这里不提示失败，交给调用方切换到二选一弹窗后带 mode 重试。
   */
  const executeTrash = async (
    target: ModStorageEntry,
    cloudDeleteMode?: CloudDeleteMode
  ): Promise<'success' | 'error' | 'needs_cloud'> => {
    const delSeq = ++deleteSeqRef.current
    const scanSeqAtStart = state.scanSeq
    const gameIdAtStart = activeGameId

    dispatch({
      type: 'DELETE_START',
      delSeq,
      scanSeq: scanSeqAtStart,
      gameId: gameIdAtStart
    })

    try {
      const res = await window.flairx.trashMod(
        target.fullPath,
        cloudDeleteMode ? { cloudDeleteMode } : undefined
      )
      if (
        delSeq !== deleteSeqRef.current ||
        scanSeqAtStart !== scanSeqRef.current ||
        activeGameIdRef.current !== gameIdAtStart
      ) {
        return 'error'
      }
      if (res?.success) {
        dispatch({
          type: 'DELETE_SUCCESS',
          delSeq,
          scanSeq: scanSeqAtStart,
          gameId: gameIdAtStart,
          fullPath: target.fullPath
        })
        toast.success(
          '已移入回收站',
          `${target.characterName} / ${target.modName}（建议重新扫描以更新统计）`
        )
        onRefreshMods()
        return 'success'
      }
      dispatch({ type: 'DELETE_ERROR', delSeq, gameId: gameIdAtStart })
      if (res?.needsCloudConfirm || res?.errorCode === 'MOD_CLOUD_DELETE_CONFIRM_REQUIRED') {
        return 'needs_cloud'
      }
      toast.error('移入回收站失败', res?.error || '未能移入系统回收站，目录已保留')
      return 'error'
    } catch (err: any) {
      if (
        delSeq !== deleteSeqRef.current ||
        activeGameIdRef.current !== gameIdAtStart
      ) {
        return 'error'
      }
      dispatch({ type: 'DELETE_ERROR', delSeq, gameId: gameIdAtStart })
      toast.error('移入回收站失败', err?.message || String(err))
      return 'error'
    }
  }

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting || scanning) return
    const target = deleteTarget
    if (isEntryExpired(target)) {
      dispatch({ type: 'CLOSE_DELETE_CONFIRM' })
      toast.warning('快照已过期', '该 Mod 路径已变更或已被移除，请先重新扫描')
      return
    }

    const outcome = await executeTrash(target)
    if (outcome === 'needs_cloud') {
      dispatch({ type: 'CLOSE_DELETE_CONFIRM' })
      setCloudDeleteTarget(target)
    }
  }

  const handleCloudConfirmDelete = async (mode: CloudDeleteMode) => {
    if (!cloudDeleteTarget || deleting) return
    const target = cloudDeleteTarget
    if (isEntryExpired(target)) {
      setCloudDeleteTarget(null)
      toast.warning('快照已过期', '该 Mod 路径已变更或已被移除，请先重新扫描')
      return
    }
    const outcome = await executeTrash(target, mode)
    if (outcome === 'success' || outcome === 'error') setCloudDeleteTarget(null)
  }

  const renderEntryRow = (entry: ModStorageEntry, keySuffix: string = '') => {
    const isDeleted = Boolean(deletedPaths[entry.fullPath])
    const isPathMissing = !isDeleted && !liveModPaths.has(normalizeModPathKey(entry.fullPath))
    const disabledRow = isDeleted || isPathMissing

    return (
      <div
        key={`${entry.fullPath}${keySuffix}`}
        onClick={() => handleSelectEntry(entry)}
        className={`rounded-xl p-3 transition-all duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] flex items-start justify-between gap-3 ${
          disabledRow
            ? 'bg-black/[0.02] dark:bg-white/[0.025] opacity-55 cursor-not-allowed'
            : 'border border-black/[0.06] bg-surface shadow-cds-sm hover:border-black/[0.12] hover:bg-surface-2/60 dark:border-white/[0.08] dark:hover:border-white/[0.16] cursor-pointer group'
        }`}
      >
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
              {entry.characterName}
            </span>
            <span className="text-xs font-semibold text-text group-hover:text-primary transition-colors truncate max-w-[260px]">
              {entry.modName}
            </span>
            <span
              className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium ${
                entry.enabled
                  ? 'bg-success/10 text-success'
                  : 'bg-black/[0.045] text-text-muted dark:bg-white/[0.07]'
              }`}
            >
              {entry.enabled ? '已启用' : '已停用'}
            </span>
            {entry.isBaseMod && (
              <span className="inline-flex items-center rounded-full bg-accent/10 px-2 py-0.5 text-[10px] font-medium text-accent">
                基底 Mod
              </span>
            )}
            {entry.flags.duplicate && entry.modId && (
              <Badge variant="clay" size="sm">
                重复 #{entry.modId}
              </Badge>
            )}
            {entry.flags.emptyShell && (
              <Badge variant="danger" size="sm">
                可疑空壳
              </Badge>
            )}
            {entry.flags.longPath === 'error' && (
              <Badge variant="danger" size="sm">
                超长路径 {entry.maxPathLength} 字符
              </Badge>
            )}
            {entry.flags.longPath === 'warning' && (
              <Badge variant="clay" size="sm">
                路径预警 {entry.maxPathLength} 字符
              </Badge>
            )}
            {isDeleted && (
              <span className="inline-flex items-center rounded-full bg-black/[0.045] px-2 py-0.5 text-[10px] font-medium text-text-muted dark:bg-white/[0.07]">
                已移入回收站
              </span>
            )}
            {isPathMissing && (
              <Badge variant="clay" size="sm">
                路径已变更，请重扫
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-text-muted font-mono tabular-nums-strict">
            <span>
              体积: <span className="font-semibold text-text">{formatStorageBytes(entry.sizeBytes)}</span>
            </span>
            <span>文件: {entry.fileCount}</span>
            <span>INI: {entry.iniCount}</span>
            <span>最长路径: {entry.maxPathLength} 字符</span>
          </div>

          {entry.flags.emptyShell && (
            <div className="text-[11px] text-danger/90 flex items-center gap-1.5">
              <FileWarning className="w-3.5 h-3.5 shrink-0 align-neg-125" />
              <span>目录内未找到任何 .ini 文件且非基底 Mod（建议先打开目录确认后再处理）</span>
            </div>
          )}

          {entry.flags.longPath !== 'none' && (
            <div
              className={`text-[11px] font-mono truncate ${
                entry.flags.longPath === 'error'
                  ? 'text-danger'
                  : 'text-amber-600 dark:text-amber-400'
              }`}
              title={entry.longestPath}
            >
              最长路径 ({entry.maxPathLength} 字符
              {entry.flags.longPath === 'error' ? ' ≥259 危险' : ' ≥240 预警'}): {entry.longestPath}
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0 pt-0.5">
          {!disabledRow && (
            <>
              <Button
                variant="secondary"
                size="xs"
                onClick={(e) => handleOpenFolder(e, entry)}
                disabled={deleting}
                title="在资源管理器中打开 Mod 目录"
                icon={<FolderOpen className="w-3.5 h-3.5 text-primary" />}
              >
                打开目录
              </Button>
              <Button
                variant="danger"
                size="xs"
                onClick={(e) => {
                  e.stopPropagation()
                  // 已归档条目本地只剩骨架，直接进入云端二选一，避免先弹一次普通确认再被主进程拦截
                  if (entry.cloudArchived) setCloudDeleteTarget(entry)
                  else dispatch({ type: 'OPEN_DELETE_CONFIRM', entry })
                }}
                disabled={scanning || deleting}
                title="将该 Mod 移入系统回收站（需二次确认，失败绝不永久删除）"
                icon={<Trash2 className="w-3.5 h-3.5" />}
              >
                回收站
              </Button>
              <ChevronRight className="w-4 h-4 text-text-muted group-hover:text-primary group-hover:translate-x-0.5 transition-all align-neg-125" />
            </>
          )}
        </div>
      </div>
    )
  }

  const renderDuplicateGroups = (groups: ModStorageDuplicateGroup[]) => {
    if (groups.length === 0) {
      return (
        <div className="py-10 flex flex-col items-center justify-center text-center space-y-2">
          <CheckCircle2 className="w-8 h-8 text-emerald-500" />
          <div className="text-xs font-semibold text-text">未发现同 modId 重复安装</div>
          <p className="text-[11px] text-text-muted">仅基于有效的 GameBanana modId 判重，本地手工 Mod 不会误报。</p>
        </div>
      )
    }

    return (
      <div className="space-y-3">
        {groups.map((group) => {
          const groupBytes = group.entries.reduce((sum, item) => sum + item.sizeBytes, 0)
          return (
            <div
              key={group.modId}
              className="rounded-xl border border-amber-500/20 bg-amber-500/[0.07] p-3 space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-text">
                  <Copy className="w-3.5 h-3.5 text-amber-500 align-neg-125" />
                  <span>modId #{group.modId}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <Badge variant="clay" size="sm">
                    重复 {group.entries.length} 份
                  </Badge>
                  <Badge variant="default" size="sm">
                    合计 {formatStorageBytes(groupBytes)}
                  </Badge>
                </div>
              </div>
              <div className="space-y-2">
                {group.entries.map((entry) => renderEntryRow(entry, `-dup-${group.modId}`))}
              </div>
            </div>
          )
        })}
      </div>
    )
  }

  const filteredList = useMemo(() => {
    if (!report) return []
    if (filterTab === 'emptyShell') return report.emptyShells
    if (filterTab === 'longPath') return report.longPaths
    return report.mods
  }, [report, filterTab])

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={() => {
          if (deleteTarget || deleting) return
          onClose()
        }}
        maxWidth="max-w-4xl"
        className="max-h-[calc(100vh-2rem)] overflow-y-auto"
        title={
          <span className="flex items-center space-x-2">
            <HardDrive className="w-4 h-4 text-primary align-neg-125" />
            <span>Mod 存储体检</span>
          </span>
        }
        titleHint="按需统计当前游戏 Mods 目录体积排行、同 modId 重复安装、可疑空壳与 Windows 长路径风险"
        cancelText="关闭"
        footerStart={
          report ? (
            <span className="text-[11px] text-text-muted font-mono tabular-nums-strict">
              上次扫描: {new Date(report.scannedAt).toLocaleTimeString()}
            </span>
          ) : null
        }
      >
        <div className="space-y-3">
          {/* 顶部总览与重新扫描 */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl bg-black/[0.025] p-3 dark:bg-white/[0.03]">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-baseline gap-1 rounded-lg bg-primary/10 px-2.5 py-1 text-[11px] text-primary">
                总占用:
                <span className="font-semibold tabular-nums-strict">
                  {formatStorageBytes(report?.totalSize ?? 0)}
                </span>
              </span>
              <span className="inline-flex items-baseline gap-1 rounded-lg bg-black/[0.035] px-2.5 py-1 text-[11px] text-text-muted dark:bg-white/[0.05]">
                Mod:
                <span className="font-semibold tabular-nums-strict text-text">{report?.modCount ?? 0}</span>
              </span>
              <span className="inline-flex items-baseline gap-1 rounded-lg bg-success/10 px-2.5 py-1 text-[11px] text-success">
                已启用:
                <span className="font-semibold tabular-nums-strict">{report?.enabledModCount ?? 0}</span>
              </span>
              <span className="inline-flex items-baseline gap-1 rounded-lg bg-black/[0.035] px-2.5 py-1 text-[11px] text-text-muted dark:bg-white/[0.05]">
                文件数:
                <span className="font-semibold tabular-nums-strict text-text">{report?.totalFiles ?? 0}</span>
              </span>
            </div>

            <Button
              variant="secondary"
              size="sm"
              onClick={runScan}
              loading={scanning}
              disabled={deleting}
              icon={<RefreshCw className="w-3.5 h-3.5 text-primary" />}
            >
              {scanning ? '正在扫描...' : '重新扫描'}
            </Button>
          </div>

          {/* 列表变化过期提示 */}
          {isStale && !scanning && (
            <div className="flex items-center justify-between gap-3 px-3.5 py-2 rounded-xl border border-amber-500/20 bg-amber-500/[0.07] text-amber-700 dark:text-amber-300 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 shrink-0 text-amber-500" />
                <span className="truncate">
                  检测到 Mod 列表或目录已变动，当前体检报告可能已过期，建议重新扫描。
                </span>
              </div>
              <Button variant="secondary" size="xs" onClick={runScan} disabled={deleting} className="shrink-0">
                立即重扫
              </Button>
            </div>
          )}

          {/* 按角色汇总占用 */}
          {report && report.characterTotals.length > 0 && (
            <div className="rounded-xl bg-black/[0.025] px-3 py-2 space-y-1.5 dark:bg-white/[0.03]">
              <div className="flex items-center justify-between text-[11px] tabular-nums-strict">
                <span className="font-semibold text-text">
                  角色占用汇总 ({report.characterTotals.length} 个角色)
                </span>
                <button
                  type="button"
                  onClick={() => setShowCharTotals((prev) => !prev)}
                  className="text-text-muted hover:text-primary cursor-pointer"
                >
                  {showCharTotals ? '收起' : '展开'}
                </button>
              </div>
              {showCharTotals && (
                <div className="flex flex-wrap gap-1.5 max-h-20 overflow-y-auto pr-1">
                  {report.characterTotals.map((ct) => (
                    <span
                      key={ct.characterName}
                      className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-black/[0.04] text-[11px] text-text tabular-nums-strict dark:bg-white/[0.06]"
                    >
                      <span className="font-semibold">{ct.characterName}</span>
                      <span className="text-text-muted font-mono">
                        {ct.modCount}个 · {formatStorageBytes(ct.sizeBytes)}
                      </span>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 异常警告 */}
          {report && report.warnings.length > 0 && (
            <div className="rounded-xl bg-black/[0.025] px-3.5 py-2 text-xs dark:bg-white/[0.03]">
              <button
                type="button"
                onClick={() => setShowWarnings((prev) => !prev)}
                className="w-full flex items-center justify-between text-left text-amber-600 dark:text-amber-400 font-medium cursor-pointer"
              >
                <span>扫描过程中有 {report.warnings.length} 条读取异常（已跳过）</span>
                <span className="text-[11px] underline">{showWarnings ? '收起' : '查看'}</span>
              </button>
              {showWarnings && (
                <ul className="mt-2 space-y-1 max-h-24 overflow-y-auto text-[11px] font-mono text-text-muted">
                  {report.warnings.map((w, i) => (
                    <li key={i} className="truncate" title={w}>
                      {w}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* 筛选栏 */}
          {report && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <SegmentedControl<StorageFilterTab>
                size="sm"
                value={filterTab}
                onChange={setFilterTab}
                items={[
                  { id: 'all', label: `全部 (${report.mods.length})` },
                  { id: 'duplicate', label: `重复 (${report.duplicateGroups.length}组/${duplicateEntryCount})` },
                  { id: 'emptyShell', label: `可疑空壳 (${report.emptyShells.length})` },
                  { id: 'longPath', label: `长路径 (${report.longPaths.length})` }
                ]}
              />
              <span className="text-[11px] text-text-muted">
                按体积降序排列 · 点击条目可跳转 Mod 详情
              </span>
            </div>
          )}

          {/* 主体列表 */}
          <ScrollContainer className="max-h-[48vh] pr-1 space-y-2">
            {scanning && !report ? (
              <div className="py-12 flex flex-col items-center justify-center text-text-muted space-y-2.5">
                <RefreshCw className="w-7 h-7 animate-spin text-primary" />
                <span className="text-xs font-medium">正在统计 Mod 磁盘占用与目录健康状态...</span>
              </div>
            ) : errorMsg ? (
              <div className="py-10 flex flex-col items-center justify-center text-center space-y-2 text-danger">
                <AlertTriangle className="w-7 h-7" />
                <span className="text-xs font-medium">{errorMsg}</span>
              </div>
            ) : report && filterTab === 'duplicate' ? (
              renderDuplicateGroups(report.duplicateGroups)
            ) : report && filteredList.length === 0 ? (
              <div className="py-10 flex flex-col items-center justify-center text-center space-y-2">
                <CheckCircle2 className="w-8 h-8 text-emerald-500" />
                <div className="text-xs font-semibold text-text">
                  {filterTab === 'emptyShell'
                    ? '未发现可疑空壳目录'
                    : filterTab === 'longPath'
                    ? '未发现超长路径风险（均小于 240 字符）'
                    : '当前游戏 Mods 目录下暂无 Mod'}
                </div>
              </div>
            ) : report ? (
              <div className="space-y-2">
                {filteredList.map((entry) => renderEntryRow(entry))}
              </div>
            ) : null}
          </ScrollContainer>
        </div>
      </Modal>

      {/* 移入回收站二次确认弹窗 */}
      <Modal
        isOpen={Boolean(deleteTarget)}
        onClose={() => dispatch({ type: 'CLOSE_DELETE_CONFIRM' })}
        variant="danger"
        maxWidth="max-w-md"
        title="确认移入回收站"
        confirmText="确认移入回收站"
        cancelText="取消"
        loading={deleting}
        onConfirm={handleConfirmDelete}
        description={
          deleteTarget
            ? `${isStale ? '⚠ 注意：列表在扫描后已变化，建议先重扫再删除。\n\n' : ''}确定将【${deleteTarget.characterName} / ${deleteTarget.modName}】移入系统回收站吗？（若回收站不可用将取消操作，绝不永久删除）\n目录：${deleteTarget.fullPath}\n占用：${formatStorageBytes(deleteTarget.sizeBytes)}（含 ${deleteTarget.fileCount} 个文件）`
            : undefined
        }
      />
      {cloudDeleteTarget && (
        <CloudDeleteConfirmModal
          modName={`${cloudDeleteTarget.characterName} / ${cloudDeleteTarget.modName}`}
          archived={Boolean(cloudDeleteTarget.cloudArchived)}
          busy={deleting}
          onCancel={() => { if (!deleting) setCloudDeleteTarget(null) }}
          onChoose={(mode) => { void handleCloudConfirmDelete(mode) }}
        />
      )}
    </>
  )
}

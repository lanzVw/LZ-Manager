import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import type { ModStorageDuplicateGroup, ModStorageEntry, ModStorageReport } from '../../core/types'
import { formatFileSize } from '../utils/gamebanana-format'
import { Badge } from './ui/Badge'
import { Button } from './ui/Button'
import { Modal } from './ui/Modal'
import { ScrollContainer } from './ui/ScrollContainer'
import { SegmentedControl } from './ui/SegmentedControl'
import { useToast } from './ui/Toast'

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

function computeModsFingerprint(modsData: Record<string, any[]>, gameId?: string): string {
  const parts: string[] = [gameId || '']
  const chars = Object.keys(modsData).sort()
  for (const charName of chars) {
    const mods = modsData[charName] || []
    for (const m of mods) {
      parts.push(`${charName}::${m.fullPath}::${m.enabled ? 1 : 0}::${m.mtime || 0}`)
    }
  }
  return parts.join('|')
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
  const [report, setReport] = useState<ModStorageReport | null>(null)
  const [scannedFingerprint, setScannedFingerprint] = useState<string>('')
  const [scannedGameId, setScannedGameId] = useState<string | undefined>(activeGameId)
  const [scanning, setScanning] = useState<boolean>(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [filterTab, setFilterTab] = useState<StorageFilterTab>('all')
  const [showWarnings, setShowWarnings] = useState<boolean>(false)
  const [showCharTotals, setShowCharTotals] = useState<boolean>(true)
  const [mutatedSinceScan, setMutatedSinceScan] = useState<boolean>(false)
  const [deletedPaths, setDeletedPaths] = useState<Record<string, boolean>>({})
  const [deleteTarget, setDeleteTarget] = useState<ModStorageEntry | null>(null)
  const [deleting, setDeleting] = useState<boolean>(false)
  const scanSeqRef = useRef<number>(0)

  const currentFingerprint = useMemo(
    () => computeModsFingerprint(modsData, activeGameId),
    [modsData, activeGameId]
  )

  useEffect(() => {
    if (scannedGameId !== activeGameId) {
      scanSeqRef.current++
      setReport(null)
      setScannedFingerprint('')
      setErrorMsg(null)
      setFilterTab('all')
      setShowWarnings(false)
      setMutatedSinceScan(false)
      setDeletedPaths({})
      setDeleteTarget(null)
      setScannedGameId(activeGameId)
    }
  }, [activeGameId, scannedGameId])

  const runScan = useCallback(async () => {
    const seq = ++scanSeqRef.current
    const fpAtStart = currentFingerprint
    const gameIdAtStart = activeGameId
    setScanning(true)
    setErrorMsg(null)
    try {
      const res = await window.flairx.inspectModStorage()
      if (seq !== scanSeqRef.current) return
      if (!res) {
        setReport(null)
        setErrorMsg('当前游戏未配置 Mod 目录，无法执行存储体检')
        return
      }
      setReport(res)
      setScannedFingerprint(fpAtStart)
      setScannedGameId(gameIdAtStart)
      setMutatedSinceScan(false)
      setDeletedPaths({})
    } catch (err: any) {
      if (seq !== scanSeqRef.current) return
      setErrorMsg(err?.message || '存储体检扫描失败')
    } finally {
      if (seq === scanSeqRef.current) {
        setScanning(false)
      }
    }
  }, [activeGameId, currentFingerprint])

  // 仅在弹窗首次打开且无报告时按需扫描，不随 modsData 变化自动重扫
  useEffect(() => {
    if (isOpen && !report && !scanning && !errorMsg) {
      runScan()
    }
  }, [isOpen, report, scanning, errorMsg, runScan])

  const isStale = Boolean(
    report &&
      (mutatedSinceScan || (scannedFingerprint && scannedFingerprint !== currentFingerprint))
  )

  const duplicateEntryCount = useMemo(
    () => (report?.mods || []).filter((m) => m.flags.duplicate).length,
    [report]
  )

  const handleOpenFolder = async (e: React.MouseEvent, entry: ModStorageEntry) => {
    e.stopPropagation()
    try {
      await window.flairx.openModFolder(entry.fullPath)
    } catch (err: any) {
      toast.error('打开目录失败', err?.message || String(err))
    }
  }

  const handleSelectEntry = (entry: ModStorageEntry) => {
    if (deletedPaths[entry.fullPath]) return
    onClose()
    onSelectMod(entry.fullPath)
  }

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      const res = await window.flairx.deleteMod(deleteTarget.fullPath)
      if (res?.success) {
        setDeletedPaths((prev) => ({ ...prev, [deleteTarget.fullPath]: true }))
        setMutatedSinceScan(true)
        toast.success(
          res.recycled ? '已移入回收站' : '已删除 Mod 目录',
          `${deleteTarget.characterName} / ${deleteTarget.modName}（建议重新扫描以更新统计）`
        )
        setDeleteTarget(null)
        onRefreshMods()
      } else {
        toast.error('移入回收站失败', res?.error || '未知错误')
      }
    } catch (err: any) {
      toast.error('移入回收站失败', err?.message || String(err))
    } finally {
      setDeleting(false)
    }
  }

  const renderEntryRow = (entry: ModStorageEntry, keySuffix: string = '') => {
    const isDeleted = Boolean(deletedPaths[entry.fullPath])
    return (
      <div
        key={`${entry.fullPath}${keySuffix}`}
        onClick={() => handleSelectEntry(entry)}
        className={`rounded-xl border p-3 transition-all flex items-start justify-between gap-3 ${
          isDeleted
            ? 'bg-surface-2/40 border-border/50 opacity-55 cursor-not-allowed'
            : 'bg-surface hover:bg-surface-2 border-border/80 hover:border-primary/40 cursor-pointer group'
        }`}
      >
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="primary" size="sm">
              {entry.characterName}
            </Badge>
            <span className="text-xs font-bold text-text group-hover:text-primary transition-colors truncate max-w-[260px]">
              {entry.modName}
            </span>
            <Badge variant={entry.enabled ? 'success' : 'default'} size="sm">
              {entry.enabled ? '已启用' : '已停用'}
            </Badge>
            {entry.isBaseMod && (
              <Badge variant="accent" size="sm">
                基底 Mod
              </Badge>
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
              <Badge variant="default" size="sm">
                已移除
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-text-muted font-mono">
            <span>
              体积: <strong className="text-text">{formatStorageBytes(entry.sizeBytes)}</strong>
            </span>
            <span>文件: {entry.fileCount}</span>
            <span>INI: {entry.iniCount}</span>
            <span>最长路径: {entry.maxPathLength} 字符</span>
          </div>

          {entry.flags.emptyShell && (
            <div className="text-[11px] text-danger/90 flex items-center gap-1.5">
              <FileWarning className="w-3.5 h-3.5 shrink-0" />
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
          {!isDeleted && (
            <>
              <Button
                variant="secondary"
                size="xs"
                onClick={(e) => handleOpenFolder(e, entry)}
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
                  setDeleteTarget(entry)
                }}
                title="将该 Mod 移入系统回收站（需二次确认）"
                icon={<Trash2 className="w-3.5 h-3.5" />}
              >
                回收站
              </Button>
              <ChevronRight className="w-4 h-4 text-text-muted group-hover:text-primary group-hover:translate-x-0.5 transition-all" />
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
          <div className="text-xs font-bold text-text">未发现同 modId 重复安装</div>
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
              className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-bold text-text">
                  <Copy className="w-3.5 h-3.5 text-amber-500" />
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
        title={
          <span className="flex items-center space-x-2">
            <HardDrive className="w-4 h-4 text-primary" />
            <span>Mod 存储体检</span>
          </span>
        }
        titleHint="按需统计当前游戏 Mods 目录体积排行、同 modId 重复安装、可疑空壳与 Windows 长路径风险"
        cancelText="关闭"
        footerStart={
          report ? (
            <span className="text-[11px] text-text-muted font-mono">
              上次扫描: {new Date(report.scannedAt).toLocaleTimeString()}
            </span>
          ) : null
        }
      >
        <div className="space-y-3">
          {/* 顶部总览与重新扫描 */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 p-3 rounded-xl bg-surface-2/60 border border-border/80">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="primary" size="md">
                总占用: <strong>{formatStorageBytes(report?.totalSize ?? 0)}</strong>
              </Badge>
              <Badge variant="default" size="md">
                Mod: <strong className="text-text">{report?.modCount ?? 0}</strong>
              </Badge>
              <Badge variant="success" size="md">
                已启用: <strong>{report?.enabledModCount ?? 0}</strong>
              </Badge>
              <Badge variant="default" size="md">
                文件数: <strong className="text-text">{report?.totalFiles ?? 0}</strong>
              </Badge>
            </div>

            <Button
              variant="secondary"
              size="sm"
              onClick={runScan}
              loading={scanning}
              icon={<RefreshCw className="w-3.5 h-3.5 text-primary" />}
            >
              {scanning ? '正在扫描...' : '重新扫描'}
            </Button>
          </div>

          {/* 列表变化过期提示 */}
          {isStale && !scanning && (
            <div className="flex items-center justify-between gap-3 px-3.5 py-2 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-700 dark:text-amber-300 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 shrink-0 text-amber-500" />
                <span className="truncate">
                  检测到 Mod 列表或目录已变动，当前体检报告可能已过期，建议重新扫描。
                </span>
              </div>
              <Button variant="secondary" size="xs" onClick={runScan} className="shrink-0">
                立即重扫
              </Button>
            </div>
          )}

          {/* 按角色汇总占用 */}
          {report && report.characterTotals.length > 0 && (
            <div className="rounded-xl border border-border/70 bg-surface-2/40 px-3 py-2 space-y-1.5">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-bold text-text">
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
                      className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] bg-surface border border-border/70 text-text"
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
            <div className="rounded-xl bg-surface-2/70 border border-border/80 px-3.5 py-2 text-xs">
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
                <div className="text-xs font-bold text-text">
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
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
        variant="danger"
        maxWidth="max-w-md"
        title="确认移入回收站"
        confirmText="确认移入回收站"
        cancelText="取消"
        loading={deleting}
        onConfirm={handleConfirmDelete}
        description={
          deleteTarget
            ? `确定将【${deleteTarget.characterName} / ${deleteTarget.modName}】移入系统回收站吗？\n目录：${deleteTarget.fullPath}\n占用：${formatStorageBytes(deleteTarget.sizeBytes)}（含 ${deleteTarget.fileCount} 个文件）`
            : undefined
        }
      />
    </>
  )
}

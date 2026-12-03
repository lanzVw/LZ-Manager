import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  FileCode2,
  Keyboard,
  RefreshCw,
  ShieldAlert
} from 'lucide-react'
import type { HotkeyConflictBinding, HotkeyConflictGroup } from '../../core/types'
import { isModifierKey } from '../overlay/hotkeyPresentation'
import { Badge } from './ui/Badge'
import { Button } from './ui/Button'
import { Modal } from './ui/Modal'
import { ScrollContainer } from './ui/ScrollContainer'
import {
  createInitialHotkeyConflictState,
  hotkeyConflictReducer,
  shouldStartHotkeyScan
} from './hotkeyConflictState'

export interface HotkeyConflictModalProps {
  isOpen: boolean
  onClose: () => void
  onSelectMod: (modFullPath: string) => void
  modsData: Record<string, any[]>
  activeGameId?: string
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

function renderKeyChips(keys: string[], negatedModifiers?: string[]) {
  const negated = negatedModifiers || []
  return (
    <div className="flex flex-wrap items-center gap-1">
      {negated.map((neg) => (
        <span
          key={neg}
          className="px-1.5 py-0.5 rounded-md text-[10px] font-mono bg-amber-500/12 text-amber-600 dark:text-amber-400 font-medium"
          title="否定修饰键约束"
        >
          !{neg}
        </span>
      ))}
      {keys.map((k, idx) => (
        <React.Fragment key={`${k}-${idx}`}>
          {idx > 0 && (
            <span aria-hidden="true" className="text-[10px] text-text-muted/60 select-none">
              +
            </span>
          )}
          <kbd
            className={isModifierKey(k) ? 'detail-kbd opacity-75' : 'detail-kbd'}
          >
            {k}
          </kbd>
        </React.Fragment>
      ))}
    </div>
  )
}

function renderGroupKeyHeader(group: HotkeyConflictGroup) {
  if (group.severity === 'exact' && group.bindings.length > 0) {
    const first = group.bindings[0]
    return renderKeyChips(first.keys, first.negatedModifiers)
  }

  // potential 组可能包含两种不同修饰组合，按 signature 去重展示每组按键 chips
  const seen = new Set<string>()
  const uniqueCombos: Array<{ sig: string; keys: string[]; negated: string[] }> = []
  for (const b of group.bindings) {
    if (seen.has(b.signature)) continue
    seen.add(b.signature)
    uniqueCombos.push({ sig: b.signature, keys: b.keys, negated: b.negatedModifiers })
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {uniqueCombos.map((combo, idx) => (
        <React.Fragment key={combo.sig}>
          {idx > 0 && <span className="text-[11px] font-mono text-text-muted px-0.5">/</span>}
          {renderKeyChips(combo.keys, combo.negated)}
        </React.Fragment>
      ))}
    </div>
  )
}

export const HotkeyConflictModal: React.FC<HotkeyConflictModalProps> = ({
  isOpen,
  onClose,
  onSelectMod,
  modsData,
  activeGameId
}) => {
  const [state, dispatch] = useReducer(
    hotkeyConflictReducer,
    activeGameId,
    createInitialHotkeyConflictState
  )
  const [showWarnings, setShowWarnings] = useState<boolean>(false)
  const scanSeqRef = useRef<number>(0)
  const activeGameIdRef = useRef<string | undefined>(activeGameId)
  activeGameIdRef.current = activeGameId

  const currentFingerprint = useMemo(
    () => computeModsFingerprint(modsData, activeGameId),
    [modsData, activeGameId]
  )

  // 切换游戏时作废旧报告并复位 scanning，避免旧请求迟到后永久卡在加载态
  useEffect(() => {
    if (state.activeGameId !== activeGameId) {
      setShowWarnings(false)
      dispatch({
        type: 'SWITCH_GAME',
        gameId: activeGameId,
        nextSeq: ++scanSeqRef.current
      })
    }
  }, [activeGameId, state.activeGameId])

  const runScan = useCallback(async () => {
    const seq = ++scanSeqRef.current
    const fpAtStart = currentFingerprint
    const gameIdAtStart = activeGameId
    dispatch({ type: 'SCAN_START' })
    try {
      const res = await window.flairx.detectHotkeyConflicts()
      if (seq !== scanSeqRef.current || activeGameIdRef.current !== gameIdAtStart) return
      if (!res) {
        dispatch({
          type: 'SCAN_SUCCESS',
          gameId: gameIdAtStart,
          report: null,
          fingerprint: '',
          errorMsg: '当前游戏未配置 Mod 目录，无法扫描热键冲突'
        })
        return
      }
      dispatch({
        type: 'SCAN_SUCCESS',
        gameId: gameIdAtStart,
        report: res,
        fingerprint: fpAtStart
      })
    } catch (err: any) {
      if (seq !== scanSeqRef.current || activeGameIdRef.current !== gameIdAtStart) return
      dispatch({
        type: 'SCAN_ERROR',
        gameId: gameIdAtStart,
        errorMsg: err?.message || '热键冲突扫描失败'
      })
    }
  }, [activeGameId, currentFingerprint])

  // 仅在弹窗打开且尚无报告时首次扫描；绝不随 modsData 变化自动重扫
  useEffect(() => {
    if (shouldStartHotkeyScan(isOpen, state, activeGameId)) {
      runScan()
    }
  }, [isOpen, state, activeGameId, runScan])

  const { report, scanning, errorMsg } = state
  const scannedFingerprint = state.scannedFingerprint

  const isStale = Boolean(report && scannedFingerprint && scannedFingerprint !== currentFingerprint)

  const exactGroups = useMemo(
    () => (report?.groups || []).filter((g) => g.severity === 'exact'),
    [report]
  )
  const potentialGroups = useMemo(
    () => (report?.groups || []).filter((g) => g.severity === 'potential'),
    [report]
  )

  const handleSelectBinding = (binding: HotkeyConflictBinding) => {
    onClose()
    onSelectMod(binding.modFullPath)
  }

  const renderGroupCard = (group: HotkeyConflictGroup, idx: number) => {
    const modCount = new Set(group.bindings.map((b) => b.modFullPath)).size
    const isExact = group.severity === 'exact'

    return (
      <div
        key={`${group.severity}-${group.keyLabel}-${idx}`}
        className={`rounded-xl border p-3.5 space-y-2.5 transition-colors ${
          isExact
            ? 'border-danger/20 bg-danger/[0.04]'
            : 'border-amber-500/20 bg-amber-500/[0.05]'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex items-center gap-2">
            {renderGroupKeyHeader(group)}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Badge variant={isExact ? 'danger' : 'clay'} size="sm">
              {isExact ? '确定冲突' : '可能冲突'}
            </Badge>
            <span className="inline-flex items-center rounded-full bg-black/[0.045] px-2 py-0.5 text-[10px] font-medium text-text-muted tabular-nums-strict dark:bg-white/[0.07]">
              涉及 {modCount} 个 Mod · {group.bindings.length} 处绑定
            </span>
          </div>
        </div>

        <div className="space-y-1.5">
          {group.bindings.map((b, bIdx) => (
            <button
              key={`${b.modFullPath}-${b.iniFile}-${b.line}-${bIdx}`}
              type="button"
              onClick={() => handleSelectBinding(b)}
              className="w-full text-left px-3 py-2 rounded-lg bg-surface/95 hover:bg-surface border border-black/[0.05] dark:border-white/[0.07] shadow-cds-sm hover:border-black/[0.12] dark:hover:border-white/[0.14] transition-all duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] cursor-pointer flex items-center justify-between gap-3 group"
              title={`点击查看「${b.modName}」详情`}
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
                    {b.characterName}
                  </span>
                  <span className="text-xs font-semibold text-text group-hover:text-primary transition-colors truncate">
                    {b.modName}
                  </span>
                  <span className="rounded bg-black/[0.045] px-1.5 py-0.5 font-mono text-[11px] text-text-muted dark:bg-white/[0.07] truncate max-w-[220px]">
                    [{b.section}]
                  </span>
                </div>
                <div className="flex items-center gap-2 text-[11px] text-text-muted font-mono tabular-nums-strict">
                  <FileCode2 className="w-3 h-3 shrink-0 text-text-muted/80 align-neg-125" />
                  <span className="truncate">
                    {b.iniFile}:{b.line}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {!isExact && renderKeyChips(b.keys, b.negatedModifiers)}
                <ChevronRight className="w-4 h-4 text-text-muted group-hover:text-primary group-hover:translate-x-0.5 transition-all align-neg-125" />
              </div>
            </button>
          ))}
        </div>
      </div>
    )
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="max-w-3xl"
      className="max-h-[calc(100vh-2rem)] overflow-y-auto"
      title={
        <span className="flex items-center space-x-2">
          <Keyboard className="w-4 h-4 text-primary align-neg-125" />
          <span>全库热键冲突检测</span>
        </span>
      }
      titleHint="扫描当前游戏所有已启用 Mod 的 .ini 按键绑定，仅检测跨 Mod 之间的冲突"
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
        {/* 顶部统计与重扫控制栏 */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl bg-black/[0.025] p-3 dark:bg-white/[0.03]">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-baseline gap-1 rounded-lg bg-black/[0.035] px-2.5 py-1 text-[11px] text-text-muted dark:bg-white/[0.05]">
              已启用 Mod:
              <span className="font-semibold tabular-nums-strict text-text">{report?.enabledModCount ?? 0}</span>
            </span>
            <span className="inline-flex items-baseline gap-1 rounded-lg bg-black/[0.035] px-2.5 py-1 text-[11px] text-text-muted dark:bg-white/[0.05]">
              扫描 INI:
              <span className="font-semibold tabular-nums-strict text-text">{report?.scannedIniCount ?? 0}</span>
            </span>
            <span
              className={`inline-flex items-baseline gap-1 rounded-lg px-2.5 py-1 text-[11px] ${
                report && report.groups.length > 0
                  ? 'bg-danger/10 text-danger'
                  : 'bg-success/10 text-success'
              }`}
            >
              冲突组:
              <span className="font-semibold tabular-nums-strict">{report?.groups.length ?? 0}</span>
            </span>
          </div>

          <Button
            variant="secondary"
            size="sm"
            onClick={runScan}
            loading={scanning}
            icon={<RefreshCw className="w-3.5 h-3.5 text-primary align-neg-125" />}
          >
            {scanning ? '正在扫描...' : '重新扫描'}
          </Button>
        </div>

        {/* 列表变动过期提示 */}
        {isStale && !scanning && (
          <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl border border-amber-500/20 bg-amber-500/[0.07] text-amber-700 dark:text-amber-300 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="w-4 h-4 shrink-0 text-amber-500 align-neg-125" />
              <span className="truncate">
                检测到 Mod 列表或启停状态已变化，当前报告可能已过期，建议重新扫描。
              </span>
            </div>
            <Button variant="secondary" size="xs" onClick={runScan} className="shrink-0">
              立即重扫
            </Button>
          </div>
        )}

        {/* 文件读取告警 */}
        {report && report.warnings.length > 0 && (
          <div className="rounded-xl bg-black/[0.025] px-3.5 py-2 text-xs dark:bg-white/[0.03]">
            <button
              type="button"
              onClick={() => setShowWarnings((prev) => !prev)}
              className="w-full flex items-center justify-between text-left text-amber-600 dark:text-amber-400 font-medium tabular-nums-strict cursor-pointer"
            >
              <span>扫描过程中有 {report.warnings.length} 个文件读取异常（已跳过）</span>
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

        {/* 主体报告列表 */}
        <ScrollContainer className="max-h-[55vh] pr-1 space-y-4">
          {scanning && !report ? (
            <div className="py-12 flex flex-col items-center justify-center text-text-muted space-y-2.5">
              <RefreshCw className="w-7 h-7 animate-spin text-primary align-neg-125" />
              <span className="text-xs font-medium">正在跨角色扫描已启用 Mod 的热键配置...</span>
            </div>
          ) : errorMsg ? (
            <div className="py-10 flex flex-col items-center justify-center text-center space-y-2 text-danger">
              <AlertTriangle className="w-7 h-7 align-neg-125" />
              <span className="text-xs font-medium">{errorMsg}</span>
            </div>
          ) : report && report.enabledModCount === 0 ? (
            <div className="py-12 flex flex-col items-center justify-center text-center space-y-2">
              <Keyboard className="w-9 h-9 stroke-[1.2] text-text-muted/60 align-neg-125" />
              <div className="text-sm font-semibold text-text">当前游戏暂无已启用的 Mod</div>
              <p className="text-xs text-text-muted max-w-md">
                启用 Mod 后再重新扫描，才能检查跨 Mod 的按键绑定冲突。
              </p>
            </div>
          ) : report && report.groups.length === 0 ? (
            <div className="py-12 flex flex-col items-center justify-center text-center space-y-2">
              <CheckCircle2 className="w-9 h-9 text-emerald-500 align-neg-125" />
              <div className="text-sm font-semibold text-text">未发现跨 Mod 热键冲突</div>
              <p className="text-xs text-text-muted max-w-md">
                已检查 {report.enabledModCount} 个启用 Mod（共 {report.scannedIniCount} 个 INI 文件），所有按键绑定相互兼容。
              </p>
            </div>
          ) : report ? (
            <div className="space-y-5">
              {exactGroups.length > 0 && (
                <section className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-xs font-semibold text-danger">
                      <ShieldAlert className="w-4 h-4 shrink-0 align-neg-125" />
                      <span>确定冲突 ({exactGroups.length})</span>
                    </div>
                    <span className="text-[11px] text-text-muted">
                      主键与修饰键条件完全一致，游戏内按键会同时触发多个 Mod
                    </span>
                  </div>
                  <div className="space-y-2.5">
                    {exactGroups.map((g, i) => renderGroupCard(g, i))}
                  </div>
                </section>
              )}

              {potentialGroups.length > 0 && (
                <section className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-xs font-semibold text-amber-600 dark:text-amber-400">
                      <AlertTriangle className="w-4 h-4 shrink-0 align-neg-125" />
                      <span>可能冲突 ({potentialGroups.length})</span>
                    </div>
                    <span className="text-[11px] text-text-muted">
                      主键相同且修饰键范围存在包含关系（如 Ctrl 与 L-Ctrl），特定按法下可能重叠
                    </span>
                  </div>
                  <div className="space-y-2.5">
                    {potentialGroups.map((g, i) => renderGroupCard(g, i))}
                  </div>
                </section>
              )}
            </div>
          ) : null}
        </ScrollContainer>
      </div>
    </Modal>
  )
}

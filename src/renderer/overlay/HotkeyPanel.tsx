import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Keyboard, Layers, RotateCw, Search, X } from 'lucide-react'
import type { CharacterHotkeyReference, ParsedHotkey } from '../../core/types'
import { Input } from '../components/ui/Input'
import { ScrollContainer } from '../components/ui/ScrollContainer'
import {
  getHotkeyDescription,
  getHotkeyTypeLabel,
  isModifierKey,
  isNonKeyboardHotkey
} from './hotkeyPresentation'

export interface HotkeyPanelProps {
  isOpen: boolean
  onClose: () => void
  characterName: string | null
  activeGameId?: string
  modsSignature: string
  onTriggerHotkey: (hotkey: ParsedHotkey) => void
}

function isAllCharacterScope(name: string | null | undefined): boolean {
  const clean = (name || '').trim()
  return !clean || clean === 'all' || clean === '全部' || clean === '全部角色'
}

export const HotkeyPanel: React.FC<HotkeyPanelProps> = ({
  isOpen,
  onClose,
  characterName,
  activeGameId,
  modsSignature,
  onTriggerHotkey
}) => {
  const [showAllMods, setShowAllMods] = useState<boolean>(false)
  const [reference, setReference] = useState<CharacterHotkeyReference | null>(null)
  const [loading, setLoading] = useState<boolean>(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState<string>('')
  const loadSeqRef = useRef<number>(0)

  const charIsAll = isAllCharacterScope(characterName)
  const effectiveTarget = charIsAll || showAllMods ? 'all' : (characterName as string)

  // 切换角色或游戏时恢复为默认角色作用域并清空搜索
  useEffect(() => {
    setShowAllMods(false)
    setSearchQuery('')
  }, [characterName, activeGameId])

  const fetchHotkeys = useCallback(async () => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    setErrorMsg(null)
    try {
      const res = await window.flairx.getCharacterHotkeys(effectiveTarget)
      if (seq !== loadSeqRef.current) return
      setReference(res)
    } catch (err: any) {
      if (seq !== loadSeqRef.current) return
      setErrorMsg(err?.message || '读取热键速查失败')
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false)
      }
    }
  }, [effectiveTarget])

  useEffect(() => {
    if (!isOpen) return
    fetchHotkeys()
  }, [isOpen, fetchHotkeys, modsSignature])

  const filteredMods = useMemo(() => {
    const list = reference?.mods || []
    const q = searchQuery.trim().toLowerCase()
    if (!q) return list

    return list
      .map((modGroup) => {
        const modMatched =
          modGroup.modName.toLowerCase().includes(q) ||
          modGroup.characterName.toLowerCase().includes(q)
        if (modMatched) return modGroup

        const matchedHotkeys = modGroup.hotkeys.filter((h) => {
          const hay = [
            h.name,
            h.chineseName,
            h.description,
            h.chineseDescription,
            h.keys.join('+')
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
          return hay.includes(q)
        })
        if (matchedHotkeys.length === 0) return null
        return { ...modGroup, hotkeys: matchedHotkeys }
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
  }, [reference, searchQuery])

  if (!isOpen) return null

  const showingAll = effectiveTarget === 'all'

  return (
    <div className="absolute inset-0 z-40 bg-surface/98 backdrop-blur-2xl flex flex-col animate-in fade-in slide-in-from-left duration-fast overflow-hidden">
      {/* Header */}
      <div className="h-12 px-3.5 border-b border-black/[0.06] dark:border-white/[0.07] flex items-center justify-between shrink-0 bg-surface/80 backdrop-blur-md">
        <div className="flex items-center space-x-2 min-w-0 mr-2">
          <Keyboard className="w-3.5 h-3.5 text-primary shrink-0 align-neg-125" />
          <h3 className="text-xs font-semibold text-text truncate">
            {showingAll ? '热键速查 · 全部启用 Mod' : `热键速查 · ${characterName}`}
          </h3>
        </div>

        <div className="flex items-center space-x-1.5 shrink-0">
          {!charIsAll && (
            <button
              type="button"
              onClick={() => setShowAllMods((prev) => !prev)}
              className={`px-2 h-7 rounded-lg text-[11px] font-medium cursor-pointer transition-all duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/25 ${
                showAllMods
                  ? 'bg-primary text-primary-fg shadow-cds-sm'
                  : 'bg-black/[0.04] hover:bg-black/[0.07] dark:bg-white/[0.06] dark:hover:bg-white/[0.10] text-text-muted hover:text-text'
              }`}
              title={showAllMods ? '切回仅查看当前角色' : '查看全库全部已启用 Mod 的热键'}
            >
              {showAllMods ? '仅当前角色' : '看全部'}
            </button>
          )}
          <button
            type="button"
            onClick={fetchHotkeys}
            disabled={loading}
            className="w-7 h-7 rounded-lg bg-black/[0.04] hover:bg-black/[0.07] dark:bg-white/[0.06] dark:hover:bg-white/[0.10] text-text-muted hover:text-primary flex items-center justify-center cursor-pointer active:scale-95 transition-all duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/25"
            title="刷新热键列表"
          >
            <RotateCw className={`w-3.5 h-3.5 align-neg-125 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded-lg bg-black/[0.04] hover:bg-black/[0.07] dark:bg-white/[0.06] dark:hover:bg-white/[0.10] text-text-muted hover:text-text flex items-center justify-center cursor-pointer active:scale-95 transition-all duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/25"
            title="关闭 (Esc)"
          >
            <X className="w-3.5 h-3.5 align-neg-125" />
          </button>
        </div>
      </div>

      {/* 全部启用 Mod 数量提示 + 搜索框 */}
      <div className="p-3 border-b border-black/[0.06] dark:border-white/[0.07] bg-black/[0.02] dark:bg-white/[0.02] space-y-2 shrink-0">
        {showingAll && reference && (
          <div className="px-2.5 py-1.5 rounded-lg bg-primary/[0.08] text-[11px] text-primary font-medium flex items-center justify-between gap-2 tabular-nums-strict">
            <span>
              当前为全部范围：共聚合 {reference.enabledModCount} 个启用 Mod（{reference.mods.length} 个含热键 · {reference.totalHotkeyCount} 条）
            </span>
          </div>
        )}

        <Input
          type="text"
          placeholder="搜索 Mod 名称、功能或按键..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          prefixIcon={<Search className="w-3.5 h-3.5" />}
        />
      </div>

      {/* 热键分组主体 */}
      <ScrollContainer className="flex-1 min-h-0 p-3 space-y-3 overflow-y-auto">
        {loading && !reference ? (
          <div className="h-full py-12 flex flex-col items-center justify-center text-text-muted space-y-2">
            <RotateCw className="w-6 h-6 animate-spin text-primary align-neg-125" />
            <span className="text-xs">正在扫描已启用 Mod 热键...</span>
          </div>
        ) : errorMsg ? (
          <div className="h-full py-12 flex flex-col items-center justify-center text-danger space-y-2 text-xs text-center">
            <span>{errorMsg}</span>
          </div>
        ) : !reference || reference.enabledModCount === 0 ? (
          <div className="h-full py-12 flex flex-col items-center justify-center text-text-muted space-y-2 text-center">
            <Layers className="w-9 h-9 stroke-[1.2] opacity-40 align-neg-125" />
            <p className="text-xs">
              {showingAll ? '当前游戏暂无已启用的 Mod' : `【${characterName}】暂无已启用的 Mod`}
            </p>
          </div>
        ) : reference.mods.length === 0 ? (
          <div className="h-full py-12 flex flex-col items-center justify-center text-text-muted space-y-2 text-center">
            <Keyboard className="w-9 h-9 stroke-[1.2] opacity-40 align-neg-125" />
            <p className="text-xs">
              已检查 {reference.enabledModCount} 个启用 Mod，未检测到可用快捷键
            </p>
          </div>
        ) : filteredMods.length === 0 ? (
          <div className="h-full py-12 flex flex-col items-center justify-center text-text-muted space-y-2 text-center">
            <Search className="w-8 h-8 stroke-[1.2] opacity-40 align-neg-125" />
            <p className="text-xs">未找到匹配「{searchQuery}」的热键</p>
          </div>
        ) : (
          filteredMods.map((modGroup) => (
            <div
              key={modGroup.modFullPath}
              className="rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-surface p-2.5 space-y-2 shadow-cds-sm"
            >
              <div className="flex items-center justify-between gap-2 px-0.5">
                <div className="flex items-center gap-1.5 min-w-0">
                  {showingAll && (
                    <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-primary/[0.10] text-primary shrink-0">
                      {modGroup.characterName}
                    </span>
                  )}
                  <span className="text-xs font-semibold text-text truncate" title={modGroup.modName}>
                    {modGroup.modName}
                  </span>
                </div>
                <span className="text-[10px] font-mono text-text-muted shrink-0 tabular-nums-strict">
                  {modGroup.hotkeys.length} 项
                </span>
              </div>

              <div className="space-y-1.5">
                {modGroup.hotkeys.map((h, idx) => {
                  const nonKeyboard = isNonKeyboardHotkey(h.keys)
                  const isGamepad = h.keys.some((k) => k.includes('🎮'))
                  const desc = getHotkeyDescription(h)
                  const typeLabel = getHotkeyTypeLabel(h.type)

                  return (
                    <div
                      key={`${h.name}-${h.keys.join('+')}-${idx}`}
                      onClick={() => onTriggerHotkey(h)}
                      className="p-2 rounded-xl bg-surface hover:bg-surface-2 border border-black/[0.06] dark:border-white/[0.08] shadow-cds-sm transition-all duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] cursor-pointer active:scale-[0.99] select-none group"
                      title={
                        isGamepad
                          ? `${h.name} (手柄按键，请使用手柄触发)`
                          : nonKeyboard
                          ? `${h.name} (鼠标按键，请在游戏中使用鼠标操作)`
                          : `点击向游戏发送 [${h.keys.join(' + ')}]`
                      }
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0 flex flex-col">
                          <div className="flex items-center space-x-1.5 truncate">
                            <span className="font-semibold text-xs text-text group-hover:text-primary transition-colors truncate">
                              {h.chineseName || h.name}
                            </span>
                            {h.chineseName && h.chineseName !== h.name && (
                              <span className="text-[9px] font-mono text-text-muted bg-black/[0.045] dark:bg-white/[0.07] px-1 py-0.5 rounded shrink-0">
                                {h.name}
                              </span>
                            )}
                            {typeLabel && (
                              <span className="text-[9px] font-semibold text-text-muted bg-black/[0.045] dark:bg-white/[0.07] px-1 py-0.5 rounded-full shrink-0">
                                {typeLabel}
                              </span>
                            )}
                          </div>
                          {desc && (
                            <span className="text-[10px] text-text-muted truncate max-w-[200px] mt-0.5" title={desc}>
                              {desc}
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          {h.keys.map((k, kIdx) => (
                            <React.Fragment key={`${k}-${kIdx}`}>
                              {kIdx > 0 && (
                                <span aria-hidden="true" className="text-[9px] text-text-muted/60 select-none">
                                  +
                                </span>
                              )}
                              <kbd
                                className={`detail-kbd ${
                                  isModifierKey(k) ? 'opacity-75' : ''
                                }`}
                              >
                                {k}
                              </kbd>
                            </React.Fragment>
                          ))}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          ))
        )}
      </ScrollContainer>
    </div>
  )
}

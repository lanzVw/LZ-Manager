import React, { useState, useRef, useEffect } from 'react'
import {
  FolderKanban,
  ShoppingBag,
  Sliders,
  Settings,
  Play,
  Power,
  RotateCw,
  Minus,
  Square,
  X,
  Zap,
  Gamepad2,
  ChevronDown,
  Sun,
  Moon
} from 'lucide-react'
import { useTheme } from '../contexts/ThemeContext'
import { Logo } from './Logo'
import { HoverHint } from './ui/HoverHint'
import { Select } from './ui/Select'
import { SegmentedControl } from './ui/SegmentedControl'
import { CloseConfirmModal } from './ui/CloseConfirmModal'
import type { GameRuntimeState } from '../../core/types'

import zzzLogo from '../assets/games/zzz_logo.png'
import endfieldLogo from '../assets/games/endfield_logo.png'
import wuwaLogo from '../assets/games/wuwa_logo.png'
import yihuanLogo from '../assets/games/yihuan_logo.png'
import starrailLogo from '../assets/games/starrail_logo.png'
import genshinLogo from '../assets/games/genshin_logo.png'

const GAME_LOGOS: Record<string, string> = {
  zzz: zzzLogo,
  endfield: endfieldLogo,
  'wuthering-waves': wuwaLogo,
  wuwa: wuwaLogo,
  'neverness-to-everness': yihuanLogo,
  yihuan: yihuanLogo,
  'honkai-star-rail': starrailLogo,
  starrail: starrailLogo,
  genshin: genshinLogo
}

function getGameLogo(gameId?: string): string | undefined {
  if (!gameId) return undefined
  return GAME_LOGOS[gameId.toLowerCase()]
}

interface HeaderProps {
  activeTab: string
  setActiveTab: (tab: string) => void
  activeGame: any
  games: any[]
  closeAction?: 'quit' | 'minimize_to_tray'
  closePromptRemembered?: boolean
  launchingGame?: boolean
  runtimeState?: GameRuntimeState
  stoppingGame?: boolean
  onSelectGame: (gameId: string) => void
  onLaunchGame: () => void
  onStopGame?: () => void
  onLaunchLoader: () => void
  onReloadMods?: () => void
}

export const Header: React.FC<HeaderProps> = ({
  activeTab,
  setActiveTab,
  activeGame,
  games,
  closeAction = 'minimize_to_tray',
  closePromptRemembered = false,
  launchingGame = false,
  runtimeState,
  stoppingGame = false,
  onSelectGame,
  onLaunchGame,
  onStopGame,
  onLaunchLoader,
  onReloadMods
}) => {
  const { theme, toggleTheme, palette } = useTheme()
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [showCloseModal, setShowCloseModal] = useState(false)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const dropdownTriggerRef = useRef<HTMLButtonElement>(null)
  const runtimeStatus = runtimeState?.status ?? 'idle'
  const isStopping =
    stoppingGame || runtimeStatus === 'closing' || runtimeStatus === 'awaiting_force_confirm'
  const isOwned = runtimeStatus === 'running_owned'
  const isLaunching = launchingGame || runtimeStatus === 'launching'

  const launchMenuRef = useRef<HTMLDivElement>(null)

  // 离开 idle 或进入启动中后收起启动菜单，避免箭头已隐藏仍残留浮层
  useEffect(() => {
    if (runtimeStatus !== 'idle' || isLaunching) setDropdownOpen(false)
  }, [runtimeStatus, isLaunching])

  const handleCloseClick = () => {
    if (closePromptRemembered) {
      window.flairx.close(closeAction)
    } else {
      setShowCloseModal(true)
    }
  }

  const getThemeToggleTitle = () => {
    if (theme === 'dark') {
      return palette === 'clay' ? '切换至浅色模式 (暖纸 · 陶土)' : '切换至浅色模式 (瓷白 · 钴蓝)'
    }
    return palette === 'clay' ? '切换至黑夜模式 (黑曜 · 陶土)' : '切换至黑夜模式 (深青 · 墨夜)'
  }

  useEffect(() => {
    if (!dropdownOpen) return
    const handlePointerDown = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setDropdownOpen(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDropdownOpen(false)
        dropdownTriggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [dropdownOpen])

  useEffect(() => {
    if (dropdownOpen) {
      launchMenuRef.current?.focus()
    }
  }, [dropdownOpen])

  const handleLaunchMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      launchMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []
    )
    if (items.length === 0) return
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      items[index < 0 ? 0 : (index + 1) % items.length]?.focus()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      items[index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length]?.focus()
    } else if (e.key === 'Tab') {
      setDropdownOpen(false)
    }
  }

  return (
    <>
      <header className="h-16 bg-surface/85 border-b border-border backdrop-blur-xl grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 px-5 select-none drag-region relative z-30 shadow-xs">
      {/* Decorative Top Accent Line */}
      <div className="absolute top-0 left-0 right-0 h-[2px] bg-gradient-to-r from-transparent via-primary/50 to-transparent opacity-60 pointer-events-none" />

      {/* Left: Brand Emblem & Game Target Switcher */}
      <div className="justify-self-start flex items-center space-x-3.5 no-drag min-w-0">
        {/* Brand Badge */}
        <div className="flex items-center space-x-2.5 group cursor-default shrink-0">
          <div className="rounded-[9px] shadow-sm overflow-hidden group-hover:scale-105 transition-transform duration-fast">
            <Logo size={30} />
          </div>

          <div className="flex flex-col">
            <span className="font-title font-extrabold text-sm tracking-wider text-text leading-none">
              LZ Manager
            </span>
          </div>
        </div>

        {/* Game Target Selector */}
        <div className="relative flex items-center">
          <Select
            value={activeGame?.id || ''}
            onChange={(val) => onSelectGame(val)}
            options={games.filter((g) => !g.hidden).map((g) => {
              const logo = getGameLogo(g.id)
              return {
                value: g.id,
                label: g.name,
                icon: logo ? (
                  <img
                    src={logo}
                    alt=""
                    className="w-4 h-4 rounded-[4px] object-contain shrink-0 shadow-2xs"
                  />
                ) : (
                  <Gamepad2 className="w-4 h-4 text-primary shrink-0" />
                )
              }
            })}
            size="md"
            className="w-40 xl:w-44 font-semibold"
            popupClassName="w-52"
          />
        </div>
      </div>

      {/* Center: Navigation Tabs */}
      <div className="justify-self-center no-drag shrink-0">
        <SegmentedControl
          items={[
            { id: 'mods', label: '角色库', icon: <FolderKanban className="w-3.5 h-3.5" /> },
            { id: 'gamebanana', label: 'Mod市场', icon: <ShoppingBag className="w-3.5 h-3.5" /> },
            { id: 'presets', label: '方案预设', icon: <Sliders className="w-3.5 h-3.5" /> },
            { id: 'settings', label: '系统设置', icon: <Settings className="w-3.5 h-3.5" /> }
          ]}
          value={activeTab}
          onChange={(val) => setActiveTab(val)}
          size="md"
        />
      </div>

      {/* Right: Quick Actions, Theme Switcher & Window Controls */}
      <div className="justify-self-end flex items-center space-x-2 no-drag shrink-0">
        {/* Quick Operations */}
        <div className="flex items-center gap-1.5">
          {/* Light/Dark Theme Switcher */}
          <button
            type="button"
            onClick={toggleTheme}
            title={getThemeToggleTitle()}
            className="w-8 h-8 aspect-square flex items-center justify-center rounded-md bg-surface hover:bg-surface-2 border border-border/80 hover:border-black/20 dark:hover:border-white/20 text-text shadow-cds-sm transition-all duration-[80ms] ease-[cubic-bezier(0.16,1,0.3,1)] active:scale-[0.96] cursor-pointer shrink-0"
          >
            {theme === 'dark' ? (
              <Sun className="w-4 h-4 text-amber-400 align-neg-125" />
            ) : (
              <Moon className="w-4 h-4 text-primary align-neg-125" />
            )}
            <span className="sr-only">切换主题</span>
          </button>

          {/* Overlay Button */}
          <button
            type="button"
            onClick={() => window.lz.toggleOverlay()}
            title="唤起游戏内置悬浮窗 (Ctrl+F)"
            className="w-8 h-8 aspect-square flex items-center justify-center rounded-md bg-surface hover:bg-surface-2 border border-border/80 hover:border-black/20 dark:hover:border-white/20 text-text shadow-cds-sm transition-all duration-[80ms] ease-[cubic-bezier(0.16,1,0.3,1)] active:scale-[0.96] cursor-pointer shrink-0"
          >
            <Gamepad2 className="w-4 h-4 text-primary align-neg-125" />
            <span className="sr-only">唤起游戏内置悬浮窗</span>
          </button>

          {/* Play / Stop Button - The ONLY solid button in Header */}
          {isStopping ? (
            <button
              type="button"
              disabled
              className="btn-play-danger h-8 inline-flex items-center gap-1.5 px-3 font-semibold text-xs tracking-wide opacity-80 cursor-wait"
              title="正在退出游戏"
            >
              <RotateCw className="w-3.5 h-3.5 animate-spin align-neg-125" />
              <span>正在退出...</span>
            </button>
          ) : isOwned ? (
            <button
              type="button"
              onClick={onStopGame}
              className="btn-play-danger h-8 inline-flex items-center gap-1.5 px-3 font-semibold text-xs tracking-wide cursor-pointer"
              title="结束由 LZ Manager 启动的当前游戏"
            >
              <Power className="w-3.5 h-3.5 align-neg-125" />
              <span>结束游戏</span>
            </button>
          ) : (
          <div ref={dropdownRef} className="relative inline-flex items-stretch">
            <div
              className={`btn-play h-8 inline-flex items-stretch overflow-hidden ${
                isLaunching ? 'opacity-80 cursor-wait' : ''
              }`}
            >
              {/* 左侧主按钮 */}
              <button
                type="button"
                onClick={onLaunchGame}
                disabled={isLaunching}
                className={`flex-1 justify-center inline-flex items-center gap-1.5 px-3 font-semibold text-xs tracking-wide cursor-pointer transition-colors hover:bg-white/10 active:bg-white/20 ${
                  isLaunching ? 'cursor-wait' : ''
                }`}
                title="启动当前游戏"
              >
                {isLaunching ? (
                  <RotateCw className="w-3.5 h-3.5 animate-spin align-neg-125" />
                ) : (
                  <Play className="w-3.5 h-3.5 fill-current align-neg-125" />
                )}
                <span>{isLaunching ? '启动中...' : '开始游戏'}</span>
              </button>

              {/* 中间微细分割线 */}
              <div className="w-px bg-white/20 my-1.5 self-stretch" />

              {/* 右侧下拉箭头按钮 */}
              <button
                ref={dropdownTriggerRef}
                type="button"
                onClick={() => setDropdownOpen((prev) => !prev)}
                disabled={isLaunching}
                className={`inline-flex items-center justify-center w-7 shrink-0 cursor-pointer transition-colors hover:bg-white/10 active:bg-white/20 ${
                  isLaunching ? 'cursor-wait' : ''
                }`}
                title="启动选项"
                aria-haspopup="menu"
                aria-expanded={dropdownOpen}
              >
                <ChevronDown
                  className={`w-3.5 h-3.5 align-neg-125 transition-transform duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] ${
                    dropdownOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>
            </div>

            {/* 下拉菜单：与全局 CDS Popover / DropdownMenu 风格一致 */}
            {dropdownOpen && (
              <div
                ref={launchMenuRef}
                role="menu"
                tabIndex={-1}
                onKeyDown={handleLaunchMenuKeyDown}
                style={{ animationTimingFunction: 'cubic-bezier(0.16, 1, 0.3, 1)' }}
                className="absolute right-0 top-full mt-1.5 min-w-[168px] w-max flex flex-col overflow-hidden rounded-lg bg-surface-popover border border-black/10 dark:border-white/[0.09] shadow-popover p-1 z-50 origin-top-right animate-in fade-in slide-in-from-top-1 zoom-in-95 duration-[160ms] outline-none"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setDropdownOpen(false)
                    onLaunchGame()
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs font-medium text-left text-text transition-colors duration-[100ms] hover:bg-black/[0.05] dark:hover:bg-white/[0.07] focus-visible:bg-black/[0.06] dark:focus-visible:bg-white/[0.08] focus:outline-none cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 text-primary fill-current shrink-0 align-neg-125" />
                  <HoverHint
                    content="启动当前关联的游戏客户端"
                    focusable={false}
                    srOnlyDescription={false}
                  >
                    <span className="whitespace-nowrap">开始游戏</span>
                  </HoverHint>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setDropdownOpen(false)
                    onLaunchLoader()
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs font-medium text-left text-text transition-colors duration-[100ms] hover:bg-black/[0.05] dark:hover:bg-white/[0.07] focus-visible:bg-black/[0.06] dark:focus-visible:bg-white/[0.08] focus:outline-none cursor-pointer"
                >
                  <Zap className="w-3.5 h-3.5 text-primary shrink-0 align-neg-125" />
                  <HoverHint
                    content="调起 3DMigoto / XXMI 独立环境"
                    focusable={false}
                    srOnlyDescription={false}
                  >
                    <span className="whitespace-nowrap">启动 XXMI 加载器</span>
                  </HoverHint>
                </button>
              </div>
            )}
          </div>
          )}
        </div>

        {/* Window Controls: 任务栏最小化、最大化、关闭 */}
        <div className="h-8 flex items-center gap-0.5 bg-surface-2/80 border border-border/80 rounded-md p-[2px]">
          {/* 1. 最小化到任务栏 (保留任务栏图标) */}
          <button
            type="button"
            onClick={() => window.flairx.minimize()}
            className="w-7 h-full flex items-center justify-center rounded-sm hover:bg-surface text-text-muted hover:text-text transition-colors duration-[100ms] cursor-pointer"
            title="最小化到任务栏 (保留任务栏图标)"
          >
            <Minus className="w-3.5 h-3.5 align-neg-125" />
          </button>

          {/* 2. 最大化 / 还原 */}
          <button
            type="button"
            onClick={() => window.flairx.maximize()}
            className="w-7 h-full flex items-center justify-center rounded-sm hover:bg-surface text-text-muted hover:text-text transition-colors duration-[100ms] cursor-pointer"
            title="最大化 / 还原"
          >
            <Square className="w-3 h-3 align-neg-125" />
          </button>

          {/* 3. 关闭窗口 */}
          <button
            type="button"
            onClick={handleCloseClick}
            className="w-7 h-full flex items-center justify-center rounded-sm hover:bg-rose-600 text-text-muted hover:text-white transition-colors duration-[100ms] cursor-pointer"
            title={
              closeAction === 'minimize_to_tray'
                ? '关闭主界面 (保持托盘后台运行)'
                : '彻底退出程序 (关闭所有窗口并释放内存)'
            }
          >
            <X className="w-3.5 h-3.5 align-neg-125" />
          </button>
        </div>
      </div>

      </header>
      <CloseConfirmModal
        isOpen={showCloseModal}
        onClose={() => setShowCloseModal(false)}
        initialAction={closeAction}
        onConfirm={async (action, remember) => {
          setShowCloseModal(false)
          if (remember) {
            try {
              await window.flairx.updateAppConfig({
                closeAction: action,
                closePromptRemembered: true
              })
            } catch (_) {}
          }
          window.flairx.close(action)
        }}
      />
    </>
  )
}

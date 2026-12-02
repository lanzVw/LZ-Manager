import React, { useState, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { Monitor, X, ArrowDownToLine, Power, Check } from 'lucide-react'
import { HoverHint } from './HoverHint'
import { Button } from './Button'

export interface CloseConfirmModalProps {
  isOpen: boolean
  onClose: () => void
  initialAction?: 'quit' | 'minimize_to_tray'
  onConfirm: (action: 'quit' | 'minimize_to_tray', remember: boolean) => void
}

const CLOSE_OPTIONS: Array<{
  value: 'minimize_to_tray' | 'quit'
  label: string
  hint: string
  recommended?: boolean
  Icon: typeof ArrowDownToLine
}> = [
  {
    value: 'minimize_to_tray',
    label: '最小化到系统托盘',
    hint: '应用在后台常驻，可通过托盘图标或全局热键随时唤醒',
    recommended: true,
    Icon: ArrowDownToLine
  },
  {
    value: 'quit',
    label: '彻底退出程序',
    hint: '完全关闭所有窗口，退出后台服务与游戏内悬浮窗',
    Icon: Power
  }
]

export const CloseConfirmModal: React.FC<CloseConfirmModalProps> = ({
  isOpen,
  onClose,
  initialAction = 'minimize_to_tray',
  onConfirm
}) => {
  const [selectedAction, setSelectedAction] = useState<'quit' | 'minimize_to_tray'>(initialAction)
  const [remember, setRemember] = useState(false)

  useEffect(() => {
    if (isOpen) {
      setSelectedAction(initialAction)
      setRemember(false)
    }
  }, [isOpen, initialAction])

  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, onClose])

  if (!isOpen) return null

  return createPortal(
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      className="fixed inset-0 z-[9999] bg-black/45 dark:bg-black/65 backdrop-blur-[6px] flex items-center justify-center p-4 animate-in fade-in duration-150 no-drag cursor-default"
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    >
      <div
        style={{
          WebkitAppRegion: 'no-drag',
          animationTimingFunction: 'cubic-bezier(0.16, 1, 0.3, 1)'
        } as React.CSSProperties}
        className="bg-surface-popover border border-black/10 dark:border-white/[0.09] rounded-2xl shadow-popover w-full max-w-[420px] p-6 space-y-5 animate-in zoom-in-95 duration-[160ms] select-none text-text no-drag"
        role="dialog"
        aria-modal="true"
        aria-label="关闭窗口确认"
      >
        {/* 头部 */}
        <div className="flex items-start justify-between">
          <div className="flex items-center space-x-3">
            <div className="w-9 h-9 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <Monitor className="w-4.5 h-4.5 align-neg-125" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-text tracking-tight text-balance-native">
                <HoverHint content="请选择点击窗口关闭按钮时的行为" focusable>
                  关闭窗口
                </HoverHint>
              </h3>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-text-muted hover:text-text p-1.5 rounded-md hover:bg-black/[0.05] dark:hover:bg-white/[0.07] transition-all duration-[80ms] ease-[cubic-bezier(0.16,1,0.3,1)] active:scale-95 cursor-pointer"
            title="取消并关闭"
          >
            <X className="w-4 h-4 align-neg-125" />
          </button>
        </div>

        {/* 选项卡片列表：柔和表面高亮 + 单层发丝边，内部元素无边框 */}
        <div role="radiogroup" aria-label="关闭窗口方式" className="space-y-2.5">
          {CLOSE_OPTIONS.map(({ value, label, hint, recommended, Icon }) => {
            const isSelected = selectedAction === value
            return (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={isSelected}
                onClick={() => setSelectedAction(value)}
                className={`w-full p-3.5 rounded-xl border cursor-pointer transition-all duration-[120ms] ease-[cubic-bezier(0.16,1,0.3,1)] flex items-center space-x-3 text-left active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 ${
                  isSelected
                    ? 'bg-primary/[0.08] dark:bg-primary/[0.15] border-primary/30 shadow-cds-sm'
                    : 'bg-black/[0.025] dark:bg-white/[0.035] border-black/[0.07] dark:border-white/[0.08] hover:bg-black/[0.045] dark:hover:bg-white/[0.06] hover:border-black/[0.12] dark:hover:border-white/[0.14]'
                }`}
              >
                {/* 单选指示器 */}
                <div
                  className={`w-4 h-4 rounded-full flex items-center justify-center shrink-0 transition-colors ${
                    isSelected
                      ? 'bg-primary border border-transparent'
                      : 'border border-black/25 dark:border-white/25 bg-transparent'
                  }`}
                >
                  {isSelected && <div className="w-1.5 h-1.5 rounded-full bg-white" />}
                </div>

                {/* 图标块：单描边纪律，内部无框 */}
                <div
                  className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 transition-colors ${
                    isSelected
                      ? 'bg-primary/12 text-primary'
                      : 'bg-black/[0.05] dark:bg-white/[0.07] text-text-muted'
                  }`}
                >
                  <Icon className="w-4 h-4 align-neg-125" />
                </div>

                <div className="flex-1 min-w-0">
                  <div className="flex items-center space-x-2">
                    <HoverHint content={hint} focusable={false} srOnlyDescription={false}>
                      <span className="text-xs font-semibold text-text">{label}</span>
                    </HoverHint>
                    {recommended && (
                      <span className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-primary/12 text-primary">
                        推荐
                      </span>
                    )}
                  </div>
                </div>
              </button>
            )
          })}
        </div>

        {/* 记住选择复选框 */}
        <button
          type="button"
          role="checkbox"
          aria-checked={remember}
          onClick={() => setRemember((prev) => !prev)}
          className="flex items-center space-x-2.5 text-xs text-text-muted hover:text-text cursor-pointer select-none pt-0.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/25 rounded-sm"
        >
          <span
            className={`w-4 h-4 rounded-[4px] border flex items-center justify-center transition-colors shrink-0 ${
              remember
                ? 'bg-primary border-primary text-primary-fg shadow-cds-sm'
                : 'border-black/25 dark:border-white/25 bg-transparent hover:border-primary/60'
            }`}
          >
            {remember && <Check className="w-3 h-3 stroke-[3] align-neg-125" />}
          </span>
          <span className="text-pretty-native">
            记住我的选择，不再提示（可在「系统设置」中修改）
          </span>
        </button>

        {/* 底部按钮栏 */}
        <div className="border-t border-black/[0.07] dark:border-white/[0.08] pt-3.5 flex items-center justify-end space-x-2">
          <Button variant="secondary" size="md" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" size="md" onClick={() => onConfirm(selectedAction, remember)}>
            确定
          </Button>
        </div>
      </div>
    </div>,
    document.body
  )
}

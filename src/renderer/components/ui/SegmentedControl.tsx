import React, { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { HoverHint } from './HoverHint'

const useIsomorphicLayoutEffect =
  typeof window === 'undefined' ? React.useEffect : useLayoutEffect

export interface SegmentedControlItem<T extends string = string> {
  id: T
  /** 纯图标项可省略 label，用 ariaLabel 提供可访问名称 */
  label?: React.ReactNode
  /** 悬停标签时展示的说明；由于位于 tab 按钮内，不额外增加 tab 停靠点 */
  hint?: React.ReactNode
  icon?: React.ReactNode
  badge?: React.ReactNode
  ariaLabel?: string
  disabled?: boolean
}

export interface SegmentedControlProps<T extends string = string> {
  items: SegmentedControlItem<T>[]
  value: T
  onChange: (value: T) => void
  size?: 'xs' | 'sm' | 'md' | 'lg'
  className?: string
  fullWidth?: boolean
  equalWidth?: boolean
}

/**
 * CDS Recipe 4 规范：999px 胶囊滑块组件
 * 采用 100% 几何精度的滑动背景药丸，支持光学对齐与非等宽防抖
 */
export function SegmentedControl<T extends string = string>({
  items,
  value,
  onChange,
  size = 'md',
  className = '',
  fullWidth = false,
  equalWidth = true
}: SegmentedControlProps<T>) {
  const activeIndex = Math.max(0, items.findIndex((item) => item.id === value))
  const count = items.length
  const trackRef = useRef<HTMLDivElement>(null)
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [thumbRect, setThumbRect] = useState<{ left: number; width: number } | null>(null)

  const sizeClasses = {
    xs: 'h-6 p-[2px] text-[11px]',
    sm: 'h-7 p-[2px] text-xs',
    md: 'h-8 p-[2px] text-xs',
    lg: 'h-10 p-[3px] text-sm font-medium'
  }[size]
  // 滑块内缩必须与轨道 padding 同步，否则 lg 尺寸下会产生 1px 的视觉偏位
  const trackInset = size === 'lg' ? 3 : 2
  const trackInnerSpan = trackInset * 2

  const buttonPaddingClass = {
    xs: 'px-2',
    sm: equalWidth ? 'px-3' : 'px-2',
    md: 'px-3.5',
    lg: 'px-4'
  }[size]
  const itemGapClass = size === 'xs' ? 'gap-1' : 'gap-1.5'

  const measureActiveTab = useCallback(() => {
    if (equalWidth) return

    const activeTab = tabRefs.current[activeIndex]
    if (!activeTab) {
      setThumbRect(null)
      return
    }

    const nextRect = { left: activeTab.offsetLeft, width: activeTab.offsetWidth }
    setThumbRect((prev) =>
      prev?.left === nextRect.left && prev?.width === nextRect.width ? prev : nextRect
    )
  }, [activeIndex, equalWidth])

  const itemKey = items.map((item) => item.id).join('\u0000')

  // 非等宽布局依赖真实布局尺寸；无 ResizeObserver 时退化为窗口尺寸监听。
  useIsomorphicLayoutEffect(() => {
    if (equalWidth) {
      setThumbRect(null)
      return
    }

    measureActiveTab()

    if (typeof ResizeObserver === 'undefined') {
      if (typeof window === 'undefined') return
      window.addEventListener('resize', measureActiveTab)
      return () => window.removeEventListener('resize', measureActiveTab)
    }

    const observer = new ResizeObserver(measureActiveTab)
    if (trackRef.current) observer.observe(trackRef.current)
    for (const tab of tabRefs.current) {
      if (tab) observer.observe(tab)
    }
    return () => observer.disconnect()
  }, [equalWidth, itemKey, measureActiveTab])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const enabledIndexes = items.reduce<number[]>(
      (acc, item, idx) => (item.disabled ? acc : [...acc, idx]),
      []
    )
    if (enabledIndexes.length === 0) return

    const currentPos = enabledIndexes.indexOf(activeIndex)
    let nextIndex: number | undefined

    if (e.key === 'ArrowRight') {
      nextIndex = enabledIndexes[(currentPos + 1) % enabledIndexes.length]
    } else if (e.key === 'ArrowLeft') {
      nextIndex =
        enabledIndexes[(currentPos - 1 + enabledIndexes.length) % enabledIndexes.length]
    } else if (e.key === 'Home') {
      nextIndex = enabledIndexes[0]
    } else if (e.key === 'End') {
      nextIndex = enabledIndexes[enabledIndexes.length - 1]
    }

    if (nextIndex !== undefined) {
      e.preventDefault()
      onChange(items[nextIndex].id)
      const tabs = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')
      tabs[nextIndex]?.focus()
    }
  }

  const layoutClasses = equalWidth
    ? fullWidth
      ? 'w-full grid'
      : 'inline-grid'
    : `inline-flex${fullWidth ? ' w-full' : ''}`

  const thumbStyle: React.CSSProperties | undefined =
    count > 0 && activeIndex >= 0
      ? equalWidth
        ? {
            top: `${trackInset}px`,
            bottom: `${trackInset}px`,
            left: `calc(${trackInset}px + ${activeIndex} * (100% - ${trackInnerSpan}px) / ${count})`,
            width: `calc((100% - ${trackInnerSpan}px) / ${count})`
          }
        : thumbRect
          ? {
              top: `${trackInset}px`,
              bottom: `${trackInset}px`,
              left: `${thumbRect.left}px`,
              width: `${thumbRect.width}px`
            }
          : undefined
      : undefined

  return (
    <div
      ref={trackRef}
      role="tablist"
      onKeyDown={handleKeyDown}
      className={`relative rounded-full bg-segmented-track select-none ${sizeClasses} ${layoutClasses} items-stretch ${className}`}
      style={
        equalWidth
          ? {
              gridTemplateColumns: count > 0 ? `repeat(${count}, minmax(0, 1fr))` : undefined
            }
          : undefined
      }
    >
      {/* 100% 几何精度滑动背景药丸：纯表面浮起与单层微阴影，无嵌套描边 */}
      {thumbStyle && (
        <div
          className="absolute rounded-full bg-segmented-thumb shadow-cds-sm dark:shadow-[0_1px_2px_rgba(0,0,0,0.35),inset_0_1px_0_rgba(255,255,255,0.06)] transition-all duration-[180ms] ease-[cubic-bezier(.32,.72,0,1)] pointer-events-none"
          style={thumbStyle}
        />
      )}

      {items.map((item, idx) => {
        const isActive = idx === activeIndex
        const hasLabel = item.label !== undefined && item.label !== null && item.label !== ''
        return (
          <button
            key={item.id}
            ref={(node) => {
              tabRefs.current[idx] = node
            }}
            type="button"
            role="tab"
            aria-label={item.ariaLabel}
            aria-selected={isActive}
            tabIndex={isActive ? 0 : -1}
            disabled={item.disabled}
            onClick={() => onChange(item.id)}
            className={`relative z-10 ${equalWidth ? 'w-full' : 'w-auto shrink-0'} h-full ${buttonPaddingClass} inline-flex items-center justify-center ${itemGapClass} rounded-full font-medium tracking-tight transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/25 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
              isActive
                ? 'text-text'
                : 'text-text-muted hover:text-text'
            }`}
          >
            {item.icon &&
              (hasLabel || !item.hint ? (
                <span className="shrink-0 align-neg-125 inline-flex">{item.icon}</span>
              ) : (
                <HoverHint
                  content={item.hint}
                  focusable={false}
                  srOnlyDescription={false}
                  className={equalWidth ? 'max-w-full' : 'shrink-0 !max-w-none'}
                >
                  <span className="shrink-0 align-neg-125 inline-flex">{item.icon}</span>
                </HoverHint>
              ))}
            {hasLabel && item.hint ? (
              <HoverHint
                content={item.hint}
                focusable={false}
                srOnlyDescription={false}
                className={equalWidth ? 'max-w-full' : 'shrink-0 !max-w-none'}
              >
                <span className={equalWidth ? 'truncate leading-normal' : 'whitespace-nowrap leading-normal'}>{item.label}</span>
              </HoverHint>
            ) : hasLabel ? (
              <span className={equalWidth ? 'truncate leading-normal' : 'whitespace-nowrap leading-normal'}>{item.label}</span>
            ) : null}
            {item.badge && <span className="shrink-0 tabular-nums-strict">{item.badge}</span>}
          </button>
        )
      })}
    </div>
  )
}

import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown } from 'lucide-react'
import { Button } from './Button'

export interface DropdownMenuItem {
  id: string
  label: React.ReactNode
  icon?: React.ReactNode
  disabled?: boolean
  onSelect: () => void
}

export interface DropdownMenuProps {
  items: DropdownMenuItem[]
  triggerLabel: React.ReactNode
  triggerIcon?: React.ReactNode
  title?: string
  disabled?: boolean
  align?: 'left' | 'right'
  className?: string
  menuClassName?: string
}

interface PopupCoords {
  top?: number
  bottom?: number
  left?: number
  right?: number
  minWidth: number
  placement: 'top' | 'bottom'
}

export const DropdownMenu: React.FC<DropdownMenuProps> = ({
  items,
  triggerLabel,
  triggerIcon,
  title,
  disabled = false,
  align = 'left',
  className = '',
  menuClassName = ''
}) => {
  const [isOpen, setIsOpen] = useState(false)
  const [coords, setCoords] = useState<PopupCoords | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuId = useId()

  const updateCoords = useCallback(() => {
    const trigger = triggerRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    const viewportHeight = window.innerHeight
    const viewportWidth = window.innerWidth
    const spaceBelow = viewportHeight - rect.bottom
    const spaceAbove = rect.top
    const showAbove = spaceBelow < 180 && spaceAbove > spaceBelow
    const next: PopupCoords = {
      minWidth: Math.max(rect.width, 160),
      placement: showAbove ? 'top' : 'bottom'
    }

    if (showAbove) {
      next.bottom = Math.max(8, viewportHeight - rect.top + 6)
    } else {
      next.top = Math.max(8, rect.bottom + 6)
    }

    if (align === 'right') {
      next.right = Math.max(8, viewportWidth - rect.right)
    } else {
      next.left = Math.max(8, rect.left)
    }

    setCoords(next)
  }, [align])

  const closeMenu = useCallback((restoreFocus = false) => {
    setIsOpen(false)
    if (restoreFocus) triggerRef.current?.focus()
  }, [])

  const openMenu = () => {
    if (disabled) return
    updateCoords()
    setIsOpen(true)
  }

  const toggleMenu = () => {
    if (isOpen) {
      closeMenu(true)
    } else {
      openMenu()
    }
  }

  useEffect(() => {
    if (!isOpen) return

    const handleOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node
      if (
        containerRef.current &&
        !containerRef.current.contains(target) &&
        menuRef.current &&
        !menuRef.current.contains(target)
      ) {
        closeMenu()
      }
    }

    const handleViewportChange = () => {
      const trigger = triggerRef.current
      if (!trigger) return
      const rect = trigger.getBoundingClientRect()
      if (rect.bottom < 0 || rect.top > window.innerHeight) {
        closeMenu()
        return
      }
      updateCoords()
    }

    document.addEventListener('mousedown', handleOutsideClick)
    window.addEventListener('resize', handleViewportChange)
    window.addEventListener('scroll', handleViewportChange, true)
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick)
      window.removeEventListener('resize', handleViewportChange)
      window.removeEventListener('scroll', handleViewportChange, true)
    }
  }, [closeMenu, isOpen, updateCoords])

  // 打开后先聚焦菜单容器；鼠标打开时不要给第一项制造额外的焦点高亮
  useEffect(() => {
    if (!isOpen) return
    menuRef.current?.focus()
  }, [isOpen])

  const getEnabledItems = () => {
    if (!menuRef.current) return []
    return Array.from(
      menuRef.current.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])')
    )
  }

  const handleMenuKeyDown = (event: React.KeyboardEvent) => {
    const enabled = getEnabledItems()
    if (enabled.length === 0) return
    const index = enabled.indexOf(document.activeElement as HTMLElement)

    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        enabled[index < 0 ? 0 : (index + 1) % enabled.length]?.focus()
        break
      case 'ArrowUp':
        event.preventDefault()
        enabled[index < 0 ? enabled.length - 1 : (index - 1 + enabled.length) % enabled.length]?.focus()
        break
      case 'Home':
        event.preventDefault()
        enabled[0]?.focus()
        break
      case 'End':
        event.preventDefault()
        enabled[enabled.length - 1]?.focus()
        break
      case 'Escape':
        event.preventDefault()
        closeMenu(true)
        break
      case 'Tab':
        closeMenu()
        break
      default:
        break
    }
  }

  return (
    <div ref={containerRef} className={`relative inline-block ${className}`}>
      <Button
        ref={triggerRef}
        type="button"
        variant="secondary"
        size="md"
        disabled={disabled}
        title={title}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen ? menuId : undefined}
        onClick={toggleMenu}
        icon={triggerIcon}
        className="min-w-[96px]"
      >
        <span className="truncate">{triggerLabel}</span>
        <ChevronDown
          className={`w-3.5 h-3.5 text-text-muted shrink-0 align-neg-125 transition-transform duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] ${
            isOpen ? 'rotate-180 text-text' : ''
          }`}
        />
      </Button>

      {isOpen &&
        coords &&
        createPortal(
          <div
            ref={menuRef}
            id={menuId}
            role="menu"
            tabIndex={-1}
            onKeyDown={handleMenuKeyDown}
            style={{
              position: 'fixed',
              top: coords.top !== undefined ? `${coords.top}px` : undefined,
              bottom: coords.bottom !== undefined ? `${coords.bottom}px` : undefined,
              left: coords.left !== undefined ? `${coords.left}px` : undefined,
              right: coords.right !== undefined ? `${coords.right}px` : undefined,
              minWidth: `${coords.minWidth}px`,
              transformOrigin: `${coords.placement === 'top' ? 'bottom' : 'top'} ${
                align === 'right' ? 'right' : 'left'
              }`,
              animationTimingFunction: 'cubic-bezier(0.16, 1, 0.3, 1)'
            }}
            className={`z-[99999] flex flex-col overflow-hidden rounded-lg bg-surface-popover border border-black/10 dark:border-white/[0.09] shadow-popover p-1 animate-in fade-in ${
              coords.placement === 'top' ? 'slide-in-from-bottom-1' : 'slide-in-from-top-1'
            } zoom-in-95 duration-[160ms] outline-none ${menuClassName}`}
          >
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                onClick={() => {
                  closeMenu(true)
                  item.onSelect()
                }}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-sm text-xs text-left text-text transition-colors duration-[100ms] hover:bg-black/[0.05] dark:hover:bg-white/[0.07] focus-visible:bg-black/[0.06] dark:focus-visible:bg-white/[0.08] focus:outline-none disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                {item.icon && (
                  <span className="shrink-0 inline-flex items-center align-neg-125">
                    {item.icon}
                  </span>
                )}
                <span className="truncate">{item.label}</span>
              </button>
            ))}
          </div>,
          document.body
        )}
    </div>
  )
}

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

export interface ContextMenuItem {
  label: string
  icon?: React.ReactNode
  disabled?: boolean
  danger?: boolean
  onSelect: () => void
}
export interface ContextMenuProps {
  position: { x: number; y: number }
  groups: ContextMenuItem[][]
  onClose: () => void
}

export function clampMenuPosition(position: { x: number; y: number }, size: { width: number; height: number }, viewport: { width: number; height: number }) {
  const margin = 8
  const x = position.x + size.width > viewport.width - margin ? position.x - size.width : position.x
  const y = position.y + size.height > viewport.height - margin ? position.y - size.height : position.y
  return { x: Math.max(margin, Math.min(x, viewport.width - size.width - margin)), y: Math.max(margin, Math.min(y, viewport.height - size.height - margin)) }
}

export const ContextMenu: React.FC<ContextMenuProps> = ({ position, groups, onClose }) => {
  const ref = useRef<HTMLDivElement>(null)
  const [coords, setCoords] = useState(position)
  useLayoutEffect(() => {
    const rect = ref.current?.getBoundingClientRect()
    if (rect) setCoords(clampMenuPosition(position, rect, { width: window.innerWidth, height: window.innerHeight }))
    ref.current?.focus()
  }, [position])
  useEffect(() => {
    const outside = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) onClose() }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); onClose() } }
    document.addEventListener('mousedown', outside)
    document.addEventListener('keydown', escape)
    window.addEventListener('blur', onClose)
    const scroll = (event: Event) => { if (!ref.current?.contains(event.target as Node)) onClose() }
    window.addEventListener('scroll', scroll, true)
    window.addEventListener('resize', onClose)
    return () => {
      document.removeEventListener('mousedown', outside)
      document.removeEventListener('keydown', escape)
      window.removeEventListener('blur', onClose)
      window.removeEventListener('scroll', scroll, true)
      window.removeEventListener('resize', onClose)
    }
  }, [onClose])
  return createPortal(
    <div ref={ref} role="menu" tabIndex={-1} style={{ left: coords.x, top: coords.y, maxHeight: 'calc(100vh - 16px)', maxWidth: 'calc(100vw - 16px)' }}
      className="fixed z-[100] min-w-48 overflow-y-auto bg-surface-popover border border-black/10 dark:border-white/[0.09] shadow-popover rounded-lg p-1 outline-none transition-[left,top] duration-150 ease-[cubic-bezier(0.16,1,0.3,1)]"
      onContextMenu={(e) => { e.preventDefault(); e.stopPropagation() }}
      onKeyDown={(e) => {
        const buttons = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') || [])
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
        if (!buttons.length) return
        let next: number
        if (e.key === 'ArrowDown') next = (index + 1) % buttons.length
        else if (e.key === 'ArrowUp') next = (index <= 0 ? buttons.length : index) - 1
        else if (e.key === 'Home') next = 0
        else if (e.key === 'End') next = buttons.length - 1
        else return
        e.preventDefault(); buttons[next].focus()
      }}>
      {groups.filter((g) => g.length).map((group, index) => <div key={index} className={index ? 'mt-1 pt-1 border-t border-black/[0.06] dark:border-white/[0.08]' : ''}>
        {group.map((item) => <button key={item.label} type="button" role="menuitem" disabled={item.disabled} onClick={() => { onClose(); item.onSelect() }}
          className={`w-full flex items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${item.danger ? 'text-danger hover:bg-danger/10' : 'text-text hover:bg-black/[0.05] dark:hover:bg-white/[0.06]'}`}>
          {item.icon && <span className="inline-flex items-center align-neg-125 shrink-0">{item.icon}</span>}<span className="truncate">{item.label}</span>
        </button>)}
      </div>)}
    </div>, document.body
  )
}

import React from 'react'
import { HoverHint } from './HoverHint'

export interface SwitchProps {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  label?: string
  description?: string
  className?: string
}

export const Switch: React.FC<SwitchProps> = ({
  checked,
  onChange,
  disabled = false,
  label,
  description,
  className = ''
}) => {
  return (
    <label
      className={`inline-flex items-center gap-3 cursor-pointer select-none ${
        disabled ? 'opacity-50 cursor-not-allowed' : ''
      } ${className}`}
    >
      <div className="relative inline-flex items-center">
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => !disabled && onChange(e.target.checked)}
          disabled={disabled}
          className="peer sr-only"
        />
        <div
          className={`flex h-5 w-9 items-center rounded-full border p-0.5 transition-colors duration-fast ease-[cubic-bezier(0.16,1,0.3,1)] peer-focus-visible:ring-2 peer-focus-visible:ring-primary/35 peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-surface ${
            checked
              ? 'bg-primary border-primary'
              : 'bg-black/[0.10] border-black/[0.12] dark:bg-white/[0.12] dark:border-white/[0.14]'
          }`}
        >
          <div
            className={`h-4 w-4 rounded-full bg-white shadow-cds-sm transition-transform duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] ${
              checked ? 'translate-x-3.5' : 'translate-x-0'
            }`}
          />
        </div>
      </div>
      {(label || description) && (
        <div className="flex flex-col">
          {label && (
            <span className="text-xs font-medium text-text">
              {description ? (
                <HoverHint content={description}>{label}</HoverHint>
              ) : (
                label
              )}
            </span>
          )}
          {!label && description && <span className="sr-only">{description}</span>}
        </div>
      )}
    </label>
  )
}

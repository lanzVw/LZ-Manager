import React from 'react'
import { AlertTriangle, Cloud, CloudOff } from 'lucide-react'
import type { BaseModConfirmState } from '../hooks/useCloudModActions'
import { Button } from './ui/Button'
import { Modal } from './ui/Modal'

export type CloudDeleteMode = 'local_only' | 'local_and_remote'

export interface CloudDeleteConfirmModalProps {
  modName: string
  /** true = 本地仅剩骨架；false = 本地完整、云端有备份 */
  archived: boolean
  busy?: boolean
  onChoose: (mode: CloudDeleteMode) => void
  onCancel: () => void
}

/**
 * 删除云端相关 Mod 时的唯一一次确认：一次点选就决定本地与远端的去留，
 * 避免外面再套一层通用删除确认（两层确认会让用户误以为第一层已处理云端）。
 */
export const CloudDeleteConfirmModal: React.FC<CloudDeleteConfirmModalProps> = ({
  modName,
  archived,
  busy = false,
  onChoose,
  onCancel
}) => (
  <Modal
    isOpen
    onClose={onCancel}
    title="删除云端 Mod"
    variant="danger"
    maxWidth="max-w-lg"
    confirmText="同时删除本地与云端归档"
    cancelText="取消"
    loading={busy}
    onConfirm={() => onChoose('local_and_remote')}
    footerStart={
      <Button
        variant="secondary"
        size="sm"
        disabled={busy}
        onClick={() => onChoose('local_only')}
        icon={<Cloud className="w-3.5 h-3.5 text-primary" />}
      >
        仅删除本地，保留云端
      </Button>
    }
  >
    <div className="space-y-3">
      <p className="text-sm text-text leading-relaxed">
        确认删除 <strong className="text-primary font-bold font-mono">{modName}</strong> 吗？
      </p>
      <div className="p-3 rounded-control bg-surface-2 border border-border text-xs text-text-muted leading-relaxed flex items-start gap-2">
        {archived ? (
          <CloudOff className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
        ) : (
          <Cloud className="w-4 h-4 text-primary shrink-0 mt-0.5" />
        )}
        <span>
          {archived
            ? '该 Mod 已归档至云端，本地仅剩骨架。'
            : '该 Mod 在云端有备份，本地仍是完整文件。'}
          「仅删除本地」会把本地目录移入系统回收站，云端归档保留，之后可从云端恢复；「同时删除」会连云端归档一并删除，不可恢复。
        </span>
      </div>
      <p className="text-xs text-danger/90 flex items-center gap-1.5">
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
        <span>本地目录会移入系统回收站；云端归档删除后无法恢复。</span>
      </p>
    </div>
  </Modal>
)

export interface CloudBaseModConfirmModalProps {
  confirm: BaseModConfirmState | null
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}

/**
 * 与 CloudDeleteConfirmModal 同文件：二者都是云端动作的确认弹窗，
 * 共享同一套危险操作文案与 Modal 版式；hook 只暴露数据，不引用组件。
 */
export const CloudBaseModConfirmModal: React.FC<CloudBaseModConfirmModalProps> = ({
  confirm,
  busy = false,
  onConfirm,
  onCancel
}) => {
  if (!confirm) return null
  const details = confirm.details
  const namespace = typeof details.namespace === 'string' ? details.namespace : ''
  const reason = typeof details.reason === 'string' ? details.reason : ''
  const scanTruncated = details.scanTruncated === true
  const dependents = Array.isArray(details.dependents)
    ? details.dependents.filter((item): item is string => typeof item === 'string')
    : []

  return (
    <Modal
      isOpen
      onClose={onCancel}
      title="停用基底 Mod 需要确认"
      variant="warning"
      maxWidth="max-w-lg"
      confirmText="确认停用并归档"
      cancelText="取消"
      loading={busy}
      onConfirm={onConfirm}
    >
      <div className="space-y-3">
        <p className="text-sm text-text leading-relaxed">
          归档 <strong className="text-primary font-bold font-mono">{confirm.modName}</strong> 需要先停用它。
          {namespace && (
            <>
              {' '}该 Mod 是基底 Mod（namespace: <span className="font-mono">{namespace}</span>）。
            </>
          )}
        </p>
        {dependents.length > 0 ? (
          <div className="p-3 rounded-control bg-amber-500/10 border border-amber-500/30 text-xs text-amber-600 dark:text-amber-400 space-y-1.5">
            <div className="font-semibold">以下依赖它的 Mod 会被一并停用：</div>
            <ul className="list-disc list-inside space-y-0.5 font-mono break-all">
              {dependents.map((name) => (
                <li key={name}>{name}</li>
              ))}
            </ul>
            {scanTruncated && <div className="font-medium">依赖列表可能不完整（扫描范围被截断）。</div>}
          </div>
        ) : (
          <p className="text-xs text-text-muted">未检测到启用中的依赖 Mod，但停用仍可能影响其他 Mod。</p>
        )}
        {reason && <p className="text-xs text-text-muted leading-relaxed">{reason}</p>}
      </div>
    </Modal>
  )
}

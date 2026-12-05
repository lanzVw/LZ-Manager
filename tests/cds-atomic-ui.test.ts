import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Button } from '../src/renderer/components/ui/Button'
import { SegmentedControl } from '../src/renderer/components/ui/SegmentedControl'
import { Switch } from '../src/renderer/components/ui/Switch'
import { Input } from '../src/renderer/components/ui/Input'
import {
  ThinkingQuietDots,
  StatusBeacon,
  ActivityBadge
} from '../src/renderer/components/ui/StatusIndicators'
import { Modal } from '../src/renderer/components/ui/Modal'
import { Badge } from '../src/renderer/components/ui/Badge'
import { Card } from '../src/renderer/components/ui/Card'
import { Select } from '../src/renderer/components/ui/Select'
import { DropdownMenu } from '../src/renderer/components/ui/DropdownMenu'
import { PersistValueControl } from '../src/renderer/components/PersistValueControl'
import { CharacterAvatar } from '../src/renderer/overlay/CharacterAvatar'
import { HotkeyPanel } from '../src/renderer/overlay/HotkeyPanel'

describe('CDS 原子组件与基础控件测试', () => {
  describe('Button 组件', () => {
    it('正确应用 4 级尺寸类名 (xs, sm, md, lg)', () => {
      const htmlXs = renderToStaticMarkup(
        React.createElement(Button, { size: 'xs' }, 'XS按钮')
      )
      expect(htmlXs).toContain('h-6')
      expect(htmlXs).toContain('text-[11px]')

      const htmlSm = renderToStaticMarkup(
        React.createElement(Button, { size: 'sm' }, 'SM按钮')
      )
      expect(htmlSm).toContain('h-7')
      expect(htmlSm).toContain('text-xs')

      const htmlMd = renderToStaticMarkup(
        React.createElement(Button, { size: 'md' }, 'MD按钮')
      )
      expect(htmlMd).toContain('h-8')
      expect(htmlMd).toContain('text-xs')

      const htmlLg = renderToStaticMarkup(
        React.createElement(Button, { size: 'lg' }, 'LG按钮')
      )
      expect(htmlLg).toContain('h-10')
      expect(htmlLg).toContain('text-sm')
    })

    it('正确应用 5 大变体样式与物理弹簧类', () => {
      const htmlPrimary = renderToStaticMarkup(
        React.createElement(Button, { variant: 'primary' }, '主要')
      )
      expect(htmlPrimary).toContain('bg-primary')
      expect(htmlPrimary).toContain('shadow-cds-sm')
      expect(htmlPrimary).toContain('active:scale-[0.96]')

      const htmlSecondary = renderToStaticMarkup(
        React.createElement(Button, { variant: 'secondary' }, '次要')
      )
      expect(htmlSecondary).toContain('bg-surface')
      expect(htmlSecondary).toContain('border-border/80')

      const htmlGhost = renderToStaticMarkup(
        React.createElement(Button, { variant: 'ghost' }, '幽灵')
      )
      expect(htmlGhost).toContain('bg-transparent')

      const htmlAccent = renderToStaticMarkup(
        React.createElement(Button, { variant: 'accent' }, '强调')
      )
      expect(htmlAccent).toContain('bg-accent/10')

      const htmlDanger = renderToStaticMarkup(
        React.createElement(Button, { variant: 'danger' }, '危险')
      )
      expect(htmlDanger).toContain('bg-danger/10')
    })

    it('支持 loading 与 icon 的光学对齐', () => {
      const htmlLoading = renderToStaticMarkup(
        React.createElement(Button, { loading: true }, '加载中')
      )
      expect(htmlLoading).toContain('align-neg-125')
      expect(htmlLoading).toContain('animate-spin')

      const htmlIcon = renderToStaticMarkup(
        React.createElement(Button, { icon: React.createElement('span', null, '★') }, '带图标')
      )
      expect(htmlIcon).toContain('align-neg-125')
      expect(htmlIcon).toContain('★')
    })
  })

  describe('SegmentedControl 胶囊滑块组件', () => {
    it('正确渲染选项卡与高亮滑动背景', () => {
      const items = [
        { id: 'all', label: '全部', badge: '12' },
        { id: 'enabled', label: '已启用' },
        { id: 'disabled', label: '已禁用', disabled: true }
      ]

      const html = renderToStaticMarkup(
        React.createElement(SegmentedControl, {
          items,
          value: 'all',
          onChange: () => {}
        })
      )

      expect(html).toContain('role="tablist"')
      expect(html).toContain('aria-selected="true"')
      expect(html).toContain('aria-selected="false"')
      expect(html).toContain('bg-segmented-track')
      expect(html).toContain('bg-segmented-thumb')
      expect(html).toContain('font-medium')
      expect(html).toContain('tabular-nums-strict')
      expect(html).toContain('calc(2px + 0 * (100% - 4px) / 3)')
      expect(html).toContain('truncate leading-normal')
    })

    it('equalWidth={false} 时使用 inline-flex 自适应布局且不走等分几何', () => {
      const items = [
        { id: 'all', label: '全部', hint: '显示所有角色' },
        { id: 'hasMods', label: '已安装', badge: '(14)' },
        { id: 'equipped', label: '已启用', badge: '(8)' }
      ]

      const html = renderToStaticMarkup(
        React.createElement(SegmentedControl, {
          items,
          value: 'hasMods',
          onChange: () => {},
          size: 'xs',
          equalWidth: false
        })
      )

      const tablistClass = html.match(/<div role="tablist" class="([^"]+)"/)?.[1] ?? ''
      expect(tablistClass).toContain('inline-flex')
      expect(tablistClass).toContain('h-6')
      expect(tablistClass).not.toContain('inline-grid')
      expect(html).not.toContain('grid-template-columns')
      expect(html).not.toContain('calc(2px +')
      expect(html).toContain('aria-selected="true"')
      expect(html).toContain('tabular-nums-strict')
      expect(html).not.toContain('truncate')
      expect(html).toContain('whitespace-nowrap leading-normal')
      expect(html).toContain('w-auto shrink-0')
      expect(html).toContain('shrink-0 !max-w-none')

      const htmlSm = renderToStaticMarkup(
        React.createElement(SegmentedControl, {
          items,
          value: 'all',
          onChange: () => {},
          size: 'sm',
          equalWidth: false
        })
      )
      expect(htmlSm).toContain('h-7 p-[2px] text-xs')
      expect(htmlSm).toContain('h-full px-2')
      expect(htmlSm).not.toContain('truncate')
    })

    it('支持纯图标项的可访问名称、提示与居中布局', () => {
      const html = renderToStaticMarkup(
        React.createElement(SegmentedControl, {
          items: [
            {
              id: 'list',
              icon: React.createElement('span', null, 'L'),
              hint: '图文列表模式',
              ariaLabel: '图文列表模式'
            },
            {
              id: 'grid',
              icon: React.createElement('span', null, 'G'),
              hint: '网格头像模式',
              ariaLabel: '网格头像模式'
            }
          ],
          value: 'list',
          onChange: () => {},
          size: 'xs'
        })
      )

      expect(html).toContain('aria-label="图文列表模式"')
      expect(html).toContain('aria-label="网格头像模式"')
      expect(html).toContain('inline-flex items-center justify-center')
      expect(html).toContain('align-neg-125 inline-flex')
      expect(html).toContain('calc(2px + 0 * (100% - 4px) / 2)')
      expect(html).not.toContain('leading-normal"></span>')
    })

    it('lg 尺寸的滑块内缩与 3px 轨道内边距保持一致', () => {
      const html = renderToStaticMarkup(
        React.createElement(SegmentedControl, {
          items: [
            { id: 'appearance', label: '外观' },
            { id: 'games', label: '游戏' },
            { id: 'about', label: '关于' }
          ],
          value: 'games',
          onChange: () => {},
          size: 'lg'
        })
      )

      expect(html).toContain('h-10 p-[3px] text-sm font-medium')
      expect(html).toContain('top:3px;bottom:3px')
      expect(html).toContain('calc(3px + 1 * (100% - 6px) / 3)')
      expect(html).toContain('width:calc((100% - 6px) / 3)')
      expect(html).not.toContain('calc(2px +')
    })
  })

  describe('Switch 开关组件', () => {
    it('未开启态使用清晰的中性滑轨、细边与明确的焦点环', () => {
      const html = renderToStaticMarkup(
        React.createElement(Switch, {
          checked: false,
          onChange: () => {},
          label: '启用功能'
        })
      )

      expect(html).toContain('bg-black/[0.10]')
      expect(html).toContain('border-black/[0.12]')
      expect(html).toContain('dark:bg-white/[0.12]')
      expect(html).toContain('dark:border-white/[0.14]')
      expect(html).toContain('peer-focus-visible:ring-2')
      expect(html).toContain('ease-[cubic-bezier(0.16,1,0.3,1)]')
      expect(html).not.toContain('mt-[1px]')
    })

    it('开启态使用主色滑轨并让滑块在轨道内完整居中', () => {
      const html = renderToStaticMarkup(
        React.createElement(Switch, {
          checked: true,
          onChange: () => {}
        })
      )

      expect(html).toContain('flex h-5 w-9 items-center rounded-full border p-0.5')
      expect(html).toContain('bg-primary border-primary')
      expect(html).toContain('translate-x-3.5')
    })
  })

  describe('Input 输入框组件', () => {
    it('默认尺寸与 Select md 一致使用 h-8、rounded-md 与柔和焦点态', () => {
      const html = renderToStaticMarkup(
        React.createElement(Input, {
          value: '',
          onChange: () => {},
          placeholder: '输入路径'
        })
      )

      expect(html).toContain('h-8')
      expect(html).toContain('rounded-md')
      expect(html).toContain('border-border/80')
      expect(html).toContain('focus:ring-2')
      expect(html).not.toContain('rounded-control')
      expect(html).not.toContain('py-2')
    })

    it('ghost 变体继续保持无框透明底', () => {
      const html = renderToStaticMarkup(
        React.createElement(Input, {
          value: '',
          onChange: () => {},
          variant: 'ghost'
        })
      )

      expect(html).toContain('bg-transparent')
      expect(html).toContain('border-0')
      expect(html).not.toContain('h-8')
    })
  })

  describe('SettingsPage 系统设置页', () => {
    const settingsSource = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/pages/SettingsPage.tsx'),
      'utf8'
    )

    it('顶栏图标完成光学对齐，主 Tab 使用 lg 层级', () => {
      expect(settingsSource).toContain(
        '<Settings className="w-5 h-5 text-primary align-neg-125" />'
      )
      expect(settingsSource).toContain('text-lg font-semibold')
      expect(settingsSource).toContain('size="lg"')
    })

    it('移除设置页双环、无效间距与浅色低对比文本', () => {
      expect(settingsSource).not.toMatch(/ring-[12] ring-primary/)
      expect(settingsSource).not.toContain('py-0.2')
      expect(settingsSource).not.toContain('text-slate-300')
      expect(settingsSource).not.toContain('border border-primary/20')
      expect(settingsSource).not.toContain('bg-surface-2 border border-border')
      expect(settingsSource).not.toContain('bg-surface border border-border/60')
    })

    it('使用单层发丝线、下沉表面、数字与图标光学对齐', () => {
      expect(settingsSource).toContain('border-black/[0.06] bg-surface')
      expect(settingsSource).toContain('bg-black/[0.025]')
      expect(settingsSource).toContain('bg-black/[0.035]')
      expect(settingsSource).toContain('tabular-nums-strict')
      expect(settingsSource).toContain('align-neg-125')
      expect(settingsSource).toContain('text-text-muted leading-relaxed')
    })

    it('顶部横幅水印图标完整显示不裁切且不遮挡按钮', () => {
      expect(settingsSource).not.toContain('w-24 h-24')
      expect(settingsSource).not.toContain('-right-3 -bottom-3')
      expect((settingsSource.match(/w-11 h-11 stroke-\[1\.25\]/g) || []).length).toBe(4)
      expect(settingsSource).toContain('-my-3 text-primary/[0.08] dark:text-primary/[0.11]')
    })
  })

  describe('PersistValueControl 紧凑控件', () => {
    const baseVariable = {
      name: 'hairStyle',
      canonicalName: 'hairStyle',
      namespace: 'test\\namespace',
      supported: true,
      defaultValue: '0',
      currentValue: '1',
      iniFile: 'mod.ini'
    }

    it('紧凑枚举使用 CDS 分段轨道与浮起滑块', () => {
      const html = renderToStaticMarkup(
        React.createElement(PersistValueControl, {
          variable: {
            ...baseVariable,
            inputKind: 'enum',
            allowedValues: ['0', '1', '2']
          },
          compact: true,
          onChange: () => {}
        })
      )

      expect(html).toContain('bg-segmented-track')
      expect(html).toContain('bg-segmented-thumb')
      expect(html).toContain('h-6')
      expect(html).toContain('text-[11px]')
      expect(html).toContain('font-medium')
      expect(html).toContain('tabular-nums-strict')
      expect(html).not.toContain('bg-primary')
      expect(html).not.toContain('font-bold')
    })

    it('紧凑开关保留焦点环且不做粗暴缩放', () => {
      const html = renderToStaticMarkup(
        React.createElement(PersistValueControl, {
          variable: {
            ...baseVariable,
            inputKind: 'binary',
            allowedValues: ['0', '1']
          },
          compact: true,
          onChange: () => {}
        })
      )

      expect(html).toContain('role="switch"')
      expect(html).toContain('aria-checked="true"')
      expect(html).toContain('focus-visible:ring-primary/25')
      expect(html).not.toContain('scale-90')
    })
  })

  describe('StatusIndicators 状态组件', () => {
    it('ThinkingQuietDots 渲染 3 个静默波浪点', () => {
      const html = renderToStaticMarkup(React.createElement(ThinkingQuietDots))
      expect(html).toContain('cds-quiet-dot-1')
      expect(html).toContain('cds-quiet-dot-2')
      expect(html).toContain('cds-quiet-dot-3')
    })

    it('StatusBeacon 支持各语义状态与呼吸光晕', () => {
      const htmlOnline = renderToStaticMarkup(
        React.createElement(StatusBeacon, { status: 'online', label: '正常运行' })
      )
      expect(htmlOnline).toContain('animate-ping')
      expect(htmlOnline).toContain('正常运行')

      const htmlIdle = renderToStaticMarkup(
        React.createElement(StatusBeacon, { status: 'idle', label: '空闲' })
      )
      // idle 状态不显示 ping 动效
      expect(htmlIdle).not.toContain('animate-ping')
      expect(htmlIdle).toContain('空闲')

      const htmlClay = renderToStaticMarkup(
        React.createElement(StatusBeacon, { status: 'clay', label: '陶土主题' })
      )
      expect(htmlClay).toContain('bg-clay')
    })

    it('ActivityBadge 渲染胶囊状态小标', () => {
      const html = renderToStaticMarkup(
        React.createElement(ActivityBadge, {
          status: 'busy',
          label: '处理中 (3)',
          variant: 'surface'
        })
      )
      expect(html).toContain('tabular-nums-strict')
      expect(html).toContain('处理中 (3)')
      expect(html).toContain('shadow-cds-sm')
    })
  })

  describe('Modal 模态弹窗组件', () => {
    const modalSource = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/components/ui/Modal.tsx'),
      'utf8'
    )

    it('isOpen 为 false 时返回 null', () => {
      const html = renderToStaticMarkup(
        React.createElement(Modal, {
          isOpen: false,
          onClose: () => {},
          title: '测试标题'
        })
      )
      expect(html).toBe('')
    })

    it('isOpen 为 true 时渲染 CDS 遮罩、圆角与排版类', () => {
      const html = renderToStaticMarkup(
        React.createElement(Modal, {
          isOpen: true,
          onClose: () => {},
          title: '系统提示',
          description: '这是一段测试说明',
          variant: 'warning'
        })
      )
      expect(html).toContain('bg-black/45')
      expect(html).toContain('no-drag fixed inset-0')
      expect(html).toContain('backdrop-blur-sm')
      expect(html).toContain('rounded-2xl')
      expect(html).toContain('shadow-popover')
      expect(html).toContain('text-balance-native')
      expect(html).toContain('text-pretty-native')
      expect(html).toContain('align-neg-125')
    })

    it('容器与分隔线使用 CDS 发丝线，关闭按钮为柔和中性 hover', () => {
      const html = renderToStaticMarkup(
        React.createElement(Modal, {
          isOpen: true,
          onClose: () => {},
          title: 'CDS 弹窗'
        })
      )

      expect(html).toContain('border border-black/[0.06] dark:border-white/[0.08]')
      expect(html).toContain('border-b border-black/[0.06] dark:border-white/[0.08]')
      expect(html).toContain('border-t border-black/[0.06] dark:border-white/[0.08]')
      expect(html).toContain('hover:bg-black/[0.05] dark:hover:bg-white/[0.07]')
      expect(html).toContain('h-10 w-10 shrink-0')
      expect(modalSource).not.toContain('border-border/80')
      expect(modalSource).not.toContain('hover:bg-surface-2')
      expect(modalSource).not.toContain('font-bold')
    })
  })

  describe('StorageHealthModal 存储体检弹窗', () => {
    const storageSource = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/components/StorageHealthModal.tsx'),
      'utf8'
    )

    it('列表行使用无框下沉禁用态与单层发丝线正常态', () => {
      expect(storageSource).toContain(
        "'bg-black/[0.02] dark:bg-white/[0.025] opacity-55 cursor-not-allowed'"
      )
      expect(storageSource).toContain(
        "'border border-black/[0.06] bg-surface shadow-cds-sm hover:border-black/[0.12] hover:bg-surface-2/60 dark:border-white/[0.08] dark:hover:border-white/[0.16] cursor-pointer group'"
      )
      expect(storageSource).toContain(
        'transition-all duration-150 ease-[cubic-bezier(0.16,1,0.3,1)]'
      )
    })

    it('顶部统计、角色汇总与告警使用无框下沉表面，警告条保持单层语义边', () => {
      expect(storageSource).toContain(
        'rounded-xl bg-black/[0.025] p-3 dark:bg-white/[0.03]'
      )
      expect(storageSource).toContain(
        'rounded-xl bg-black/[0.025] px-3 py-2 space-y-1.5 dark:bg-white/[0.03]'
      )
      expect(storageSource).toContain(
        'rounded-xl bg-black/[0.025] px-3.5 py-2 text-xs dark:bg-white/[0.03]'
      )
      expect(storageSource).toContain(
        'rounded-full bg-black/[0.04] text-[11px] text-text tabular-nums-strict dark:bg-white/[0.06]'
      )
      expect(storageSource).toContain(
        'border border-amber-500/20 bg-amber-500/[0.07]'
      )
      expect(storageSource).not.toContain('border-border/80')
      expect(storageSource).not.toContain('border-border/70')
      expect(storageSource).not.toContain('bg-surface-2/40')
      expect(storageSource).not.toContain('bg-surface-2/60 border')
      expect(storageSource).not.toContain('bg-surface-2/70')
    })

    it('字重、数字与图标对齐符合 CDS 规范', () => {
      expect(storageSource).not.toContain('font-bold')
      expect(storageSource).not.toContain('<strong')
      expect((storageSource.match(/tabular-nums-strict/g) || []).length).toBeGreaterThanOrEqual(5)
      expect(storageSource).toContain(
        '<HardDrive className="w-4 h-4 text-primary align-neg-125" />'
      )
      expect(storageSource).toContain(
        '<FileWarning className="w-3.5 h-3.5 shrink-0 align-neg-125" />'
      )
      expect(storageSource).toContain(
        '<Copy className="w-3.5 h-3.5 text-amber-500 align-neg-125" />'
      )
      expect(storageSource).toContain('transition-all align-neg-125')
    })
  })

  describe('HotkeyConflictModal 全库热键冲突检测', () => {
    const conflictSource = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/components/HotkeyConflictModal.tsx'),
      'utf8'
    )

    it('键帽统一复用 detail-kbd，否定修饰键为无边框柔和胶囊', () => {
      expect(conflictSource).toContain(
        "isModifierKey(k) ? 'detail-kbd opacity-75' : 'detail-kbd'"
      )
      expect(conflictSource).toContain(
        'bg-amber-500/12 text-amber-600 dark:text-amber-400 font-medium'
      )
      expect(conflictSource).not.toContain('shadow-2xs')
      expect(conflictSource).not.toContain('border border-amber-500/30')
      expect(conflictSource).not.toContain('border border-primary/25')
    })

    it('冲突分组保留单层语义边，绑定条目使用柔和表面卡片', () => {
      expect(conflictSource).toContain("'border-danger/20 bg-danger/[0.04]'")
      expect(conflictSource).toContain("'border-amber-500/20 bg-amber-500/[0.05]'")
      expect(conflictSource).toContain(
        'bg-surface/95 hover:bg-surface border border-black/[0.05] dark:border-white/[0.07] shadow-cds-sm hover:border-black/[0.12] dark:hover:border-white/[0.14]'
      )
      expect(conflictSource).toContain(
        'transition-all duration-150 ease-[cubic-bezier(0.16,1,0.3,1)]'
      )
      expect(conflictSource).toContain(
        'rounded-xl bg-black/[0.025] p-3 dark:bg-white/[0.03]'
      )
      expect(conflictSource).toContain(
        'rounded-xl bg-black/[0.025] px-3.5 py-2 text-xs dark:bg-white/[0.03]'
      )
      expect(conflictSource).toContain(
        'border border-amber-500/20 bg-amber-500/[0.07]'
      )
      expect(conflictSource).not.toContain('border-border/70')
      expect(conflictSource).not.toContain('bg-surface-2')
      expect(conflictSource).not.toContain('border border-border/60')
    })

    it('字重、数字与图标对齐符合 CDS 规范', () => {
      expect(conflictSource).not.toContain('font-bold')
      expect(conflictSource).not.toContain('<strong')
      expect((conflictSource.match(/tabular-nums-strict/g) || []).length).toBeGreaterThanOrEqual(5)
      expect(conflictSource).toContain(
        '<FileCode2 className="w-3 h-3 shrink-0 text-text-muted/80 align-neg-125" />'
      )
      expect(conflictSource).toContain(
        '<ShieldAlert className="w-4 h-4 shrink-0 align-neg-125" />'
      )
      expect(conflictSource).toContain(
        '<Keyboard className="w-4 h-4 text-primary align-neg-125" />'
      )
      expect(conflictSource).toContain('group-hover:translate-x-0.5 transition-all align-neg-125')
    })
  })

  describe('Badge 组件', () => {
    it('包含 tabular-nums-strict 并支持 clay 变体', () => {
      const htmlClay = renderToStaticMarkup(
        React.createElement(Badge, { variant: 'clay' }, '99+')
      )
      expect(htmlClay).toContain('tabular-nums-strict')
      expect(htmlClay).toContain('bg-clay/10')
      expect(htmlClay).toContain('text-clay')
    })
  })

  describe('Card 组件', () => {
    it('默认使用柔和发丝线与轻阴影，不产生粗描边', () => {
      const html = renderToStaticMarkup(React.createElement(Card, null, '默认卡片'))

      expect(html).toContain('border-black/[0.06]')
      expect(html).toContain('dark:border-white/[0.08]')
      expect(html).toContain('shadow-cds-sm')
      expect(html).not.toContain('ring-2')
    })

    it('selected 使用克制的主色发丝边与中等阴影', () => {
      const html = renderToStaticMarkup(
        React.createElement(Card, { selected: true }, '选中卡片')
      )

      expect(html).toContain('border-primary/30')
      expect(html).toContain('shadow-cds-md')
      expect(html).not.toContain('ring-2')
      expect(html).not.toContain('shadow-md')
    })

    it('hoverable 使用表面抬升与柔和悬停边界', () => {
      const html = renderToStaticMarkup(
        React.createElement(Card, { hoverable: true }, '可悬停卡片')
      )

      expect(html).toContain('hover:border-black/[0.12]')
      expect(html).toContain('dark:hover:border-white/[0.16]')
      expect(html).toContain('hover:shadow-cds-md')
      expect(html).toContain('hover:-translate-y-0.5')
    })
  })

  describe('Select 与 DropdownMenu 组件', () => {
    it('Select 触发器对齐 Button 尺寸阶梯与光学对齐', () => {
      const options = [
        { value: 'status', label: '已启用优先' },
        { value: 'time', label: '最新修改' }
      ]
      const htmlMd = renderToStaticMarkup(
        React.createElement(Select, {
          value: 'status',
          onChange: () => {},
          options,
          size: 'md',
          prefixIcon: React.createElement('span', null, '⇅')
        })
      )
      expect(htmlMd).toContain('h-8')
      expect(htmlMd).toContain('rounded-md')
      expect(htmlMd).toContain('align-neg-125')
      expect(htmlMd).toContain('已启用优先')

      const htmlSm = renderToStaticMarkup(
        React.createElement(Select, {
          value: 'status',
          onChange: () => {},
          options,
          size: 'sm'
        })
      )
      expect(htmlSm).toContain('h-7')
      expect(htmlSm).toContain('rounded-sm')
    })

    it('DropdownMenu 触发器复用 md 按钮与阻尼箭头对齐', () => {
      const html = renderToStaticMarkup(
        React.createElement(DropdownMenu, {
          triggerLabel: '更多',
          items: [{ id: 'a', label: '热键冲突', onSelect: () => {} }]
        })
      )
      expect(html).toContain('h-8')
      expect(html).toContain('rounded-md')
      expect(html).toContain('align-neg-125')
      expect(html).toContain('更多')
    })
  })

  describe('悬浮窗 CDS 规范', () => {
    const avatarSource = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/overlay/CharacterAvatar.tsx'),
      'utf8'
    )
    const hotkeyPanelSource = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/overlay/HotkeyPanel.tsx'),
      'utf8'
    )
    const overlayAppSource = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/overlay/OverlayApp.tsx'),
      'utf8'
    )
    const overlaySources = [avatarSource, hotkeyPanelSource, overlayAppSource].join('\n')

    it('CharacterAvatar 使用过阻尼缓动、柔和中性外环与轻量计数胶囊', () => {
      const html = renderToStaticMarkup(
        React.createElement(CharacterAvatar, {
          name: '安比',
          enabledCount: 2,
          totalCount: 3,
          emphasizeSelected: true
        })
      )

      expect(html).toContain('ease-[cubic-bezier(0.16,1,0.3,1)]')
      expect(html).not.toContain('ease-[cubic-bezier(0.34,1.56,0.64,1)]')
      expect(html).toContain('bg-black/[0.08]')
      expect(html).toContain('dark:bg-white/[0.12]')
      expect(html).toContain('font-title font-semibold')
      expect(html).toContain('bg-surface/95 shadow-cds-sm font-mono font-semibold')
      expect(html).toContain('tabular-nums-strict')
      expect(html).not.toContain('border border-surface')
      expect(html).not.toContain('bg-border/50')
    })

    it('HotkeyPanel 顶栏、全范围横幅与搜索框使用共享 CDS 表面', () => {
      const html = renderToStaticMarkup(
        React.createElement(HotkeyPanel, {
          isOpen: true,
          onClose: () => {},
          characterName: '安比',
          activeGameId: 'zzz',
          modsSignature: 'test-signature',
          onTriggerHotkey: () => {}
        })
      )

      expect(html).toContain('text-xs font-semibold text-text truncate')
      expect(html).toContain('placeholder="搜索 Mod 名称、功能或按键..."')
      expect(html).toContain('h-8 rounded-md')
      expect(html).not.toContain('top-2.5')
      expect(hotkeyPanelSource).not.toContain('border border-border/80')
      expect(hotkeyPanelSource).not.toContain('bg-surface-2/80')
      expect(hotkeyPanelSource).not.toContain('shadow-2xs')
      expect(hotkeyPanelSource).toContain('prefixIcon={<Search className="w-3.5 h-3.5" />}')
      expect(hotkeyPanelSource).toContain(
        'rounded-lg bg-primary/[0.08] text-[11px] text-primary'
      )
      expect(hotkeyPanelSource).toContain('text-primary font-medium')
      expect(hotkeyPanelSource).toContain('tabular-nums-strict')
      expect(hotkeyPanelSource).not.toContain('border border-primary/25')
    })

    it('HotkeyPanel 外层 Mod 卡片与内层快捷键形成清晰单层层级', () => {
      expect(hotkeyPanelSource).toContain(
        'rounded-xl border border-black/[0.06] dark:border-white/[0.08] bg-surface p-2.5 space-y-2 shadow-cds-sm'
      )
      expect(hotkeyPanelSource).toContain(
        'p-2 rounded-lg bg-black/[0.025] hover:bg-black/[0.055] dark:bg-white/[0.03] dark:hover:bg-white/[0.06] transition-all duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] cursor-pointer active:scale-[0.99] select-none group'
      )
      expect(hotkeyPanelSource).toContain(
        'text-[9px] font-medium text-text-muted bg-black/[0.045] dark:bg-white/[0.07] px-1 py-0.5 rounded-full shrink-0'
      )
      expect(hotkeyPanelSource).not.toContain(
        'p-2 rounded-xl bg-surface hover:bg-surface-2'
      )
    })

    it('OverlayApp 消除双环高亮并统一发丝线、柔和表面与阻尼缓动', () => {
      expect(overlaySources).not.toContain('ease-[cubic-bezier(0.34,1.56,0.64,1)]')
      expect(overlaySources).not.toMatch(/ring-[24] ring-primary/)
      expect(overlaySources).not.toContain('ring-4')
      expect(overlaySources).not.toContain('bg-border/50')
      expect(overlaySources).not.toContain('border-border/80')
      expect(overlaySources).not.toContain('bg-surface-2/80')
      expect(overlaySources).not.toContain('shadow-2xs')
      expect(overlaySources).not.toContain('font-bold')
      expect(overlayAppSource).toContain("el.classList.add('ring-1', 'ring-primary/50')")
      expect(overlayAppSource).toContain(
        "setTimeout(() => el.classList.remove('ring-1', 'ring-primary/50'), 1000)"
      )
    })

    it('Mod 卡片使用单层语义边框与主界面 Card 对齐', () => {
      expect(overlayAppSource).toContain(
        'border-primary/40 bg-primary/[0.03] shadow-cds-md dark:bg-primary/[0.08]'
      )
      expect(overlayAppSource).toContain(
        'border-black/[0.06] bg-surface/85 shadow-cds-sm hover:border-black/[0.12]'
      )
      expect(overlayAppSource).toContain(
        'border-primary/50 shadow-cds-md scale-[1.01]'
      )
      expect(overlayAppSource).not.toContain('border-t border-border/50')
      expect(overlayAppSource).not.toContain('border border-border/60')
      expect(overlayAppSource).toContain(
        'bg-black/[0.045] text-text-muted dark:bg-white/[0.07]'
      )
    })

    it('搜索框、抽屉标题与设置卡片复用统一 CDS 层级', () => {
      expect(
        (hotkeyPanelSource.match(/<Input/g) || []).length +
          (overlayAppSource.match(/<Input/g) || []).length
      ).toBe(2)
      expect(overlaySources.match(/prefixIcon=\{<Search className="w-3\.5 h-3\.5" \/>\}/g))
        .toHaveLength(2)
      expect(overlayAppSource).toContain('text-xs font-semibold text-text">角色全览')
      expect(overlayAppSource).toContain('text-xs font-semibold text-text">悬浮窗设置')
      expect(overlayAppSource).toContain('border-primary/30 bg-primary/[0.03] shadow-cds-md')
      expect(overlayAppSource).toContain('bg-primary/12 text-primary')
      expect(
        overlayAppSource.match(
          /rounded-xl bg-surface-2\/40 border border-black\/\[0\.06\] dark:border-white\/\[0\.08\][^"]*shadow-cds-sm/g
        )
      ).toHaveLength(6)
    })
  })

  describe('Header 顶栏组件尺寸一致性', () => {
    const headerSource = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/components/Header.tsx'),
      'utf8'
    )

    it('游戏选择框与中间导航、右侧按钮统一使用 32px (md) 规格', () => {
      expect(headerSource).toMatch(/size="md"\s+className="w-40 xl:w-44 font-semibold"/)
      expect(headerSource).toContain('popupClassName="w-52"')
      expect(headerSource).not.toContain('size="sm"')
    })
  })
})

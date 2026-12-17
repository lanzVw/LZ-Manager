import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'
import { canSaveCloudSecrets } from '../src/renderer/utils/cloud-secret-save'

/**
 * 回归来源（M5 R6）：系统安全存储不可用时「保存密码」仍可点击，输入密码后由 IPC 报错。
 * 可用性未知（尚未回读或回读失败）也按不可保存处理，避免先放行再依赖主进程兜底。
 * 组件接线仅做源码静态断言（仓库没有 jsdom/testing-library，不是 React 组件行为测试）。
 */
describe('保存云密码按钮的可用性判定 (R6)', () => {
  it('仅在状态明确报告 safeStorage 可用时允许保存', () => {
    expect(canSaveCloudSecrets({ safeStorageAvailable: true })).toBe(true)
    expect(canSaveCloudSecrets({ safeStorageAvailable: false })).toBe(false)
  })

  it.each([null, undefined, {}, { safeStorageAvailable: null }, { safeStorageAvailable: 'true' }, { safeStorageAvailable: 1 }])(
    '状态未知或字段不是布尔 true（%j）时失败关闭',
    (status) => {
      expect(canSaveCloudSecrets(status as any)).toBe(false)
    }
  )

  it('只读判定，不修改主进程返回的状态对象', () => {
    const status = Object.freeze({ safeStorageAvailable: true, hasWebdavPassword: false })
    expect(canSaveCloudSecrets(status)).toBe(true)
    expect(status).toEqual({ safeStorageAvailable: true, hasWebdavPassword: false })
  })
})

describe('SettingsPage 密码保存接线（静态源码断言，非组件行为测试）', () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'src/renderer/pages/SettingsPage.tsx'), 'utf8')
  const loadStart = source.indexOf('const loadCloudSecretStatus = async () => {')
  const loadEnd = source.indexOf('useEffect(() => {', loadStart)
  const loadHandler = loadStart >= 0 && loadEnd > loadStart ? source.slice(loadStart, loadEnd) : ''
  const saveStart = source.indexOf('const handleSaveCloudSecrets = async () => {')
  const saveEnd = source.indexOf('const handleClearCloudSecret = async', saveStart)
  const saveHandler = saveStart >= 0 && saveEnd > saveStart ? source.slice(saveStart, saveEnd) : ''
  const buttonAt = source.indexOf('loading={savingSecrets}')
  const button = buttonAt >= 0 ? source.slice(buttonAt, source.indexOf('</Button>', buttonAt) + '</Button>'.length) : ''

  it('根据安全存储可用性派生保存权限，并在密码状态变化时重新计算', () => {
    expect(source).toContain("from '../utils/cloud-secret-save'")
    expect(source).toContain('const cloudSecretsWritable = canSaveCloudSecrets(cloudSecrets)')
  })

  it('「保存密码」按钮绑定禁用态，loading 不再单独决定是否可点', () => {
    expect(button).toContain('loading={savingSecrets}')
    expect(button).toContain('disabled={!cloudSecretsWritable}')
    expect(button).toContain('onClick={handleSaveCloudSecrets}')
    expect(button).toContain('保存密码')
  })

  it('处理函数在读取草稿或调用 setSecrets 之前也拒绝不可用/未知状态', () => {
    const guardAt = saveHandler.indexOf('if (!cloudSecretsWritable) {')
    const setSecretsAt = saveHandler.indexOf('window.lz.cloud.setSecrets(payload)')
    expect(guardAt).toBeGreaterThan(0)
    expect(setSecretsAt).toBeGreaterThan(guardAt)
    expect(saveHandler.slice(guardAt, setSecretsAt)).toMatch(/return\s*\n/)
    expect(saveHandler.slice(guardAt, guardAt + 260)).toContain('当前无法确认系统安全存储可用，未保存任何密码')
    expect(saveHandler).not.toContain('await window.lz.cloud.setSecrets(payload)\n      if (res.ok)')
  })

  it('密码状态读取失败时清空已知可用性，不沿用上一次的 true 继续放行', () => {
    expect(loadHandler).toContain('if (res.ok) setCloudSecrets(res.data)')
    expect(loadHandler.match(/setCloudSecrets\(null\)/g)?.length).toBe(2)
  })

  it('状态未知不伪装成「未设置」，页面保留无法保存的原因说明', () => {
    expect(source).toContain(": '状态未知'")
    expect(source.match(/已设置，留空保持不变' : '未设置'\s*: '状态未知'/g)?.length).toBe(2)
    expect(source).toContain("{!cloudSecretsWritable && (")
    expect(source).toContain('系统安全存储不可用，密码无法以加密形式落盘；请检查系统凭据服务后再保存。')
    expect(source).toContain('尚未读取到系统安全存储状态，暂时无法保存密码；请检查系统凭据服务后重新打开设置页。')
  })
})

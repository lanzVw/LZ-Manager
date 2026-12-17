import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'
import {
  parseUploadLimitKBps,
  settleUploadLimitInput
} from '../src/renderer/utils/upload-limit-input'

/**
 * 回归来源（M5 R5）：上传限速输入框在清空/逐字编辑的中间态立即写回 0，
 * 把「暂时没填完」误当成「不限速」。这里锁定纯解析/失焦归一的语义；
 * 组件接线只做源码静态断言（仓库没有 jsdom/testing-library，不是 React 行为测试）。
 */
describe('上传限速草稿的解析与归一 (R5)', () => {
  it.each([
    ['2048', 2048, '2048'],
    ['0', 0, '0'],
    [' 0 ', 0, '0'],
    ['-0', 0, '0'],
    ['-0.000', 0, '0'],
    ['0e-999', 0, '0'],
    ['001024', 1024, '1024'],
    ['512.5', 512.5, '512.5'],
    ['.5', 0.5, '0.5'],
    ['5.', 5, '5'],
    ['1e3', 1000, '1000'],
    ['\t64\r\n', 64, '64']
  ])('合法值 %j 归一为 %d，显示为规范十进制 %j', (raw, value, input) => {
    expect(parseUploadLimitKBps(raw)).toBe(value)
    const settled = settleUploadLimitInput(raw, 2048)
    expect(settled).toEqual({ value, input, valid: true })
    expect(Object.is(settled.value, -0)).toBe(false)
  })

  it.each(['', ' ', '\t\r\n', '-', '-1', '-0.5', 'abc', '12abc', 'NaN', 'Infinity', '-Infinity', '1e999', '0x10'])(
    '空串/非有限/负数/非法文本 %j 不产生数值，也不被当成不限速',
    (raw) => {
      expect(parseUploadLimitKBps(raw)).toBeNull()
      expect(settleUploadLimitInput(raw, 2048)).toEqual({ value: 2048, input: '2048', valid: false })
    }
  )

  it.each(['1e-400', '-1e-400', '1e-324', '-1e-324', '0.0000000000000000000000001e-400'])(
    '会下溢成 ±0 的非零极小值 %j 不被误判为显式不限速',
    (raw) => {
      expect(parseUploadLimitKBps(raw)).toBeNull()
      expect(settleUploadLimitInput(raw, 512)).toEqual({ value: 512, input: '512', valid: false })
    }
  )
})

describe('SettingsPage 上传限速草稿接线（静态源码断言，非组件行为测试）', () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'src/renderer/pages/SettingsPage.tsx'), 'utf8')
  const inputTag = source.match(/<Input\s+type="number"[\s\S]*?\/>/)?.[0] ?? ''
  const saveStart = source.indexOf('const handleSaveCloudConfig = async () => {')
  const saveEnd = source.indexOf('const handleSaveCloudSecrets = async', saveStart)
  const saveHandler = saveStart >= 0 && saveEnd > saveStart ? source.slice(saveStart, saveEnd) : ''
  const testStart = source.indexOf('const handleTestCloudConnection = async () => {')
  const testEnd = source.indexOf('const handlePullManifest = async', testStart)
  const testHandler = testStart >= 0 && testEnd > testStart ? source.slice(testStart, testEnd) : ''

  it('输入框绑定本地字符串草稿，输入过程不直接写数值配置', () => {
    expect(source).toContain("from '../utils/upload-limit-input'")
    expect(source).toContain('const [uploadLimitInput, setUploadLimitInput] = useState(() => String(cloudForm.uploadLimitKBps))')
    expect(inputTag).toContain('value={uploadLimitInput}')
    expect(inputTag).toMatch(/onChange=\{\(e\)\s*=>\s*setUploadLimitInput\(e\.target\.value\)\}/)
    expect(inputTag).toContain('onBlur={commitUploadLimitInput}')
    expect(inputTag).not.toContain('patchCloudForm')
    expect(source).not.toContain('Math.max(0, Number(e.target.value) || 0)')
  })

  it('失焦、保存与测试连接都先经同一归一函数，只有合法新值才覆盖数值配置', () => {
    expect(source).toContain('const settled = settleUploadLimitInput(uploadLimitInput, cloudForm.uploadLimitKBps)')
    expect(source).toContain('setUploadLimitInput(settled.input)')
    expect(saveHandler).toContain('const uploadLimitKBps = commitUploadLimitInput()')
    expect(saveHandler).toMatch(/uploadLimitKBps:\s*uploadLimitKBps,/)
    expect(testHandler).toContain('const uploadLimitKBps = commitUploadLimitInput()')
    expect(testHandler).toMatch(/configOverride:\s*\{[^}]*uploadLimitKBps\s*\}/)
  })

  it('存量配置同步与保存回读后用落盘数值重置草稿，避免界面保留未提交文本', () => {
    const syncStart = source.indexOf('const cloudArchiveSignature =')
    const syncEnd = source.indexOf('const handleSaveCloudConfig = async', syncStart)
    const syncEffect = syncStart >= 0 && syncEnd > syncStart ? source.slice(syncStart, syncEnd) : ''
    expect(syncEffect).toContain('setUploadLimitInput(String(nextCloudForm.uploadLimitKBps))')
    expect(saveHandler).toContain('setUploadLimitInput(String(nextCloudForm.uploadLimitKBps))')
  })

  it('提交的限速与主进程清洗契约一致：计算后仍是有限非负数', () => {
    for (const raw of ['', ' ', '-1', 'NaN', 'Infinity', '1e999']) {
      const settled = settleUploadLimitInput(raw, 2048)
      expect(Number.isFinite(settled.value) && settled.value >= 0).toBe(true)
      expect(settled.value).toBe(2048)
    }
    const unlimited = settleUploadLimitInput('0', 2048)
    expect(unlimited.valid).toBe(true)
    expect(unlimited.value).toBe(0)
  })
})

import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'

function readSource(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8')
}

describe('损坏 WAL 隔离后的 IPC 与界面暴露接线 (R1)', () => {
  it('getQueueState 返回已隔离文件名，CloudContext 刷新/清空，主界面横幅逐项展示', () => {
    const main = readSource('src/main/index.ts')
    expect(main).toMatch(/import\s*\{[\s\S]*?listQuarantinedWalFiles[\s\S]*?\}\s*from '\.\.\/core\/cloud-wal'/)
    expect(main).toMatch(/manualRecoveries,\s*\/\/[^\n]*\n\s*quarantinedWal:\s*listQuarantinedWalFiles\(\)/)
    expect(main).toMatch(/ipcMain\.handle\('cloud:getQueueState'[\s\S]*?quarantinedWal:\s*listQuarantinedWalFiles\(\)/)

    const context = readSource('src/renderer/contexts/CloudContext.tsx')
    expect(context).toMatch(/quarantinedWal:\s*WalQuarantinedFile\[\]/)
    expect(context).toContain('const [quarantinedWal, setQuarantinedWal] = useState<WalQuarantinedFile[]>([])')
    expect(context).toContain('setQuarantinedWal(res.data.quarantinedWal || [])')
    expect(context.match(/^\s*quarantinedWal,$/gm)?.length).toBeGreaterThanOrEqual(2)

    const app = readSource('src/renderer/App.tsx')
    expect(app).toMatch(/const \{ manualRecoveries, quarantinedWal, retryManualRecovery \} = useCloud\(\)/)
    expect(app).toContain('quarantinedWal.filter(')
    expect(app).toContain('{item.quarantinedName}')
    expect(app).toContain('发现损坏的云端事务记录，已隔离保留')
    expect(app).toContain('该记录不会自动恢复或删除')
  })
})

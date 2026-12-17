import os from 'os'
import path from 'path'
import { describe, expect, it, vi } from 'vitest'
import { probeFreeDiskBytes } from '../src/core/cloud-disk-space'
import { toWinLongPath } from '../src/core/user-paths'

const dir = path.join(os.tmpdir(), 'lz-disk-probe-target')

describe('cloud-disk-space 可用空间探测', () => {
  it('优先使用异步 statfs，并把 bavail × bsize 原样换算为字节', async () => {
    const statfs = vi.fn().mockResolvedValue({ bavail: 100, bsize: 4096 })
    const statfsSync = vi.fn()
    await expect(probeFreeDiskBytes(dir, { statfs, statfsSync })).resolves.toBe(409600)
    expect(statfs).toHaveBeenCalledTimes(1)
    expect(statfs).toHaveBeenCalledWith(toWinLongPath(dir))
    expect(statfsSync).not.toHaveBeenCalled()
  })

  it('异步结果为零是有效的“空间不足”证据，不能被回退覆盖', async () => {
    const statfs = vi.fn().mockResolvedValue({ bavail: 0, bsize: 4096 })
    const statfsSync = vi.fn().mockReturnValue({ bavail: 1_000_000, bsize: 4096 })
    await expect(probeFreeDiskBytes(dir, { statfs, statfsSync })).resolves.toBe(0)
    expect(statfsSync).not.toHaveBeenCalled()
  })

  it('异步 API 缺失或拒绝时回退同步 statfsSync', async () => {
    const statfsSync = vi.fn().mockReturnValue({ bavail: 2048, bsize: 512 })
    await expect(probeFreeDiskBytes(dir, { statfsSync })).resolves.toBe(1048576)
    await expect(probeFreeDiskBytes(dir, {
      statfs: vi.fn().mockRejectedValue(new Error('ENOSYS')),
      statfsSync
    })).resolves.toBe(1048576)
    expect(statfsSync).toHaveBeenCalledTimes(2)
    expect(statfsSync).toHaveBeenLastCalledWith(toWinLongPath(dir))
  })

  it.each([
    ['NaN', { bavail: NaN, bsize: 4096 }],
    ['可回收块为负', { bavail: -1, bsize: 4096 }],
    ['块大小为负', { bavail: 10, bsize: -4096 }],
    ['块大小为零', { bavail: 10, bsize: 0 }],
    ['块大小非数值', { bavail: 10, bsize: '4096' }],
    ['缺少字段', { bsize: 4096 }],
    ['乘积溢出', { bavail: Number.MAX_VALUE, bsize: 4096 }],
    ['空结果', undefined]
  ])('异步结果无效（%s）时尝试同步回退', async (_name, invalid) => {
    const statfsSync = vi.fn().mockReturnValue({ bavail: 3, bsize: 4096 })
    await expect(probeFreeDiskBytes(dir, {
      statfs: vi.fn().mockResolvedValue(invalid),
      statfsSync
    })).resolves.toBe(12288)
    expect(statfsSync).toHaveBeenCalledTimes(1)
  })

  it('同步结果无效或同步调用抛错时返回 null，不伪造可用空间', async () => {
    const statfs = vi.fn().mockRejectedValue(new Error('ENOSYS'))
    await expect(probeFreeDiskBytes(dir, { statfs, statfsSync: vi.fn().mockReturnValue({ bavail: NaN, bsize: 4096 }) })).resolves.toBeNull()
    await expect(probeFreeDiskBytes(dir, { statfs, statfsSync: vi.fn().mockReturnValue({ bavail: 0, bsize: 0 }) })).resolves.toBeNull()
    await expect(probeFreeDiskBytes(dir, { statfs, statfsSync: vi.fn().mockImplementation(() => { throw new Error('EPERM') }) })).resolves.toBeNull()
    await expect(probeFreeDiskBytes(dir, {
      statfs: vi.fn().mockReturnValue(Promise.reject(new Error('EIO'))),
      statfsSync: vi.fn().mockReturnValue(null)
    })).resolves.toBeNull()
  })

  it('两种 API 都不存在时返回 null，而不是把未知当成空间充足', async () => {
    await expect(probeFreeDiskBytes(dir, {})).resolves.toBeNull()
  })
})

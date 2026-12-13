import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { BeginWalTransactionInput } from '../src/core/cloud-wal'
import {
  CloudWalError,
  atomicSwapModDir,
  beginTransaction,
  buildSiblingPaths,
  completeTransaction,
  getWalDirPath,
  getWalFilePath,
  listPendingTransactions,
  patchTransaction,
  readTransaction,
  recoverPendingTransactions,
  renameWithRetry,
  updatePhase
} from '../src/core/cloud-wal'

let root = ''
let modParent = ''
let modDir = ''
let txSeq = 0

function writeAt(dir: string, relPath: string, content: string): string {
  const abs = path.join(dir, relPath)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content)
  return abs
}

function makeMod(name: string): string {
  const dir = path.join(modParent, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'a.ini'), 'old')
  return dir
}

function beginFor(
  targetModDir: string,
  overrides: Partial<BeginWalTransactionInput> = {}
): ReturnType<typeof beginTransaction> {
  const txId = overrides.txId ?? `tx${++txSeq}`
  const siblings = buildSiblingPaths(targetModDir, txId)
  return beginTransaction({
    txId,
    type: 'archive',
    gameId: 'zzz',
    modKey: 'character/mod',
    modDir: targetModDir,
    stageDir: siblings.stageDir,
    backupDir: siblings.backupDir,
    archiveId: 'archive-1',
    archiveSha256: 'a'.repeat(64),
    archiveSize: 1,
    unpackedSize: 1,
    unpackedFileCount: 1,
    contentFingerprint: 'f'.repeat(64),
    ...overrides
  })
}

function walExists(txId: string): boolean {
  return fs.existsSync(getWalFilePath(txId))
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-cloud-wal-'))
  // getCloudWalDir() 在调用时读取 APPDATA，测试期间固定到临时目录
  vi.stubEnv('APPDATA', root)
  modParent = path.join(root, 'mods')
  fs.mkdirSync(modParent, { recursive: true })
  modDir = makeMod('MyMod')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
})

describe('cloud-wal 持久化', () => {
  it('begin 落盘到 cloud-wal/tx-<txId>.json，并列出 pending', () => {
    const tx = beginFor(modDir)

    expect(getWalDirPath()).toBe(path.join(root, 'LZ Manager', 'cloud-wal'))
    expect(walExists(tx.txId)).toBe(true)
    expect(tx.phase).toBe('preparing')
    expect(tx.manifestCommitted).toBe(false)
    expect(tx.updatedAt).toBe(tx.createdAt)

    const pending = listPendingTransactions()
    expect(pending.map((item) => item.txId)).toEqual([tx.txId])
    expect(readTransaction(tx.txId)?.modDir).toBe(modDir)
  })

  it('updatePhase / patch 会重写 WAL 并更新时间', () => {
    const tx = beginFor(modDir)
    updatePhase(tx.txId, 'uploading')
    const patched = patchTransaction(tx.txId, {
      phase: 'staging',
      manifestCommitted: true,
      lastError: 'probe'
    })

    expect(patched.phase).toBe('staging')
    expect(patched.manifestCommitted).toBe(true)
    expect(patched.lastError).toBe('probe')
    expect(typeof patched.updatedAt).toBe('string')
    expect(readTransaction(tx.txId)?.phase).toBe('staging')
  })

  it('completeTransaction 清理 backupDir、临时包与 WAL，且可重复调用', async () => {
    const tempArchive = writeAt(modParent, 'archive.7z', 'zip')
    const tx = beginFor(modDir, { tempArchivePath: tempArchive })
    fs.mkdirSync(tx.backupDir, { recursive: true })
    fs.writeFileSync(path.join(tx.backupDir, 'old.ini'), 'old')
    savePhase(tx.txId, 'swapped')

    await completeTransaction(tx.txId)
    expect(fs.existsSync(tx.backupDir)).toBe(false)
    expect(fs.existsSync(tempArchive)).toBe(false)
    expect(walExists(tx.txId)).toBe(false)

    await expect(completeTransaction(tx.txId)).resolves.toBeUndefined()
  })

  it('WAL JSON 损坏时 warn 并跳过，不误判为空目录', async () => {
    fs.mkdirSync(getWalDirPath(), { recursive: true })
    fs.writeFileSync(path.join(getWalDirPath(), 'tx-broken.json'), '{ not json')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    expect(listPendingTransactions()).toEqual([])
    expect(warn.mock.calls.some((args) => String(args[0]).includes('tx-broken.json'))).toBe(true)

    const summary = await recoverPendingTransactions()
    expect(summary.corrupt).toEqual(['tx-broken.json'])
    expect(summary.manual).toEqual([])
  })

  it('拒绝非同级兄弟目录与重复 txId', () => {
    const tx = beginFor(modDir)
    expect(() => beginTransaction({
      txId: 'bad-path',
      type: 'archive',
      gameId: 'zzz',
      modKey: 'k',
      modDir,
      stageDir: path.join(root, 'elsewhere', '.__lzt_stage_bad-path'),
      backupDir: path.join(path.dirname(modDir), '.__lzt_bak_bad-path'),
      archiveId: 'a',
      archiveSha256: 'a'.repeat(64),
      archiveSize: 1,
      unpackedSize: 1,
      unpackedFileCount: 1,
      contentFingerprint: 'f'.repeat(64)
    })).toThrowError(CloudWalError)

    expect(() => beginFor(modDir, { txId: tx.txId })).toThrowError(/已存在/)
  })

  it('buildSiblingPaths 生成同级隐藏兄弟目录', () => {
    const siblings = buildSiblingPaths(modDir, 'abc123')
    expect(path.dirname(siblings.stageDir)).toBe(path.dirname(modDir))
    expect(path.dirname(siblings.backupDir)).toBe(path.dirname(modDir))
    expect(path.basename(siblings.stageDir)).toBe('.__lzt_stage_abc123')
    expect(path.basename(siblings.backupDir)).toBe('.__lzt_bak_abc123')
  })
})

function savePhase(txId: string, phase: Parameters<typeof updatePhase>[1]): void {
  updatePhase(txId, phase)
}

describe('T13 崩溃自愈（4 种崩溃态）', () => {
  it.each(['preparing', 'uploading', 'staging'] as const)(
    '%s：清理 stageDir/临时包与 WAL，原 Mod 不受影响',
    async (phase) => {
      const target = makeMod(`crash-${phase}`)
      const tempArchive = writeAt(modParent, `${phase}.7z`, 'zip')
      const tx = beginFor(target, { txId: `id-${phase}`, tempArchivePath: tempArchive })
      const stageFile = writeAt(tx.stageDir, 'new.ini', 'new')
      savePhase(tx.txId, phase)

      const summary = await recoverPendingTransactions()

      expect(summary.recovered).toContain(tx.txId)
      expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
      expect(fs.existsSync(tx.stageDir)).toBe(false)
      expect(fs.existsSync(stageFile)).toBe(false)
      expect(fs.existsSync(tempArchive)).toBe(false)
      expect(walExists(tx.txId)).toBe(false)
    }
  )

  it('swapping：第一重已移走、stage 尚在时回滚 backupDir → modDir', async () => {
    const target = makeMod('crash-swapping')
    const tx = beginFor(target, { txId: 'id-swapping' })
    writeAt(tx.stageDir, 'new.ini', 'new')
    savePhase(tx.txId, 'swapping')
    fs.renameSync(target, tx.backupDir)

    const summary = await recoverPendingTransactions()

    expect(summary.recovered).toContain(tx.txId)
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.existsSync(tx.backupDir)).toBe(false)
    expect(fs.existsSync(tx.stageDir)).toBe(false)
    expect(walExists(tx.txId)).toBe(false)
  })

  it('swapping 中间态：两重 rename 已完成但状态未落盘时补记为 swapped，等待清单补提交', async () => {
    const target = makeMod('crash-swapping-done')
    const tx = beginFor(target, { txId: 'id-swapping-done' })
    writeAt(tx.stageDir, 'a.ini', 'new')
    savePhase(tx.txId, 'swapping')
    fs.renameSync(target, tx.backupDir)
    fs.renameSync(tx.stageDir, target)

    const summary = await recoverPendingTransactions()

    expect(summary.pendingManifestCommit).toContain(tx.txId)
    expect(readTransaction(tx.txId)?.phase).toBe('swapped')
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('new')
    expect(fs.existsSync(tx.backupDir)).toBe(true)
    expect(walExists(tx.txId)).toBe(true)
  })

  it('swapped + manifestCommitted=true：清理 backupDir 与 WAL', async () => {
    const target = makeMod('crash-swapped')
    const tx = beginFor(target, { txId: 'id-swapped' })
    writeAt(tx.stageDir, 'a.ini', 'new')
    savePhase(tx.txId, 'swapped')
    fs.renameSync(target, tx.backupDir)
    fs.renameSync(tx.stageDir, target)
    patchTransaction(tx.txId, { manifestCommitted: true })

    const summary = await recoverPendingTransactions()

    expect(summary.recovered).toContain(tx.txId)
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('new')
    expect(fs.existsSync(tx.backupDir)).toBe(false)
    expect(walExists(tx.txId)).toBe(false)
  })

  it('swapped + manifestCommitted=false：保留 backupDir 与 WAL，交给 service 补提交', async () => {
    const target = makeMod('crash-swapped-pending')
    const tx = beginFor(target, { txId: 'id-swapped-pending' })
    writeAt(tx.stageDir, 'a.ini', 'new')
    savePhase(tx.txId, 'swapped')
    fs.renameSync(target, tx.backupDir)
    fs.renameSync(tx.stageDir, target)

    const summary = await recoverPendingTransactions()

    expect(summary.pendingManifestCommit).toContain(tx.txId)
    expect(summary.recovered).not.toContain(tx.txId)
    expect(fs.existsSync(tx.backupDir)).toBe(true)
    expect(walExists(tx.txId)).toBe(true)
  })

  it('needs_manual_recovery：绝不删除 backupDir，WAL 保留并返回人工项', async () => {
    const target = makeMod('crash-manual')
    const tx = beginFor(target, { txId: 'id-manual', type: 'restore' })
    fs.renameSync(target, tx.backupDir)
    savePhase(tx.txId, 'needs_manual_recovery')
    patchTransaction(tx.txId, { lastError: '两次 rename 均失败' })

    const summary = await recoverPendingTransactions()

    expect(summary.manual).toHaveLength(1)
    expect(summary.manual[0]).toMatchObject({
      txId: tx.txId,
      gameId: 'zzz',
      modDir: target,
      backupDir: tx.backupDir,
      type: 'restore',
      lastError: '两次 rename 均失败'
    })
    expect(fs.readFileSync(path.join(tx.backupDir, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.existsSync(target)).toBe(false)
    expect(walExists(tx.txId)).toBe(true)
  })
})

describe('atomicSwapModDir', () => {
  it('正常路径：交换成功后停在 swapped，complete 才清理 backupDir 与 WAL', async () => {
    const target = makeMod('swap-ok')
    const tx = beginFor(target, { txId: 'id-swap-ok' })
    writeAt(tx.stageDir, 'a.ini', 'new')

    const swapped = await atomicSwapModDir(tx)

    expect(swapped.phase).toBe('swapped')
    expect(readTransaction(tx.txId)?.phase).toBe('swapped')
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('new')
    expect(fs.readFileSync(path.join(tx.backupDir, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.existsSync(tx.stageDir)).toBe(false)
    expect(walExists(tx.txId)).toBe(true)

    await completeTransaction(tx.txId)
    expect(fs.existsSync(tx.backupDir)).toBe(false)
    expect(walExists(tx.txId)).toBe(false)
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('new')
  })

  it('第二步失败时自动回滚，原 Mod 恢复且清理 stage/WAL', async () => {
    const target = makeMod('swap-rollback')
    const tx = beginFor(target, { txId: 'id-rollback' })
    writeAt(tx.stageDir, 'a.ini', 'new')
    const realRename = fs.promises.rename.bind(fs.promises)
    const hooks = {
      renameFn: async (src: string, dest: string) => {
        if (path.resolve(src) === path.resolve(tx.stageDir) && path.resolve(dest) === path.resolve(target)) {
          const err: any = new Error('simulated io error')
          err.code = 'EIO'
          throw err
        }
        await realRename(src, dest)
      }
    }

    await expect(atomicSwapModDir(tx, hooks)).rejects.toMatchObject({ code: 'EIO' })

    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.existsSync(tx.stageDir)).toBe(false)
    expect(fs.existsSync(tx.backupDir)).toBe(false)
    expect(walExists(tx.txId)).toBe(false)
  })

  it('回滚也失败时进入 needs_manual_recovery，backupDir 完好', async () => {
    const target = makeMod('swap-manual')
    const tx = beginFor(target, { txId: 'id-swap-manual' })
    writeAt(tx.stageDir, 'a.ini', 'new')
    const realRename = fs.promises.rename.bind(fs.promises)
    const hooks = {
      renameFn: async (src: string, dest: string) => {
        const isStageToMod = path.resolve(src) === path.resolve(tx.stageDir) && path.resolve(dest) === path.resolve(target)
        const isBackupToMod = path.resolve(src) === path.resolve(tx.backupDir) && path.resolve(dest) === path.resolve(target)
        if (isStageToMod || isBackupToMod) {
          const err: any = new Error('simulated io error')
          err.code = 'EIO'
          throw err
        }
        await realRename(src, dest)
      }
    }

    let caught: any
    try {
      await atomicSwapModDir(tx, hooks)
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(CloudWalError)
    expect(caught.code).toBe('CLOUD_MANUAL_RECOVERY_REQUIRED')

    expect(readTransaction(tx.txId)?.phase).toBe('needs_manual_recovery')
    expect(fs.readFileSync(path.join(tx.backupDir, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.existsSync(target)).toBe(false)
    expect(fs.existsSync(tx.stageDir)).toBe(true)
    expect(walExists(tx.txId)).toBe(true)
  })
})

describe('返工：WAL 篡改防护与补齐状态', () => {
  it('atomicSwapModDir 在 WAL 被篡改 stageDir 时拒绝交换，三目录均未被触碰', async () => {
    const target = makeMod('swap-tampered')
    const tx = beginFor(target, { txId: 'id-swap-tampered' })
    const foreignStage = path.join(root, 'foreign-stage')
    fs.mkdirSync(foreignStage, { recursive: true })
    fs.writeFileSync(path.join(foreignStage, 'keep.ini'), 'keep')
    const walPath = getWalFilePath(tx.txId)
    const raw = JSON.parse(fs.readFileSync(walPath, 'utf8'))
    raw.stageDir = foreignStage
    fs.writeFileSync(walPath, JSON.stringify(raw, null, 2))

    await expect(atomicSwapModDir(tx)).rejects.toMatchObject({ code: 'CLOUD_INVALID_PATH' })

    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.readFileSync(path.join(foreignStage, 'keep.ini'), 'utf8')).toBe('keep')
    expect(fs.existsSync(tx.backupDir)).toBe(false)
    expect(walExists(tx.txId)).toBe(true)
    expect(readTransaction(tx.txId)?.phase).toBe('preparing')
  })

  it('completeTransaction 遇到 tempArchivePath 指向目录时跳过删除并 warn', async () => {
    const target = makeMod('temp-dir-complete')
    const tempDir = path.join(modParent, 'temp-dir-complete-archive')
    fs.mkdirSync(tempDir, { recursive: true })
    fs.writeFileSync(path.join(tempDir, 'keep.ini'), 'keep')
    const tx = beginFor(target, { txId: 'id-temp-complete', tempArchivePath: tempDir })
    savePhase(tx.txId, 'swapped')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await completeTransaction(tx.txId)

    expect(fs.readFileSync(path.join(tempDir, 'keep.ini'), 'utf8')).toBe('keep')
    expect(walExists(tx.txId)).toBe(false)
    expect(warn.mock.calls.some((args) => String(args[0]).includes('非普通文件'))).toBe(true)
  })

  it('recoverPendingTransactions 遇到 tempArchivePath 指向目录时跳过删除并 warn', async () => {
    const target = makeMod('temp-dir-recover')
    const tempDir = path.join(modParent, 'temp-dir-recover-archive')
    fs.mkdirSync(tempDir, { recursive: true })
    fs.writeFileSync(path.join(tempDir, 'keep.ini'), 'keep')
    const tx = beginFor(target, { txId: 'id-temp-recover', tempArchivePath: tempDir })
    writeAt(tx.stageDir, 'new.ini', 'new')
    savePhase(tx.txId, 'staging')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const summary = await recoverPendingTransactions()

    expect(summary.recovered).toContain(tx.txId)
    expect(fs.readFileSync(path.join(tempDir, 'keep.ini'), 'utf8')).toBe('keep')
    expect(fs.existsSync(tx.stageDir)).toBe(false)
    expect(walExists(tx.txId)).toBe(false)
    expect(warn.mock.calls.some((args) => String(args[0]).includes('非普通文件'))).toBe(true)
  })

  it('WAL 内 backupDir 越出兄弟约束时列入 corrupt，不触碰被指向目录、保留 WAL', async () => {
    const tx = beginFor(modDir, { txId: 'id-tampered' })
    const ordinary = path.join(modParent, 'ordinary')
    fs.mkdirSync(ordinary, { recursive: true })
    fs.writeFileSync(path.join(ordinary, 'keep.ini'), 'keep')
    const walPath = getWalFilePath(tx.txId)
    const raw = JSON.parse(fs.readFileSync(walPath, 'utf8'))
    raw.backupDir = ordinary
    fs.writeFileSync(walPath, JSON.stringify(raw, null, 2))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const summary = await recoverPendingTransactions()

    expect(summary.corrupt).toEqual([`tx-${tx.txId}.json`])
    expect(summary.manual).toEqual([])
    expect(fs.readFileSync(path.join(ordinary, 'keep.ini'), 'utf8')).toBe('keep')
    expect(walExists(tx.txId)).toBe(true)
    expect(warn.mock.calls.some((args) => String(args[0]).includes('不合规'))).toBe(true)
  })

  it('swapping 且 modDir 与 backupDir 同时存在时转人工，三者与 WAL 均保留', async () => {
    const target = makeMod('swap-ambiguous')
    const tx = beginFor(target, { txId: 'id-ambiguous' })
    writeAt(tx.stageDir, 'new.ini', 'new')
    fs.mkdirSync(tx.backupDir, { recursive: true })
    fs.writeFileSync(path.join(tx.backupDir, 'bak.ini'), 'bak')
    savePhase(tx.txId, 'swapping')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const summary = await recoverPendingTransactions()

    expect(summary.manual.map((item) => item.txId)).toContain(tx.txId)
    expect(readTransaction(tx.txId)?.phase).toBe('needs_manual_recovery')
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.existsSync(tx.stageDir)).toBe(true)
    expect(fs.readFileSync(path.join(tx.backupDir, 'bak.ini'), 'utf8')).toBe('bak')
    expect(walExists(tx.txId)).toBe(true)
    expect(warn.mock.calls.some((args) => String(args[0]).includes('同时存在'))).toBe(true)
  })

  it('swapping 且 modDir 完好、无 backupDir 时照常清理并保留 Mod 内容', async () => {
    const target = makeMod('swap-clean')
    const tx = beginFor(target, { txId: 'id-clean' })
    writeAt(tx.stageDir, 'new.ini', 'new')
    savePhase(tx.txId, 'swapping')

    const summary = await recoverPendingTransactions()

    expect(summary.recovered).toContain(tx.txId)
    expect(summary.manual).toEqual([])
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.existsSync(tx.stageDir)).toBe(false)
    expect(walExists(tx.txId)).toBe(false)
  })

  it('swapping 且 modDir、backupDir 均缺失时转人工，stage 不删', async () => {
    const tx = beginFor(modDir, { txId: 'id-both-missing' })
    writeAt(tx.stageDir, 'new.ini', 'new')
    savePhase(tx.txId, 'swapping')
    fs.rmSync(modDir, { recursive: true, force: true })

    const summary = await recoverPendingTransactions()

    expect(summary.manual.map((item) => item.txId)).toContain(tx.txId)
    expect(fs.existsSync(tx.stageDir)).toBe(true)
    expect(walExists(tx.txId)).toBe(true)
  })

  it('atomicSwapModDir 首重 rename 失败时直接抛出，WAL 停留在 swapping 且不转人工', async () => {
    const target = makeMod('swap-first-fail')
    const tx = beginFor(target, { txId: 'id-first-fail' })
    const hooks = {
      renameFn: async () => {
        const err: any = new Error('simulated io error')
        err.code = 'EIO'
        throw err
      }
    }

    await expect(atomicSwapModDir(tx, hooks)).rejects.toMatchObject({ code: 'EIO' })

    expect(readTransaction(tx.txId)?.phase).toBe('swapping')
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.existsSync(tx.stageDir)).toBe(false)
    expect(walExists(tx.txId)).toBe(true)
    const summary = await recoverPendingTransactions()
    expect(summary.manual).toEqual([])
  })

  it('WAL 内容 txId 与文件名不一致时列入 corrupt，不执行恢复', async () => {
    const tx = beginFor(modDir, { txId: 'inner-id' })
    writeAt(tx.stageDir, 'new.ini', 'new')
    const mismatched = path.join(getWalDirPath(), 'tx-other-id.json')
    fs.renameSync(getWalFilePath(tx.txId), mismatched)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const summary = await recoverPendingTransactions()

    expect(summary.corrupt).toEqual(['tx-other-id.json'])
    expect(summary.recovered).toEqual([])
    expect(fs.existsSync(tx.stageDir)).toBe(true)
    expect(fs.existsSync(mismatched)).toBe(true)
    expect(warn).toHaveBeenCalled()
  })

  it('completeTransaction 对非 swapped 阶段抛 CLOUD_INVALID_PATH，且不删除 WAL', async () => {
    const tx = beginFor(modDir)
    savePhase(tx.txId, 'uploading')

    await expect(completeTransaction(tx.txId)).rejects.toMatchObject({
      code: 'CLOUD_INVALID_PATH'
    })
    expect(walExists(tx.txId)).toBe(true)
  })
})

describe('T14 renameWithRetry 与长路径', () => {
  it('前 3 次 EBUSY 第 4 次成功，退避参数按注入值执行', async () => {
    let attempts = 0
    const sleeps: number[] = []
    await renameWithRetry('src', 'dest', {
      retryDelaysMs: [1, 2, 3, 4, 5],
      renameFn: async () => {
        attempts++
        if (attempts <= 3) {
          const err: any = new Error('busy')
          err.code = 'EBUSY'
          throw err
        }
      },
      sleepFn: async (ms) => { sleeps.push(ms) }
    })

    expect(attempts).toBe(4)
    expect(sleeps).toEqual([1, 2, 3])
  })

  it('非可重试错误立即抛出，不等待', async () => {
    let attempts = 0
    const sleeps: number[] = []
    await expect(renameWithRetry('src', 'dest', {
      retryDelaysMs: [1, 2, 3],
      renameFn: async () => {
        attempts++
        const err: any = new Error('missing')
        err.code = 'ENOENT'
        throw err
      },
      sleepFn: async (ms) => { sleeps.push(ms) }
    })).rejects.toMatchObject({ code: 'ENOENT' })

    expect(attempts).toBe(1)
    expect(sleeps).toEqual([])
  })

  it('可重试错误耗尽次数后抛出', async () => {
    let attempts = 0
    const sleeps: number[] = []
    await expect(renameWithRetry('src', 'dest', {
      retryDelaysMs: [5, 6],
      renameFn: async () => {
        attempts++
        const err: any = new Error('locked')
        err.code = 'EPERM'
        throw err
      },
      sleepFn: async (ms) => { sleeps.push(ms) }
    })).rejects.toMatchObject({ code: 'EPERM' })

    expect(attempts).toBe(3)
    expect(sleeps).toEqual([5, 6])
  })

  it('≥240 字符深路径交换成功（全程经 toWinLongPath）', async () => {
    let deep = path.join(root, 'deep')
    fs.mkdirSync(deep)
    for (let i = 0; i < 6; i++) {
      deep = path.join(deep, 'd'.repeat(40))
      fs.mkdirSync(deep)
    }
    const src = path.join(deep, 'source')
    const dest = path.join(deep, 'target')
    fs.mkdirSync(src)
    fs.writeFileSync(path.join(src, 'a.ini'), 'x')

    expect(dest.length).toBeGreaterThanOrEqual(240)
    await renameWithRetry(src, dest)

    expect(fs.existsSync(dest)).toBe(true)
    expect(fs.existsSync(src)).toBe(false)
  })
})

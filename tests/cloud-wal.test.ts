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
  discardUnswappedTransaction,
  getWalDirPath,
  getWalFilePath,
  listPendingTransactions,
  listQuarantinedWalFiles,
  patchTransaction,
  readTransaction,
  recoverPendingTransactions,
  renameWithRetry,
  rollbackManualTransaction,
  updatePhase
} from '../src/core/cloud-wal'

let root = ''
let modParent = ''
let modRoot = ''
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
  modRoot = path.join(root, 'mods')
  modParent = path.join(modRoot, 'characters')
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
    const tempArchive = writeAt(path.join(modRoot, '.lz_cloud_tmp'), 'temp-complete.7z', 'zip')
    const tx = beginFor(modDir, { txId: 'temp-complete', tempArchivePath: tempArchive })
    fs.mkdirSync(tx.backupDir, { recursive: true })
    fs.writeFileSync(path.join(tx.backupDir, 'old.ini'), 'old')
    savePhase(tx.txId, 'swapped')

    await completeTransaction(tx.txId)
    expect(fs.existsSync(tx.backupDir)).toBe(false)
    expect(fs.existsSync(tempArchive)).toBe(false)
    expect(walExists(tx.txId)).toBe(false)

    await expect(completeTransaction(tx.txId)).resolves.toBeUndefined()
  })

  it('WAL JSON 损坏时 warn、跳过并以 .corrupt 隔离，恢复摘要与列表可核验且下次不再告警', async () => {
    fs.mkdirSync(getWalDirPath(), { recursive: true })
    const badPath = path.join(getWalDirPath(), 'tx-broken.json')
    const raw = '{ not json'
    fs.writeFileSync(badPath, raw)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    expect(listPendingTransactions()).toEqual([])
    expect(warn.mock.calls.some((args) => String(args[0]).includes('tx-broken.json'))).toBe(true)

    const summary = await recoverPendingTransactions()
    const quarantinedPath = path.join(getWalDirPath(), 'tx-broken.json.corrupt')
    expect(summary.corrupt).toEqual(['tx-broken.json'])
    expect(summary.manual).toEqual([])
    expect(summary.quarantined).toEqual([
      {
        originalName: 'tx-broken.json',
        quarantinedName: 'tx-broken.json.corrupt',
        reason: 'JSON 解析失败'
      }
    ])
    expect(fs.existsSync(badPath)).toBe(false)
    expect(fs.readFileSync(quarantinedPath, 'utf8')).toBe(raw)
    expect(listPendingTransactions()).toEqual([])
    expect(listQuarantinedWalFiles()).toEqual([
      { originalName: 'tx-broken.json', quarantinedName: 'tx-broken.json.corrupt' }
    ])

    warn.mockClear()
    const again = await recoverPendingTransactions()
    expect(again.corrupt).toEqual([])
    expect(again.quarantined).toEqual([])
    expect(warn).not.toHaveBeenCalled()
    expect(fs.readFileSync(quarantinedPath, 'utf8')).toBe(raw)
  })

  it('同名损坏 WAL 再次出现时隔离文件名递增，不覆盖先前的现场', async () => {
    fs.mkdirSync(getWalDirPath(), { recursive: true })
    const badPath = path.join(getWalDirPath(), 'tx-repeat.json')
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    fs.writeFileSync(badPath, '{ first')
    const first = await recoverPendingTransactions()
    fs.writeFileSync(badPath, '{ second')
    const second = await recoverPendingTransactions()

    expect(first.quarantined.map((item) => item.quarantinedName)).toEqual(['tx-repeat.json.corrupt'])
    expect(second.quarantined.map((item) => item.quarantinedName)).toEqual(['tx-repeat.json.corrupt.1'])
    expect(fs.readFileSync(path.join(getWalDirPath(), 'tx-repeat.json.corrupt'), 'utf8')).toBe('{ first')
    expect(fs.readFileSync(path.join(getWalDirPath(), 'tx-repeat.json.corrupt.1'), 'utf8')).toBe('{ second')
    expect(listQuarantinedWalFiles().map((item) => item.quarantinedName)).toEqual([
      'tx-repeat.json.corrupt',
      'tx-repeat.json.corrupt.1'
    ])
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

describe('人工恢复的幂等回滚（绝不把已还原原目录伪装成 swapped）', () => {
  it('重命名回滚后崩溃留下的 manual WAL 再次重试只清理废料，不进入已交换状态', async () => {
    const target = makeMod('manual-restored')
    const tx = beginFor(target, { txId: 'manual-restored', tempArchivePath: path.join(modRoot, '.lz_cloud_tmp', 'manual-restored.7z') })
    fs.mkdirSync(path.dirname(tx.tempArchivePath!), { recursive: true })
    fs.writeFileSync(tx.tempArchivePath!, 'zip')
    writeAt(tx.stageDir, 'partial.ini', 'new')
    savePhase(tx.txId, 'needs_manual_recovery')

    expect(await rollbackManualTransaction(tx.txId)).toBe(true)
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
    expect(walExists(tx.txId)).toBe(false)
    expect(fs.existsSync(tx.stageDir)).toBe(false)
    expect(fs.existsSync(tx.tempArchivePath!)).toBe(false)
    expect(await rollbackManualTransaction(tx.txId)).toBe(false)
  })

  it('原目录缺失且备份仍在时还原原 Mod，再清理 stage/temp 与 WAL', async () => {
    const target = makeMod('manual-pending')
    const tx = beginFor(target, { txId: 'manual-pending', tempArchivePath: path.join(modRoot, '.lz_cloud_tmp', 'manual-pending.7z') })
    fs.mkdirSync(path.dirname(tx.tempArchivePath!), { recursive: true })
    fs.writeFileSync(tx.tempArchivePath!, 'zip')
    writeAt(tx.stageDir, 'partial.ini', 'new')
    fs.renameSync(target, tx.backupDir)
    savePhase(tx.txId, 'needs_manual_recovery')

    expect(await rollbackManualTransaction(tx.txId)).toBe(true)
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.existsSync(tx.backupDir)).toBe(false)
    expect(walExists(tx.txId)).toBe(false)
  })

  it('已提交清单的 manual 清理失败不允许按回滚删除 WAL', async () => {
    const target = makeMod('manual-committed')
    const tx = beginFor(target, { txId: 'manual-committed', manifestCommitted: true })
    fs.mkdirSync(tx.backupDir, { recursive: true })
    savePhase(tx.txId, 'needs_manual_recovery')

    expect(await rollbackManualTransaction(tx.txId)).toBe(false)
    expect(walExists(tx.txId)).toBe(true)
    expect(fs.existsSync(tx.backupDir)).toBe(true)
  })
})

describe('T13 崩溃自愈（4 种崩溃态）', () => {
  it.each(['preparing', 'uploading', 'staging'] as const)(
    '%s：清理 stageDir/临时包与 WAL，原 Mod 不受影响',
    async (phase) => {
      const target = makeMod(`crash-${phase}`)
      const tempArchive = writeAt(path.join(modRoot, '.lz_cloud_tmp'), `id-${phase}.7z`, 'zip')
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

  function committedSwappedArchive(txId: string): { target: string; tx: ReturnType<typeof beginFor> } {
    const target = makeMod(`committed-${txId}`)
    const tx = beginFor(target, { txId })
    writeAt(tx.stageDir, 'a.ini', 'new')
    savePhase(tx.txId, 'swapped')
    fs.renameSync(target, tx.backupDir)
    fs.renameSync(tx.stageDir, target)
    patchTransaction(tx.txId, { manifestCommitted: true })
    return { target, tx }
  }

  it('swapped + manifestCommitted=true 的归档没有远端校验钩子时保留 backupDir 与 WAL', async () => {
    const { target, tx } = committedSwappedArchive('id-swapped')

    const summary = await recoverPendingTransactions()

    expect(summary.recovered).not.toContain(tx.txId)
    expect(summary.pendingCommittedCleanup).toEqual([tx.txId])
    expect(summary.manual).toEqual([])
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('new')
    expect(fs.readFileSync(path.join(tx.backupDir, 'a.ini'), 'utf8')).toBe('old')
    expect(walExists(tx.txId)).toBe(true)
  })

  it('归档清理前先等待远端摘要校验成功，校验时备份仍在', async () => {
    const { target, tx } = committedSwappedArchive('id-swapped-verified')
    const order: string[] = []

    const summary = await recoverPendingTransactions({
      beforeCleanupArchive: async (candidate) => {
        expect(candidate.txId).toBe(tx.txId)
        expect(candidate.manifestCommitted).toBe(true)
        expect(fs.existsSync(candidate.backupDir)).toBe(true)
        order.push('verified')
      }
    })

    expect(order).toEqual(['verified'])
    expect(summary.recovered).toContain(tx.txId)
    expect(summary.pendingCommittedCleanup).toEqual([])
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('new')
    expect(fs.existsSync(tx.backupDir)).toBe(false)
    expect(walExists(tx.txId)).toBe(false)
  })

  it('归档远端摘要校验失败时转人工告警并原样保留备份，不删除 WAL', async () => {
    const { target, tx } = committedSwappedArchive('id-swapped-corrupt')

    const summary = await recoverPendingTransactions({
      beforeCleanupArchive: async () => {
        throw new Error('远端 SHA-256 不一致')
      }
    })

    expect(summary.recovered).not.toContain(tx.txId)
    expect(summary.pendingCommittedCleanup).toEqual([])
    expect(summary.manual).toHaveLength(1)
    expect(summary.manual[0]).toMatchObject({
      txId: tx.txId,
      type: 'archive',
      backupDir: tx.backupDir,
      lastError: expect.stringContaining('远端 SHA-256 不一致')
    })
    expect(readTransaction(tx.txId)).toMatchObject({
      phase: 'needs_manual_recovery',
      manifestCommitted: true
    })
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('new')
    expect(fs.readFileSync(path.join(tx.backupDir, 'a.ini'), 'utf8')).toBe('old')
    expect(walExists(tx.txId)).toBe(true)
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

describe('discardUnswappedTransaction 即时清理', () => {
  function stagedTx(txId: string, phase: 'preparing' | 'uploading' | 'staging' | 'swapping' | 'swapped' | 'needs_manual_recovery') {
    const target = makeMod(`discard-${txId}`)
    const tempArchive = writeAt(path.join(modRoot, '.lz_cloud_tmp'), `${txId}.7z`, 'zip')
    const tx = beginFor(target, { txId, tempArchivePath: tempArchive })
    writeAt(tx.stageDir, 'a.ini', 'new')
    savePhase(tx.txId, phase)
    return { target, tx, tempArchive }
  }

  it.each(['preparing', 'uploading', 'staging'] as const)('%s：原目录未动，可立即清理 stage、临时包与 WAL', async (phase) => {
    const { target, tx, tempArchive } = stagedTx(`ok-${phase}`, phase)

    expect(await discardUnswappedTransaction(tx.txId)).toBe(true)

    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.existsSync(tx.stageDir)).toBe(false)
    expect(fs.existsSync(tempArchive)).toBe(false)
    expect(walExists(tx.txId)).toBe(false)
  })

  it('swapping 但原目录完好且没有 backup：证明尚未交换，可立即清理废料', async () => {
    const { target, tx, tempArchive } = stagedTx('first-rename-failed', 'swapping')

    expect(await discardUnswappedTransaction(tx.txId)).toBe(true)

    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.existsSync(tx.backupDir)).toBe(false)
    expect(fs.existsSync(tx.stageDir)).toBe(false)
    expect(fs.existsSync(tempArchive)).toBe(false)
    expect(walExists(tx.txId)).toBe(false)
  })

  it.each(['swapped', 'needs_manual_recovery'] as const)('%s：可能已交换或待人工确认，绝不丢弃现场', async (phase) => {
    const { target, tx, tempArchive } = stagedTx(`keep-${phase}`, phase)
    fs.renameSync(target, tx.backupDir)
    fs.renameSync(tx.stageDir, target)

    expect(await discardUnswappedTransaction(tx.txId)).toBe(false)

    expect(fs.readFileSync(path.join(tx.backupDir, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('new')
    expect(fs.existsSync(tempArchive)).toBe(true)
    expect(walExists(tx.txId)).toBe(true)
    expect(readTransaction(tx.txId)?.phase).toBe(phase)
  })

  it('swapping 且原目录与 backup 同时存在：状态不明时保留全部现场', async () => {
    const { target, tx, tempArchive } = stagedTx('swapping-ambiguous', 'swapping')
    fs.mkdirSync(tx.backupDir, { recursive: true })
    fs.writeFileSync(path.join(tx.backupDir, 'a.ini'), 'backup')

    expect(await discardUnswappedTransaction(tx.txId)).toBe(false)

    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.readFileSync(path.join(tx.backupDir, 'a.ini'), 'utf8')).toBe('backup')
    expect(fs.existsSync(tx.stageDir)).toBe(true)
    expect(fs.existsSync(tempArchive)).toBe(true)
    expect(walExists(tx.txId)).toBe(true)
  })

  it('backup 路径存在非目录条目（异常占用）：同样视为状态不明确，不清理 WAL 或 stage', async () => {
    const { target, tx, tempArchive } = stagedTx('backup-occupied-file', 'staging')
    fs.writeFileSync(tx.backupDir, 'unexpected-entry', 'utf8')

    expect(await discardUnswappedTransaction(tx.txId)).toBe(false)

    expect(fs.readFileSync(tx.backupDir, 'utf8')).toBe('unexpected-entry')
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.existsSync(tx.stageDir)).toBe(true)
    expect(fs.existsSync(tempArchive)).toBe(true)
    expect(walExists(tx.txId)).toBe(true)
  })

  it('WAL 被篡改成同父目录但不同事务的 stage 兄弟：在删除前拒绝，替身目录保留', async () => {
    const { target, tx, tempArchive } = stagedTx('bound-stage', 'staging')
    const decoyDir = path.join(modParent, '.__lzt_stage_other-transaction')
    writeAt(decoyDir, 'keep.ini', 'keep')
    const walFile = getWalFilePath(tx.txId)
    const raw = JSON.parse(fs.readFileSync(walFile, 'utf8'))
    raw.stageDir = decoyDir
    fs.writeFileSync(walFile, JSON.stringify(raw))

    await expect(discardUnswappedTransaction(tx.txId)).rejects.toMatchObject({ code: 'CLOUD_INVALID_PATH' })

    expect(fs.readFileSync(path.join(decoyDir, 'keep.ini'), 'utf8')).toBe('keep')
    expect(fs.existsSync(tx.stageDir)).toBe(true)
    expect(fs.existsSync(tempArchive)).toBe(true)
    expect(walExists(tx.txId)).toBe(true)
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
  })

  it('WAL 被篡改成同父目录但不同事务的 backup 兄弟：拒绝而非仅因目录存在就当作可恢复状态', async () => {
    const { target, tx, tempArchive } = stagedTx('bound-backup', 'staging')
    const decoyBackup = path.join(modParent, '.__lzt_bak_other-transaction')
    writeAt(decoyBackup, 'keep.ini', 'keep')
    const walFile = getWalFilePath(tx.txId)
    const raw = JSON.parse(fs.readFileSync(walFile, 'utf8'))
    raw.backupDir = decoyBackup
    fs.writeFileSync(walFile, JSON.stringify(raw))

    await expect(discardUnswappedTransaction(tx.txId)).rejects.toMatchObject({ code: 'CLOUD_INVALID_PATH' })

    expect(fs.readFileSync(path.join(decoyBackup, 'keep.ini'), 'utf8')).toBe('keep')
    expect(fs.existsSync(tx.stageDir)).toBe(true)
    expect(fs.existsSync(tempArchive)).toBe(true)
    expect(walExists(tx.txId)).toBe(true)
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
  })

  it('begin 拒绝把 Mod 目录本身当作 stage（即使目录名碰巧符合隐藏前缀）', () => {
    const aliasDir = path.join(modParent, '.__lzt_stage_alias-id')
    fs.mkdirSync(aliasDir, { recursive: true })
    expect(() => beginFor(aliasDir, { txId: 'alias-id', stageDir: aliasDir })).toThrowError(CloudWalError)
    expect(listPendingTransactions()).toEqual([])
  })

  it('WAL 与 backupDir 同时存在时即使 phase 仍写着未交换，也保留全部现场', async () => {
    const { target, tx, tempArchive } = stagedTx('phase-lies-backup-exists', 'staging')
    fs.mkdirSync(tx.backupDir, { recursive: true })
    fs.writeFileSync(path.join(tx.backupDir, 'marker.ini'), 'occupied')

    expect(await discardUnswappedTransaction(tx.txId)).toBe(false)

    expect(fs.existsSync(tx.stageDir)).toBe(true)
    expect(fs.existsSync(tempArchive)).toBe(true)
    expect(walExists(tx.txId)).toBe(true)
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
  })

  it('swapping 且实际已第一重改名（原目录缺失、backup 存在）：不当作可丢弃，保留备份/WAL', async () => {
    const { target, tx, tempArchive } = stagedTx('left-shifted', 'swapping')
    fs.renameSync(target, tx.backupDir)

    expect(await discardUnswappedTransaction(tx.txId)).toBe(false)

    expect(fs.existsSync(target)).toBe(false)
    expect(fs.readFileSync(path.join(tx.backupDir, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.existsSync(tx.stageDir)).toBe(true)
    expect(fs.existsSync(tempArchive)).toBe(true)
    expect(walExists(tx.txId)).toBe(true)
  })

  it('manifestCommitted=true 的未交换 WAL 不按废料丢弃', async () => {
    const { target, tx, tempArchive } = stagedTx('premature-committed', 'staging')
    patchTransaction(tx.txId, { manifestCommitted: true })

    expect(await discardUnswappedTransaction(tx.txId)).toBe(false)

    expect(readTransaction(tx.txId)).toMatchObject({ phase: 'staging', manifestCommitted: true })
    expect(fs.existsSync(tx.stageDir)).toBe(true)
    expect(fs.existsSync(tempArchive)).toBe(true)
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
  })

  it('清理临时包失败：WAL/stage 均保留，原目录完好；故障解除后重试才整体收尾', async () => {
    const { target, tx, tempArchive } = stagedTx('temp-unlink-fails', 'staging')
    let blocked = true
    const hooks = {
      removeFn: async (dest: string) => {
        if (blocked && path.resolve(dest) === path.resolve(tempArchive)) {
          throw Object.assign(new Error('temp locked'), { code: 'EBUSY' })
        }
        await fs.promises.rm(dest, { recursive: true, force: true })
      }
    }

    await expect(discardUnswappedTransaction(tx.txId, hooks)).rejects.toMatchObject({ code: 'EBUSY' })
    expect(fs.existsSync(tempArchive)).toBe(true)
    expect(fs.existsSync(tx.stageDir)).toBe(true)
    expect(walExists(tx.txId)).toBe(true)
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')

    blocked = false
    expect(await discardUnswappedTransaction(tx.txId, hooks)).toBe(true)
    expect(fs.existsSync(tempArchive)).toBe(false)
    expect(fs.existsSync(tx.stageDir)).toBe(false)
    expect(walExists(tx.txId)).toBe(false)
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
  })

  it('清理 stage 失败：已删临时包不阻止保留 WAL 与 stage，重试只收尾剩余项', async () => {
    const { target, tx, tempArchive } = stagedTx('stage-rm-fails', 'staging')
    let blocked = true
    const hooks = {
      removeFn: async (dest: string) => {
        if (blocked && path.resolve(dest) === path.resolve(tx.stageDir)) {
          throw Object.assign(new Error('stage locked'), { code: 'EBUSY' })
        }
        await fs.promises.rm(dest, { recursive: true, force: true })
      }
    }

    await expect(discardUnswappedTransaction(tx.txId, hooks)).rejects.toMatchObject({ code: 'EBUSY' })
    expect(fs.existsSync(tempArchive)).toBe(false)
    expect(fs.existsSync(tx.stageDir)).toBe(true)
    expect(walExists(tx.txId)).toBe(true)
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')

    blocked = false
    expect(await discardUnswappedTransaction(tx.txId, hooks)).toBe(true)
    expect(fs.existsSync(tx.stageDir)).toBe(false)
    expect(walExists(tx.txId)).toBe(false)
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
  })

  it('WAL 被篡改成越界兄弟路径时在删除任何文件前拒绝', async () => {
    const { target, tx, tempArchive } = stagedTx('tampered-discard', 'staging')
    const victimDir = path.join(root, 'outside-stage')
    fs.mkdirSync(victimDir, { recursive: true })
    fs.writeFileSync(path.join(victimDir, 'keep.ini'), 'keep')
    const walFile = getWalFilePath(tx.txId)
    const raw = JSON.parse(fs.readFileSync(walFile, 'utf8'))
    raw.stageDir = victimDir
    fs.writeFileSync(walFile, JSON.stringify(raw))

    await expect(discardUnswappedTransaction(tx.txId)).rejects.toMatchObject({ code: 'CLOUD_INVALID_PATH' })

    expect(fs.existsSync(path.join(victimDir, 'keep.ini'))).toBe(true)
    expect(fs.existsSync(tempArchive)).toBe(true)
    expect(walExists(tx.txId)).toBe(true)
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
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

  it('第二步失败且回滚成功后 stage 清理失败：不丢 WAL，失败结果保留原目录并可由恢复重试清理', async () => {
    const target = makeMod('swap-rollback-cleanup-fail')
    const tx = beginFor(target, { txId: 'id-rollback-cleanup-fail' })
    writeAt(tx.stageDir, 'a.ini', 'new')
    const realRename = fs.promises.rename.bind(fs.promises)
    const realRm = fs.promises.rm.bind(fs.promises)
    const hooks = {
      renameFn: async (src: string, dest: string) => {
        if (path.resolve(src) === path.resolve(tx.stageDir) && path.resolve(dest) === path.resolve(target)) {
          throw Object.assign(new Error('simulated swap io error'), { code: 'EIO' })
        }
        await realRename(src, dest)
      },
      removeFn: async (dest: string) => {
        if (path.resolve(dest) === path.resolve(tx.stageDir)) {
          throw Object.assign(new Error('simulated stage busy'), { code: 'EBUSY' })
        }
        await realRm(dest, { recursive: true, force: true })
      }
    }

    await expect(atomicSwapModDir(tx, hooks)).rejects.toMatchObject({ code: 'EIO', message: 'simulated swap io error' })

    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.existsSync(tx.backupDir)).toBe(false)
    expect(fs.existsSync(tx.stageDir)).toBe(true)
    expect(readTransaction(tx.txId)?.phase).toBe('swapping')
    expect(walExists(tx.txId)).toBe(true)

    const summary = await recoverPendingTransactions()
    expect(summary.recovered).toContain(tx.txId)
    expect(fs.readFileSync(path.join(target, 'a.ini'), 'utf8')).toBe('old')
    expect(fs.existsSync(tx.stageDir)).toBe(false)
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
    const tempDir = path.join(modRoot, '.lz_cloud_tmp', 'id-temp-complete.7z')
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
    const tempDir = path.join(modRoot, '.lz_cloud_tmp', 'id-temp-recover.7z')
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

  it('被篡改的 tempArchivePath 指向任意常规文件时隔离 WAL 且绝不删除受害文件', async () => {
    const victim = writeAt(modParent, 'keep-me.txt', 'user data')
    const tx = beginFor(modDir, { txId: 'id-tampered-temp' })
    const tampered = { ...tx, phase: 'staging', tempArchivePath: victim }
    fs.writeFileSync(getWalFilePath(tx.txId), JSON.stringify(tampered, null, 2))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const summary = await recoverPendingTransactions()

    expect(fs.readFileSync(victim, 'utf8')).toBe('user data')
    expect(fs.existsSync(getWalFilePath(tx.txId))).toBe(false)
    expect(summary.recovered).not.toContain(tx.txId)
    expect(summary.corrupt).toContain(`tx-${tx.txId}.json`)
    expect(summary.quarantined.some((item) => item.originalName === `tx-${tx.txId}.json`)).toBe(true)
    expect(warn).toHaveBeenCalled()
  })

  it('允许实际 Mod 根下的 .lz_cloud_tmp 与 LocalAppData 回退目录中的本事务归档', () => {
    const primary = path.join(modRoot, '.lz_cloud_tmp', 'owned-primary.7z')
    expect(beginFor(modDir, { txId: 'owned-primary', tempArchivePath: primary }).tempArchivePath).toBe(primary)
    const local = path.join(root, 'local-appdata')
    vi.stubEnv('LOCALAPPDATA', local)
    const fallback = path.join(local, 'LZ Manager', 'cache', 'cloud_tmp', 'owned-fallback.7z')
    expect(beginFor(modDir, { txId: 'owned-fallback', tempArchivePath: fallback }).tempArchivePath).toBe(fallback)
    expect(readTransaction('owned-fallback')?.tempArchivePath).toBe(fallback)
  })

  it.each([
    ['任意目录的 cloud_tmp', (id: string) => path.join(root, 'outside', 'cloud_tmp', `${id}.7z`)],
    ['角色目录下伪造的 .lz_cloud_tmp', (id: string) => path.join(modParent, '.lz_cloud_tmp', `${id}.7z`)]
  ])('%s 不视为受管临时路径：begin 拒绝且恢复隔离 WAL、不删受害者', async (_label, forge) => {
    const txId = 'forged-temp'
    const victim = writeAt(path.dirname(forge(txId)), path.basename(forge(txId)), 'user data')
    expect(() => beginFor(modDir, { txId, tempArchivePath: victim })).toThrowError(CloudWalError)
    expect(walExists(txId)).toBe(false)

    const tx = beginFor(modDir, { txId })
    fs.writeFileSync(getWalFilePath(txId), JSON.stringify({ ...tx, phase: 'staging', tempArchivePath: victim }, null, 2))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const summary = await recoverPendingTransactions()

    expect(fs.readFileSync(victim, 'utf8')).toBe('user data')
    expect(summary.corrupt).toEqual([`tx-${txId}.json`])
    expect(summary.recovered).toEqual([])
    expect(summary.quarantined.some((item) => item.originalName === `tx-${txId}.json`)).toBe(true)
    expect(warn).toHaveBeenCalled()
  })

  it('WAL 内 backupDir 越出兄弟约束时 quarantine 保留原文，不触碰被指向目录且不再参与恢复', async () => {
    const tx = beginFor(modDir, { txId: 'id-tampered' })
    const ordinary = path.join(modParent, 'ordinary')
    fs.mkdirSync(ordinary, { recursive: true })
    fs.writeFileSync(path.join(ordinary, 'keep.ini'), 'keep')
    const walPath = getWalFilePath(tx.txId)
    const rawText = fs.readFileSync(walPath, 'utf8')
    const raw = JSON.parse(rawText)
    raw.backupDir = ordinary
    const tamperedText = JSON.stringify(raw, null, 2)
    fs.writeFileSync(walPath, tamperedText)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const summary = await recoverPendingTransactions()
    const quarantinedPath = path.join(getWalDirPath(), `tx-${tx.txId}.json.corrupt`)

    expect(summary.corrupt).toEqual([`tx-${tx.txId}.json`])
    expect(summary.manual).toEqual([])
    expect(summary.quarantined.map((item) => item.originalName)).toEqual([`tx-${tx.txId}.json`])
    expect(fs.readFileSync(path.join(ordinary, 'keep.ini'), 'utf8')).toBe('keep')
    expect(walExists(tx.txId)).toBe(false)
    expect(fs.readFileSync(quarantinedPath, 'utf8')).toBe(tamperedText)
    expect(listPendingTransactions()).toEqual([])
    expect(listQuarantinedWalFiles().map((item) => item.quarantinedName)).toEqual([
      `tx-${tx.txId}.json.corrupt`
    ])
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

  it('WAL 内容 txId 与文件名不一致时 quarantine，不执行恢复且保留 stage 现场', async () => {
    const tx = beginFor(modDir, { txId: 'inner-id' })
    writeAt(tx.stageDir, 'new.ini', 'new')
    const mismatched = path.join(getWalDirPath(), 'tx-other-id.json')
    fs.renameSync(getWalFilePath(tx.txId), mismatched)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const summary = await recoverPendingTransactions()
    const quarantinedPath = path.join(getWalDirPath(), 'tx-other-id.json.corrupt')

    expect(summary.corrupt).toEqual(['tx-other-id.json'])
    expect(summary.recovered).toEqual([])
    expect(summary.quarantined).toEqual([
      {
        originalName: 'tx-other-id.json',
        quarantinedName: 'tx-other-id.json.corrupt',
        reason: 'txId 与文件名不一致'
      }
    ])
    expect(fs.existsSync(tx.stageDir)).toBe(true)
    expect(fs.existsSync(mismatched)).toBe(false)
    expect(fs.existsSync(quarantinedPath)).toBe(true)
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

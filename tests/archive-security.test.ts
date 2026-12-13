import { afterEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  ArchiveSecurityError,
  inspectArchiveSecurity,
  redactSecretError
} from '../src/core/archive-security'

const createdDirs: string[] = []
// 测针密码只用于断言脱敏，禁止出现在任何错误/日志输出里
const SECRET = 'S3cretPass'
// 假 7za 依赖 shebang + 可执行位；Windows 上无法这样模拟，跳过（真实 7za.exe 行为留 M5 实机验证）
const describePosix = process.platform === 'win32' ? describe.skip : describe

interface FakeBehavior {
  stdout?: string
  stderr?: string
  exitCode?: number
  readStdin?: boolean
  recordArgvFile?: string
}

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-archive-security-'))
  createdDirs.push(dir)
  return dir
}

/** 临时改写 process.resourcesPath，让 null 第二参形态解析到假可执行文件 */
async function withResourcesPath<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const prev = (process as any).resourcesPath
  ;(process as any).resourcesPath = root
  try {
    return await fn()
  } finally {
    if (prev === undefined) delete (process as any).resourcesPath
    else (process as any).resourcesPath = prev
  }
}

function writeFake7za(dir: string, behavior: FakeBehavior, fileName = 'fake-7za'): string {
  const bin = path.join(dir, fileName)
  const script = `#!/usr/bin/env node
const fs = require('fs')
const behavior = ${JSON.stringify(behavior)}
if (behavior.recordArgvFile) {
  fs.writeFileSync(behavior.recordArgvFile, JSON.stringify(process.argv.slice(2)))
}
if (behavior.readStdin) {
  // stdin 必须是已关闭的空设备才能立即返回；若仍是打开的管道，这里会永久阻塞
  fs.readFileSync(0)
}
if (behavior.stdout) process.stdout.write(behavior.stdout)
if (behavior.stderr) process.stderr.write(behavior.stderr)
process.exit(behavior.exitCode || 0)
`
  fs.writeFileSync(bin, script)
  fs.chmodSync(bin, 0o755)
  return bin
}

interface ListingEntry {
  path: string
  size?: number
  folder?: boolean
  attributes?: string
}

function listing(entries: ListingEntry[]): string {
  const header =
    '7-Zip (a) 24.09 (x64) : Copyright (c) 1999-2024 Igor Pavlov : 2024-11-29\n\n' +
    'Listing archive: archive.7z\n\n' +
    '--\nPath = archive.7z\nType = 7z\n\n' +
    '----------\n'
  const body = entries.map((entry) => {
    const lines = [`Path = ${entry.path}`]
    if (entry.folder) {
      lines.push('Folder = +', 'Size = 0')
    } else {
      lines.push('Folder = -', `Size = ${entry.size ?? 0}`, 'Packed Size = 1', `Attributes = ${entry.attributes ?? 'A'}`)
    }
    return lines.join('\n') + '\n'
  }).join('\n')
  return header + body
}

async function expectArchiveError(
  fn: () => Promise<unknown>,
  code: string,
  subCode?: string
): Promise<ArchiveSecurityError> {
  let caught: any
  try {
    await fn()
  } catch (err) {
    caught = err
  }
  expect(caught).toBeInstanceOf(ArchiveSecurityError)
  expect(caught.code).toBe(code)
  if (subCode !== undefined) expect(caught.subCode).toBe(subCode)
  return caught
}

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describePosix('archive-security 7za 预检', () => {
  it('parses the listing, keeps stdin closed and omits -p without a password', async () => {
    const dir = tempDir()
    const archive = path.join(dir, 'archive.7z')
    fs.writeFileSync(archive, 'not-a-real-archive')
    const argvFile = path.join(dir, 'argv.json')
    const bin = writeFake7za(dir, {
      stdout: listing([
        { path: 'a/b.txt', size: 10 },
        { path: 'c.bin', size: 20 }
      ]),
      readStdin: true,
      recordArgvFile: argvFile
    })

    // 旧的四参位置签名必须继续可用
    const result = await inspectArchiveSecurity(archive, bin, 'zip')

    expect(result.safe).toBe(true)
    expect(result.entriesCount).toBe(2)
    expect(result.entries[0].Path).toBe('a/b.txt')
    expect(result.totalUnpackedBytes).toBe(30)
    expect(result.allocatedBytes).toBe(8192)
    expect(result.maxDepthObserved).toBe(2)

    const argv: string[] = JSON.parse(fs.readFileSync(argvFile, 'utf8'))
    expect(argv).toEqual(['l', '-slt', path.resolve(archive)])
    expect(argv.some((arg) => arg.startsWith('-p'))).toBe(false)
  })

  it('keeps the legacy signature unlimited by default while options form enforces maxEntries', async () => {
    // 旧位置签名的默认上限是 Infinity（与抽离前一致），无需真的造 15001 条；
    // 用同一条目集合对照 options 形态的显式 maxEntries 拒绝即可锁定作用域差异
    const dir = tempDir()
    const archive = path.join(dir, 'archive.zip')
    fs.writeFileSync(archive, '')
    const bin = writeFake7za(dir, {
      stdout: listing([{ path: 'a.ini' }, { path: 'b.ini' }, { path: 'c.ini' }])
    })

    const legacy = await inspectArchiveSecurity(archive, bin, 'zip')
    expect(legacy.entriesCount).toBe(3)

    await expectArchiveError(
      () => inspectArchiveSecurity(archive, { sevenZipPath: bin, maxEntries: 2 }),
      'CLOUD_ARCHIVE_SECURITY_REJECTED',
      'SECURITY_TOO_MANY_ENTRIES'
    )
  })

  it('accepts a null second argument (service wrapper form)', async () => {
    const root = tempDir()
    const binaries = path.join(root, 'resources', 'binaries')
    fs.mkdirSync(binaries, { recursive: true })
    writeFake7za(binaries, { stdout: listing([{ path: 'a.ini', size: 1 }]) }, '7za.exe')
    const archive = path.join(root, 'archive.7z')
    fs.writeFileSync(archive, '')

    const result = await withResourcesPath(root, () => inspectArchiveSecurity(archive, null))

    expect(result.entriesCount).toBe(1)
    expect(result.safe).toBe(true)
  })

  it('rejects malicious entries with SECURITY_* subCodes', async () => {
    const cases: Array<{ entry: ListingEntry; subCode: string }> = [
      { entry: { path: '../x.ini' }, subCode: 'SECURITY_PATH_TRAVERSAL' },
      { entry: { path: 'C:/abs.ini' }, subCode: 'SECURITY_ABSOLUTE_PATH' },
      { entry: { path: 'a.txt:evil' }, subCode: 'SECURITY_ADS_COLON' },
      { entry: { path: 'link.ini', attributes: 'A_L' }, subCode: 'SECURITY_LINK_FORBIDDEN' }
    ]

    for (const item of cases) {
      const dir = tempDir()
      const archive = path.join(dir, 'archive.zip')
      fs.writeFileSync(archive, '')
      const bin = writeFake7za(dir, { stdout: listing([item.entry]) })

      await expectArchiveError(
        () => inspectArchiveSecurity(archive, { sevenZipPath: bin }),
        'CLOUD_ARCHIVE_SECURITY_REJECTED',
        item.subCode
      )
    }
  })

  it('rejects preflight output above the injected cap', async () => {
    const dir = tempDir()
    const archive = path.join(dir, 'archive.zip')
    fs.writeFileSync(archive, '')
    const bin = writeFake7za(dir, {
      stdout: listing([{ path: 'a.ini', size: 1 }])
    })

    await expectArchiveError(
      () => inspectArchiveSecurity(archive, {
        sevenZipPath: bin,
        maxPreflightOutputBytes: 32
      }),
      'CLOUD_ARCHIVE_SECURITY_REJECTED',
      'SECURITY_TOO_MANY_ENTRIES'
    )
  })

  it('rejects when entry count exceeds maxEntries', async () => {
    const dir = tempDir()
    const archive = path.join(dir, 'archive.zip')
    fs.writeFileSync(archive, '')
    const bin = writeFake7za(dir, {
      stdout: listing([
        { path: 'a.ini' },
        { path: 'b.ini' },
        { path: 'c.ini' }
      ])
    })

    await expectArchiveError(
      () => inspectArchiveSecurity(archive, { sevenZipPath: bin, maxEntries: 2 }),
      'CLOUD_ARCHIVE_SECURITY_REJECTED',
      'SECURITY_TOO_MANY_ENTRIES'
    )
  })

  it('rejects when path depth exceeds maxDepth', async () => {
    const dir = tempDir()
    const archive = path.join(dir, 'archive.zip')
    fs.writeFileSync(archive, '')
    const bin = writeFake7za(dir, {
      stdout: listing([{ path: 'a/b/c/file.ini', size: 10 }])
    })

    await expectArchiveError(
      () => inspectArchiveSecurity(archive, { sevenZipPath: bin, maxDepth: 3 }),
      'CLOUD_ARCHIVE_SECURITY_REJECTED',
      'SECURITY_DEPTH_EXCEEDED'
    )
  })

  it('keeps legacy signature unlimited by default while options form enforces maxDepth', async () => {
    const dir = tempDir()
    const archive = path.join(dir, 'archive.7z')
    fs.writeFileSync(archive, '')
    const deepPath = `${Array.from({ length: 13 }, (_, i) => `d${i}`).join('/')}/file.ini`
    const bin = writeFake7za(dir, {
      stdout: listing([{ path: deepPath, size: 1 }])
    })

    const legacy = await inspectArchiveSecurity(archive, bin)
    expect(legacy.maxDepthObserved).toBe(14)

    await expectArchiveError(
      () => inspectArchiveSecurity(archive, { sevenZipPath: bin }),
      'CLOUD_ARCHIVE_SECURITY_REJECTED',
      'SECURITY_DEPTH_EXCEEDED'
    )
  })

  it('estimates cluster-aligned usage and rejects when free disk is insufficient', async () => {
    const dir = tempDir()
    const archive = path.join(dir, 'archive.7z')
    fs.writeFileSync(archive, '')
    const bin = writeFake7za(dir, { stdout: listing([{ path: 'big.bin', size: 5000 }]) })

    // ceil(5000 / 4096) * 4096 = 8192 > 9000 * 0.85 = 7650
    await expectArchiveError(
      () => inspectArchiveSecurity(archive, {
        sevenZipPath: bin,
        clusterSize: 4096,
        freeDiskBytes: 9000
      }),
      'CLOUD_DISK_SPACE_INSUFFICIENT'
    )

    const ok = await inspectArchiveSecurity(archive, {
      sevenZipPath: bin,
      freeDiskBytes: 10000
    })
    expect(ok.allocatedBytes).toBe(8192)
    expect(ok.totalUnpackedBytes).toBe(5000)
  })

  it('passes -p and -sccUTF-8 when password and sccUtf8 are provided', async () => {
    const dir = tempDir()
    const archive = path.join(dir, 'archive.7z')
    fs.writeFileSync(archive, '')
    const argvFile = path.join(dir, 'argv.json')
    const bin = writeFake7za(dir, {
      stdout: listing([{ path: 'a.ini', size: 1 }]),
      recordArgvFile: argvFile
    })

    await inspectArchiveSecurity(archive, {
      sevenZipPath: bin,
      password: SECRET,
      sccUtf8: true
    })

    const argv: string[] = JSON.parse(fs.readFileSync(argvFile, 'utf8'))
    expect(argv).toContain(`-p${SECRET}`)
    expect(argv).toContain('-sccUTF-8')
    expect(argv).toContain('-y')
  })

  it('maps exit code 2 + password stderr to CLOUD_WRONG_PASSWORD with -p*** redaction', async () => {
    const dir = tempDir()
    const archive = path.join(dir, 'archive.7z')
    fs.writeFileSync(archive, '')
    const bin = writeFake7za(dir, {
      exitCode: 2,
      stderr: `ERROR: Wrong password : ${SECRET}\n`
    })

    const err = await expectArchiveError(
      () => inspectArchiveSecurity(archive, { sevenZipPath: bin, password: SECRET }),
      'CLOUD_WRONG_PASSWORD'
    )

    expect(err.message).toContain('-p***')
    expect(err.message).not.toContain(SECRET)
    expect(JSON.stringify(err)).not.toContain(SECRET)
  })

  it('maps other non-zero exit codes to CLOUD_7ZA_FAILED', async () => {
    const dir = tempDir()
    const archive = path.join(dir, 'archive.7z')
    fs.writeFileSync(archive, '')
    const bin = writeFake7za(dir, { exitCode: 1, stderr: 'Warnings: skipped one file\n' })

    await expectArchiveError(
      () => inspectArchiveSecurity(archive, { sevenZipPath: bin }),
      'CLOUD_7ZA_FAILED'
    )
  })

  it('passes -p to UnRAR and maps failures to CLOUD_7ZA_FAILED with redaction', async () => {
    const root = tempDir()
    const binaries = path.join(root, 'resources', 'binaries')
    fs.mkdirSync(binaries, { recursive: true })
    const argvFile = path.join(root, 'argv.json')
    writeFake7za(binaries, {
      exitCode: 2,
      stderr: `ERROR: Wrong password ${SECRET}\n`,
      recordArgvFile: argvFile
    }, 'UnRAR.exe')
    const archive = path.join(root, 'archive.rar')
    fs.writeFileSync(archive, '')

    const err = await withResourcesPath(root, () => expectArchiveError(
      () => inspectArchiveSecurity(archive, { format: 'rar', password: SECRET }),
      'CLOUD_7ZA_FAILED'
    ))

    const argv: string[] = JSON.parse(fs.readFileSync(argvFile, 'utf8'))
    expect(argv).toContain(`-p${SECRET}`)
    expect(err.message).toContain('-p***')
    expect(err.message).not.toContain(SECRET)
  })

  it('rejects an archive with no parsable entries', async () => {
    const dir = tempDir()
    const archive = path.join(dir, 'archive.7z')
    fs.writeFileSync(archive, '')
    const bin = writeFake7za(dir, { stdout: '7-Zip (a) 24.09\n\nListing archive: empty.7z\n' })

    await expectArchiveError(
      () => inspectArchiveSecurity(archive, { sevenZipPath: bin }),
      'CLOUD_ARCHIVE_SECURITY_REJECTED',
      'SECURITY_EMPTY_ARCHIVE'
    )
  })
})

describe('redactSecretError', () => {
  it('replaces both -p<secret> and the bare secret with -p***', () => {
    expect(redactSecretError(`args: -p${SECRET} user ${SECRET}`, [SECRET]))
      .toBe('args: -p*** user -p***')
    expect(redactSecretError('nothing to hide', [undefined, null, ''])).toBe('nothing to hide')
  })
})

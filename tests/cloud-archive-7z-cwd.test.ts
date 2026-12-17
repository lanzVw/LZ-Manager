import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'events'
import { PassThrough } from 'stream'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { ArchiveSecurityError, inspectArchiveSecurity } from '../src/core/archive-security'
import { extractModArchive, packModArchive } from '../src/core/cloud-archive-7z'
import { toWinLongPath } from '../src/core/user-paths'

interface FakeBehavior {
  stdout?: string
  stderr?: string
  code?: number
  hang?: boolean
  delayMs?: number
}

interface SpawnCall {
  bin: string
  args: string[]
  options: any
  cwdExisted: boolean | null
  cwdEntries: string[] | null
}

const spawnState = vi.hoisted(() => {
  const calls: any[] = []
  let handler: any = null
  return {
    calls,
    setHandler(fn: any) {
      handler = fn
    },
    getHandler() {
      return handler
    },
    reset() {
      calls.length = 0
      handler = null
    }
  }
})

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return {
    ...actual,
    spawn: vi.fn((bin: string, args: string[], options: any = {}) => {
      const call: SpawnCall = {
        bin,
        args: [...args],
        options: { ...options },
        cwdExisted: null,
        cwdEntries: null
      }
      if (options.cwd) {
        try {
          call.cwdExisted = fs.existsSync(options.cwd)
          call.cwdEntries = fs.readdirSync(options.cwd)
        } catch (_) {
          call.cwdExisted = false
        }
      }
      spawnState.calls.push(call)
      const behavior: FakeBehavior = spawnState.getHandler()?.(bin, args, options) ?? { code: 1 }
      const child: any = new EventEmitter()
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.kill = vi.fn(() => {
        setImmediate(() => child.emit('close', null))
        return true
      })
      const finish = () => {
        if (behavior.stdout) child.stdout.write(behavior.stdout)
        if (behavior.stderr) child.stderr.write(behavior.stderr)
        child.stdout.end()
        child.stderr.end()
        setImmediate(() => child.emit('close', behavior.code ?? 0))
      }
      if (!behavior.hang) {
        if (behavior.delayMs && behavior.delayMs > 0) setTimeout(finish, behavior.delayMs)
        else setImmediate(finish)
      }
      return child
    })
  }
})

const createdDirs: string[] = []
let workRoot = ''
let fakeBin = ''
const RELATIVE_7ZA = path.join('resources', 'binaries', '7za.exe')

function tempDir(prefix = 'lz-cloud-archive-7z-cwd-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  createdDirs.push(dir)
  return dir
}

function makeListing(entries: Array<{ path: string; size?: number; attributes?: string }>): string {
  const lines = [
    '7-Zip (a) 26.06 : Copyright (c) 1999-2026 Igor Pavlov',
    '',
    'Listing archive: dummy.7z',
    '',
    '--',
    'Path = dummy.7z',
    'Type = 7z',
    '',
    '-'.repeat(10)
  ]
  for (const entry of entries) {
    lines.push(`Path = ${entry.path}`)
    lines.push('Folder = -')
    lines.push(`Size = ${entry.size ?? 1}`)
    lines.push(`Attributes = ${entry.attributes ?? 'A'}`)
    lines.push('')
  }
  return lines.join('\n')
}

const DEFAULT_LISTING = makeListing([
  { path: 'mod.json', size: 2 },
  { path: 'main.ini', size: 5 }
])

function installDefaultHandler(
  overrides?: Record<string, (args: string[]) => FakeBehavior>
): void {
  spawnState.setHandler((_bin: string, args: string[]) => {
    const mode = args[0]
    const override = overrides?.[mode]
    if (override) return override(args)
    if (mode === 'a') {
      const archivePath = args[args.length - 2]
      const listArg = args[args.length - 1]
      const listPath = listArg.startsWith('@') ? listArg.slice(1) : listArg
      fs.readFileSync(listPath, 'utf8')
      fs.writeFileSync(archivePath, 'fake-archive-body')
      return { code: 0 }
    }
    if (mode === 'l') {
      return { code: 0, stdout: DEFAULT_LISTING }
    }
    if (mode === 'x') {
      const outArg = args.find((arg) => arg.startsWith('-o'))
      if (outArg) {
        const outDir = outArg.slice(2)
        fs.mkdirSync(outDir, { recursive: true })
        fs.writeFileSync(path.join(outDir, 'main.ini'), 'hello')
      }
      return { code: 0 }
    }
    return { code: 1, stderr: `unsupported mode: ${mode}` }
  })
}

function isInsideOrEqual(target: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(target))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

async function expectCloudError(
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

beforeAll(() => {
  workRoot = tempDir('lz-cloud-archive-7z-cwd-root-')
  fakeBin = path.join(workRoot, '7za.exe')
  fs.writeFileSync(fakeBin, 'dummy-binary')
})

afterAll(() => {
  for (const dir of createdDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch (_) {
      /* ignore */
    }
  }
})

beforeEach(() => {
  spawnState.reset()
  installDefaultHandler()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('cloud-archive-7z 解压专用工作目录', () => {
  it('预检 l 与解压 x 共用显式短空工作目录，不继承主进程 cwd 也不落在业务目录', async () => {
    const root = tempDir()
    const archivePath = path.join(root, 'archive.7z')
    fs.writeFileSync(archivePath, 'dummy')
    const tempRoot = path.join(root, 'cloud-tmp')
    fs.mkdirSync(tempRoot, { recursive: true })
    const stageDir = path.join(root, 'stage')

    const result = await extractModArchive({
      archivePath,
      stageDir,
      password: 'pass-r10',
      sevenZipPath: fakeBin
    })

    expect(result.entriesCount).toBe(2)
    expect(fs.readFileSync(path.join(stageDir, 'main.ini'), 'utf8')).toBe('hello')

    const calls = spawnState.calls as SpawnCall[]
    expect(calls.map((call) => call.args[0])).toEqual(['l', 'x'])
    const cwds = calls.map((call) => call.options.cwd)
    expect(typeof cwds[0]).toBe('string')
    expect(cwds[1]).toBe(cwds[0])
    const workDir = cwds[0] as string
    const resolvedWorkDir = path.resolve(workDir)
    const resolvedTmp = path.resolve(os.tmpdir())

    expect(path.basename(resolvedWorkDir)).toMatch(/^lz7z-[A-Za-z0-9]{6}$/)
    expect(path.dirname(resolvedWorkDir)).toBe(resolvedTmp)
    expect(resolvedWorkDir).not.toBe(path.resolve(process.cwd()))
    expect(isInsideOrEqual(resolvedWorkDir, root)).toBe(false)
    expect(isInsideOrEqual(resolvedWorkDir, tempRoot)).toBe(false)
    expect(isInsideOrEqual(resolvedWorkDir, stageDir)).toBe(false)
    expect(fs.existsSync(resolvedWorkDir)).toBe(true)
    expect(fs.readdirSync(resolvedWorkDir)).toEqual([])
    for (const call of calls) {
      expect(call.cwdExisted).toBe(true)
      expect(call.cwdEntries).toEqual([])
    }
  })

  it('extractModArchive 接受相对 sevenZipPath，两个 7za 调用均按绝对路径启动', async () => {
    const root = tempDir()
    const archivePath = path.join(root, 'relative-bin.7z')
    fs.writeFileSync(archivePath, 'dummy')
    const stageDir = path.join(root, 'stage-relative-bin')

    await extractModArchive({
      archivePath,
      stageDir,
      password: 'pass-r10',
      sevenZipPath: RELATIVE_7ZA
    })

    const calls = spawnState.calls as SpawnCall[]
    expect(calls.map((call) => call.args[0])).toEqual(['l', 'x'])
    for (const call of calls) {
      expect(path.isAbsolute(call.bin)).toBe(true)
      expect(call.bin).toBe(path.resolve(RELATIVE_7ZA))
      expect(typeof call.options.cwd).toBe('string')
    }
  })

  it('并发解压共享同一专用工作目录且均成功', async () => {
    const root = tempDir()
    const archiveA = path.join(root, 'a.7z')
    const archiveB = path.join(root, 'b.7z')
    fs.writeFileSync(archiveA, 'a')
    fs.writeFileSync(archiveB, 'b')
    const stageA = path.join(root, 'stage-a')
    const stageB = path.join(root, 'stage-b')
    const baseHandler = spawnState.getHandler()
    spawnState.setHandler((bin: string, args: string[], options: any) => ({
      ...baseHandler(bin, args, options),
      delayMs: 20
    }))

    const [resultA, resultB] = await Promise.all([
      extractModArchive({
        archivePath: archiveA,
        stageDir: stageA,
        password: 'pass-r10',
        sevenZipPath: fakeBin
      }),
      extractModArchive({
        archivePath: archiveB,
        stageDir: stageB,
        password: 'pass-r10',
        sevenZipPath: fakeBin
      })
    ])

    expect(resultA.entriesCount).toBe(2)
    expect(resultB.entriesCount).toBe(2)
    const calls = spawnState.calls as SpawnCall[]
    expect(calls.map((call) => call.args[0]).sort()).toEqual(['l', 'l', 'x', 'x'])
    const cwds = new Set(calls.map((call) => call.options.cwd))
    expect(cwds.size).toBe(1)
    const workDir = [...cwds][0] as string
    expect(fs.existsSync(workDir)).toBe(true)
    expect(fs.readdirSync(workDir)).toEqual([])
    expect(fs.readFileSync(path.join(stageA, 'main.ini'), 'utf8')).toBe('hello')
    expect(fs.readFileSync(path.join(stageB, 'main.ini'), 'utf8')).toBe('hello')
  })

  it('packModArchive 仍固定 cwd=modDir，不复用解压专用目录', async () => {
    const root = tempDir()
    const modDir = path.join(root, 'mod')
    fs.mkdirSync(modDir, { recursive: true })
    fs.writeFileSync(path.join(modDir, 'main.ini'), 'payload')
    const archivePath = path.join(root, 'pack.7z')

    const result = await packModArchive({
      modDir,
      archivePath,
      password: 'pass-r10',
      sevenZipPath: fakeBin,
      compressionLevel: 1
    })

    expect(result.archiveSize).toBeGreaterThan(0)
    const calls = spawnState.calls as SpawnCall[]
    expect(calls).toHaveLength(1)
    expect(calls[0].args[0]).toBe('a')
    expect(calls[0].options.cwd).toBe(toWinLongPath(modDir))
    expect(path.basename(path.resolve(calls[0].options.cwd))).not.toMatch(/^lz7z-/)
  })

  it('预检拒绝仍通过专用 cwd 执行且不启动 x，随后可正常解压', async () => {
    const root = tempDir()
    const archivePath = path.join(root, 'evil.7z')
    fs.writeFileSync(archivePath, 'dummy')
    const stageDir = path.join(root, 'stage-evil')
    installDefaultHandler({
      l: () => ({
        code: 0,
        stdout: makeListing([{ path: '../evil.ini', size: 1 }])
      })
    })

    await expectCloudError(
      () =>
        extractModArchive({
          archivePath,
          stageDir,
          password: 'pass-r10',
          sevenZipPath: fakeBin
        }),
      'CLOUD_ARCHIVE_SECURITY_REJECTED',
      'SECURITY_PATH_TRAVERSAL'
    )

    const calls = spawnState.calls as SpawnCall[]
    expect(calls.map((call) => call.args[0])).toEqual(['l'])
    const workDir = calls[0].options.cwd
    expect(typeof workDir).toBe('string')
    expect(fs.readdirSync(workDir)).toEqual([])
    expect(fs.readdirSync(stageDir)).toEqual([])

    spawnState.calls.length = 0
    installDefaultHandler()
    const goodArchive = path.join(root, 'good.7z')
    fs.writeFileSync(goodArchive, 'good')
    const goodStage = path.join(root, 'stage-good')
    await extractModArchive({
      archivePath: goodArchive,
      stageDir: goodStage,
      password: 'pass-r10',
      sevenZipPath: fakeBin
    })
    const nextCalls = spawnState.calls as SpawnCall[]
    expect(nextCalls.map((call) => call.options.cwd)).toEqual([workDir, workDir])
    expect(fs.readFileSync(path.join(goodStage, 'main.ini'), 'utf8')).toBe('hello')
  })

  it('密码错误映射 CLOUD_WRONG_PASSWORD 且保留专用 cwd 供后续解压', async () => {
    const root = tempDir()
    const archivePath = path.join(root, 'wrong-password.7z')
    fs.writeFileSync(archivePath, 'dummy')
    const stageDir = path.join(root, 'stage-wrong-password')
    const wrongPassword = 'wrong-pass-r10'
    installDefaultHandler({
      l: () => ({
        code: 2,
        stderr: `ERROR: Wrong password -p${wrongPassword} ${wrongPassword}\n`
      })
    })

    const err = await expectCloudError(
      () =>
        extractModArchive({
          archivePath,
          stageDir,
          password: wrongPassword,
          sevenZipPath: fakeBin
        }),
      'CLOUD_WRONG_PASSWORD'
    )
    expect(err.message).toContain('-p***')
    expect(err.message).not.toContain(wrongPassword)

    const calls = spawnState.calls as SpawnCall[]
    expect(calls.map((call) => call.args[0])).toEqual(['l'])
    const workDir = calls[0].options.cwd
    expect(typeof workDir).toBe('string')
    expect(fs.readdirSync(workDir)).toEqual([])

    spawnState.calls.length = 0
    installDefaultHandler()
    await extractModArchive({
      archivePath,
      stageDir,
      password: 'pass-r10',
      sevenZipPath: fakeBin
    })
    const nextCalls = spawnState.calls as SpawnCall[]
    expect(nextCalls.map((call) => call.options.cwd)).toEqual([workDir, workDir])
    expect(fs.readFileSync(path.join(stageDir, 'main.ini'), 'utf8')).toBe('hello')
  })

  it('x 解压失败映射 CLOUD_7ZA_FAILED，l/x 共用专用 cwd，随后可再解压', async () => {
    const root = tempDir()
    const archivePath = path.join(root, 'extract-fail.7z')
    fs.writeFileSync(archivePath, 'dummy')
    const stageDir = path.join(root, 'stage-extract-fail')
    installDefaultHandler({
      x: () => ({ code: 1, stderr: 'ERROR: simulated extract failure\n' })
    })

    await expectCloudError(
      () =>
        extractModArchive({
          archivePath,
          stageDir,
          password: 'pass-r10',
          sevenZipPath: fakeBin
        }),
      'CLOUD_7ZA_FAILED'
    )

    const calls = spawnState.calls as SpawnCall[]
    expect(calls.map((call) => call.args[0])).toEqual(['l', 'x'])
    expect(typeof calls[0].options.cwd).toBe('string')
    expect(calls[1].options.cwd).toBe(calls[0].options.cwd)
    const workDir = calls[0].options.cwd
    expect(fs.readdirSync(workDir)).toEqual([])

    spawnState.calls.length = 0
    installDefaultHandler()
    const goodStage = path.join(root, 'stage-after-fail')
    await extractModArchive({
      archivePath,
      stageDir: goodStage,
      password: 'pass-r10',
      sevenZipPath: fakeBin
    })
    const nextCalls = spawnState.calls as SpawnCall[]
    expect(nextCalls.map((call) => call.options.cwd)).toEqual([workDir, workDir])
    expect(fs.readFileSync(path.join(goodStage, 'main.ini'), 'utf8')).toBe('hello')
  })

  it('取消后立即拒绝且不删除专用 cwd，随后仍可成功解压', async () => {
    const root = tempDir()
    const archivePath = path.join(root, 'cancel.7z')
    fs.writeFileSync(archivePath, 'dummy')
    const stageDir = path.join(root, 'stage-cancel')
    let notifyStarted: (() => void) | null = null
    const spawnStarted = new Promise<void>((resolve) => {
      notifyStarted = resolve
    })
    installDefaultHandler({
      x: () => {
        notifyStarted?.()
        return { hang: true }
      }
    })

    const controller = new AbortController()
    const pending = extractModArchive({
      archivePath,
      stageDir,
      password: 'pass-r10',
      sevenZipPath: fakeBin,
      signal: controller.signal
    })
    await spawnStarted
    const calls = spawnState.calls as SpawnCall[]
    const workDir = calls.find((call) => call.args[0] === 'x')?.options.cwd
    expect(typeof workDir).toBe('string')

    controller.abort()
    let caught: any
    try {
      await pending
    } catch (err) {
      caught = err
    }
    expect(caught?.name).toBe('AbortError')
    expect(fs.existsSync(workDir)).toBe(true)
    expect(fs.readdirSync(workDir)).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fs.existsSync(workDir)).toBe(true)

    spawnState.calls.length = 0
    installDefaultHandler()
    const result = await extractModArchive({
      archivePath,
      stageDir,
      password: 'pass-r10',
      sevenZipPath: fakeBin
    })
    expect(result.entriesCount).toBe(2)
    const nextCalls = spawnState.calls as SpawnCall[]
    expect(nextCalls.every((call) => call.options.cwd === workDir)).toBe(true)
    expect(fs.readFileSync(path.join(stageDir, 'main.ini'), 'utf8')).toBe('hello')
  })
})

describe('archive-security cwd 透传', () => {
  it('7za 分支按显式 cwd 启动子进程，并把相对 sevenZipPath 规范为绝对路径', async () => {
    const root = tempDir()
    const archivePath = path.join(root, 'archive.7z')
    fs.writeFileSync(archivePath, 'dummy')
    const workDir = tempDir('lz-r10-inspect-cwd-')
    expect(fs.existsSync(RELATIVE_7ZA)).toBe(true)
    spawnState.setHandler((_bin: string, args: string[]) => {
      if (args[0] === 'l') return { code: 0, stdout: makeListing([{ path: 'a.ini', size: 1 }]) }
      return { code: 1 }
    })

    const result = await inspectArchiveSecurity(archivePath, {
      sevenZipPath: RELATIVE_7ZA,
      format: '7z',
      cwd: workDir,
      password: 'pass-r10',
      sccUtf8: true
    })

    expect(result.entriesCount).toBe(1)
    const calls = spawnState.calls as SpawnCall[]
    expect(calls).toHaveLength(1)
    expect(calls[0].args[0]).toBe('l')
    expect(path.isAbsolute(calls[0].bin)).toBe(true)
    expect(calls[0].bin).toBe(path.resolve(RELATIVE_7ZA))
    expect(calls[0].options.cwd).toBe(toWinLongPath(workDir))
    expect(calls[0].options.shell).toBe(false)
    expect(calls[0].options.windowsHide).toBe(true)
  })

  it('旧位置签名与 RAR 分支保持不传 cwd 的旧行为', async () => {
    const root = tempDir()
    const archiveZip = path.join(root, 'archive.zip')
    fs.writeFileSync(archiveZip, 'dummy')
    spawnState.setHandler((_bin: string, args: string[]) => {
      if (args[0] === 'l') return { code: 0, stdout: makeListing([{ path: 'a.ini', size: 1 }]) }
      if (args[0] === 'vb') return { code: 0, stdout: 'a.ini\n' }
      return { code: 1 }
    })

    await inspectArchiveSecurity(archiveZip, RELATIVE_7ZA, 'zip')
    let calls = spawnState.calls as SpawnCall[]
    expect(calls).toHaveLength(1)
    expect(calls[0].bin).toBe(RELATIVE_7ZA)
    expect(calls[0].options.cwd).toBeUndefined()

    const rarRoot = tempDir('lz-r10-rar-')
    const binaries = path.join(rarRoot, 'resources', 'binaries')
    fs.mkdirSync(binaries, { recursive: true })
    fs.writeFileSync(path.join(binaries, 'UnRAR.exe'), 'dummy')
    const rarArchive = path.join(rarRoot, 'archive.rar')
    fs.writeFileSync(rarArchive, 'dummy')

    spawnState.calls.length = 0
    const prevResourcesPath = (process as any).resourcesPath
    ;(process as any).resourcesPath = rarRoot
    try {
      await inspectArchiveSecurity(rarArchive, {
        format: 'rar',
        cwd: path.join(rarRoot, 'ignored-cwd')
      })
    } finally {
      if (prevResourcesPath === undefined) delete (process as any).resourcesPath
      else (process as any).resourcesPath = prevResourcesPath
    }
    calls = spawnState.calls as SpawnCall[]
    expect(calls).toHaveLength(1)
    expect(calls[0].args[0]).toBe('vb')
    expect(calls[0].options.cwd).toBeUndefined()
  })
})

describe('cloud-archive-7z 专用工作目录创建失败', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.resetModules()
  })

  it('mkdtempSync 失败时明确抛错且不回退继承主进程 cwd', async () => {
    vi.resetModules()
    const root = tempDir()
    const archivePath = path.join(root, 'mkdir-fail.7z')
    fs.writeFileSync(archivePath, 'dummy')
    const stageDir = path.join(root, 'stage-mkdir-fail')
    const spy = vi.spyOn(fs, 'mkdtempSync').mockImplementation(() => {
      throw new Error('EACCES simulated mkdtemp failure')
    })
    spawnState.reset()
    installDefaultHandler()

    const fresh = await import('../src/core/cloud-archive-7z')
    let caught: any
    try {
      await fresh.extractModArchive({
        archivePath,
        stageDir,
        password: 'pass-r10',
        sevenZipPath: fakeBin
      })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(Error)
    expect(String(caught?.message)).toContain('专用')
    expect(String(caught?.message)).toContain('EACCES simulated mkdtemp failure')
    expect(spawnState.calls).toHaveLength(0)
    spy.mockRestore()
  })
})

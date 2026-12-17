import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  ArchiveSecurityError
} from '../src/core/archive-security'
import {
  assertArchivePassword,
  computeContentFingerprint,
  extractModArchive,
  packModArchive,
  sanitize7zArgs,
  scanModAssets,
  verifyArchiveSha256
} from '../src/core/cloud-archive-7z'

const SECRET = '{{SECRET_7zq2m8vk}}'
const WRONG_SECRET = '{{SECRET_k9v3x2tp}}'
// 假 7za 依赖 shebang + 可执行位，Windows 上无法这样模拟；真实随包 7za.exe 的用例在文件末尾单独用 describeWin32
const describePosix = process.platform === 'win32' ? describe.skip : describe
const describeWin32 = process.platform === 'win32' ? describe : describe.skip

const createdDirs: string[] = []
let workRoot = ''
let fake7za = ''
let callLogPath = ''

const FAKE_7ZA_SOURCE = `#!/usr/bin/env node
const fs = require('fs')
const path = require('path')

const args = process.argv.slice(2)
const mode = args[0] || ''
const logFile = process.env.LZ_FAKE7Z_LOG
if (logFile) {
  fs.appendFileSync(logFile, mode + '\\n')
  fs.writeFileSync(logFile + '.argv', JSON.stringify(args))
}

// stdin 必须是已关闭的空设备才能立即返回；若仍是打开的管道，这里会永久阻塞
try { fs.readFileSync(0) } catch (_) {}

const passwordArg = args.find((a) => a.startsWith('-p') && a !== '-p')
const password = passwordArg ? passwordArg.slice(2) : ''

function failPassword() {
  process.stderr.write('ERROR: Wrong password -p' + password + ' ' + password + '\\n')
  process.exit(2)
}

function readArchive(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

if (mode === 'a') {
  const listArg = args[args.length - 1]
  const archivePath = args[args.length - 2]
  const listPath = listArg.startsWith('@') ? listArg.slice(1) : listArg
  const relPaths = fs.readFileSync(listPath, 'utf8').split(/\\r?\\n/).filter(Boolean)
  const files = relPaths.map((rel) => ({
    path: rel.split('\\\\').join('/'),
    data: fs.readFileSync(path.resolve(rel)).toString('base64')
  }))
  const mutateTarget = process.env.LZ_FAKE7Z_MUTATE_TARGET
  if (mutateTarget) fs.appendFileSync(mutateTarget, 'x')
  fs.writeFileSync(archivePath, JSON.stringify({ password, files }))
  const exitCode = Number(process.env.LZ_FAKE7Z_PACK_EXIT || '0')
  if (exitCode !== 0) {
    process.stderr.write('ERROR: simulated pack failure -p' + password + '\\n')
    process.exit(exitCode)
  }
  process.exit(0)
}

if (mode === 'l') {
  const archive = readArchive(args[args.length - 1])
  if (archive.password !== password) failPassword()
  const lines = []
  for (const file of archive.files) {
    lines.push('Path = ' + file.path)
    lines.push('Size = ' + Buffer.from(file.data, 'base64').length)
    lines.push('Attributes = A')
    lines.push('')
  }
  process.stdout.write('7-Zip 23.01\\n----------\\n' + lines.join('\\n'))
  process.exit(0)
}

if (mode === 'x') {
  const archive = readArchive(args[args.length - 1])
  if (archive.password !== password) failPassword()
  const outArg = args.find((a) => a.startsWith('-o'))
  const outDir = outArg ? outArg.slice(2) : '.'
  for (const file of archive.files) {
    const target = path.join(outDir, file.path)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, Buffer.from(file.data, 'base64'))
  }
  if (process.env.LZ_FAKE7Z_X_LINK) {
    fs.symlinkSync('/etc/hosts', path.join(outDir, 'evil-link'))
  }
  process.exit(0)
}

process.stderr.write('unsupported mode: ' + mode + '\\n')
process.exit(1)
`

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-cloud-archive-7z-'))
  createdDirs.push(dir)
  return dir
}

function writeFileAt(root: string, relPath: string, content: string | Buffer): void {
  const abs = path.join(root, relPath)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content)
}

function makeMod(name = 'mod'): string {
  const dir = path.join(workRoot, name)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function archivePathFor(name: string): string {
  const dir = path.join(workRoot, 'tmp-out')
  fs.mkdirSync(dir, { recursive: true })
  return path.join(dir, name)
}

function readCallLog(): string {
  return fs.existsSync(callLogPath) ? fs.readFileSync(callLogPath, 'utf8') : ''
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
  workRoot = tempDir()
  fake7za = path.join(workRoot, 'fake-7za')
  fs.writeFileSync(fake7za, FAKE_7ZA_SOURCE)
  fs.chmodSync(fake7za, 0o755)
  callLogPath = path.join(workRoot, 'calls.log')
})

afterAll(() => {
  for (const dir of createdDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

beforeEach(() => {
  fs.rmSync(callLogPath, { force: true })
  vi.stubEnv('LZ_FAKE7Z_LOG', callLogPath)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('extractModArchive 磁盘空间探测失败关闭', () => {
  function makeProbeCase() {
    const root = tempDir()
    const archivePath = path.join(root, 'dummy.7z')
    fs.writeFileSync(archivePath, 'not-reached-by-7za')
    const stageDir = path.join(root, 'stage')
    return { archivePath, stageDir }
  }

  it('异步与同步探测均不可用时明确拒绝，不启动解压也不写入归档内容', async () => {
    const { archivePath, stageDir } = makeProbeCase()
    vi.spyOn(fs.promises as any, 'statfs').mockRejectedValue(new Error('ENOSYS'))
    const syncSpy = vi.spyOn(fs as any, 'statfsSync').mockImplementation(() => { throw new Error('ENOSYS') })
    await expect(extractModArchive({
      archivePath,
      stageDir,
      password: 'probe-archive-pass',
      sevenZipPath: process.execPath
    })).rejects.toMatchObject({
      name: 'ArchiveSecurityError',
      code: 'CLOUD_DISK_SPACE_CHECK_UNAVAILABLE',
      message: expect.stringContaining('无法确认')
    })
    expect(syncSpy).toHaveBeenCalledTimes(1)
    expect(fs.readdirSync(stageDir)).toEqual([])
  })

  it('调用方注入非有限可用空间时同样拒绝，不能绕过占盘预检', async () => {
    for (const invalid of [NaN, Infinity, -1]) {
      const { archivePath, stageDir } = makeProbeCase()
      await expect(extractModArchive({
        archivePath,
        stageDir,
        password: 'probe-archive-pass',
        sevenZipPath: process.execPath,
        freeDiskBytes: invalid
      })).rejects.toMatchObject({ code: 'CLOUD_DISK_SPACE_CHECK_UNAVAILABLE' })
      expect(fs.readdirSync(stageDir)).toEqual([])
    }
  })
})

describePosix('cloud-archive-7z 资产分类与指纹', () => {
  it('把轻资产列入保留白名单，业务文件才是业务重资产', async () => {
    const modDir = makeMod('classify')
    writeFileAt(modDir, 'mod.json', JSON.stringify({ coverImage: '我的封面.png' }))
    writeFileAt(modDir, 'tags.json', '{"qaqm":[]}')
    writeFileAt(modDir, '我的封面.png', 'cover')
    writeFileAt(modDir, 'preview.png', 'legacy-cover')
    writeFileAt(modDir, 'preview.png.lz_bak', 'backup')
    writeFileAt(modDir, '.lz_images/market_01.png', 'market')
    writeFileAt(modDir, 'main.ini', 'ini')
    writeFileAt(modDir, 'texture.dds', Buffer.from([1, 2, 3]))
    writeFileAt(modDir, 'textures/skin.png', 'deep')
    // 名字同时命中 cover 与 normalmap：按纹理过滤应排除，不能当老封面保留
    writeFileAt(modDir, 'normalmap_cover.png', 'texture')
    writeFileAt(modDir, '.__lzt_tmp/junk.ini', 'junk')
    writeFileAt(modDir, '.DS_Store', 'junk')
    writeFileAt(modDir, 'Thumbs.db', 'junk')

    const scan = await scanModAssets(modDir)

    expect(scan.payloadRelPaths).toEqual([
      'main.ini',
      'normalmap_cover.png',
      'texture.dds',
      'textures/skin.png'
    ])
    expect(scan.preserveRelPaths).toEqual([
      '.lz_images',
      '.lz_images/market_01.png',
      'mod.json',
      'preview.png',
      'preview.png.lz_bak',
      'tags.json',
      '我的封面.png'
    ])
    expect(scan.packRelPaths).toEqual([
      '.lz_images/market_01.png',
      'main.ini',
      'mod.json',
      'normalmap_cover.png',
      'preview.png',
      'preview.png.lz_bak',
      'tags.json',
      'texture.dds',
      'textures/skin.png',
      '我的封面.png'
    ])
    expect(scan.payloadFileCount).toBe(4)
    expect(scan.unpackedSize).toBe(17)
    expect(scan.contentFingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(scan.skippedLinkCount).toBe(0)
  })

  it('只跳过 .__lzt_ 交换目录与两个系统文件，普通点目录仍进 payload', async () => {
    const modDir = makeMod('dot-dirs')
    writeFileAt(modDir, 'a.ini', 'a')
    writeFileAt(modDir, '.hidden/inner.ini', 'hidden')
    writeFileAt(modDir, '.__lzt_stage_abc/junk.ini', 'junk')
    writeFileAt(modDir, '.DS_Store', 'junk')
    writeFileAt(modDir, 'Thumbs.db', 'junk')

    const scan = await scanModAssets(modDir)

    expect(scan.payloadRelPaths).toEqual(['.hidden/inner.ini', 'a.ini'])
    expect(scan.packRelPaths).toEqual(['.hidden/inner.ini', 'a.ini'])
    expect(scan.contentFingerprint).toMatch(/^[a-f0-9]{64}$/)
  })

  it('统计并告警被跳过的符号链接，链接不计入 payload', async () => {
    const modDir = makeMod('links')
    writeFileAt(modDir, 'a.ini', 'x')
    fs.symlinkSync(path.join(modDir, 'a.ini'), path.join(modDir, 'link.ini'))
    fs.symlinkSync(modDir, path.join(modDir, 'loop-dir'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const scan = await scanModAssets(modDir)

    expect(scan.payloadRelPaths).toEqual(['a.ini'])
    expect(scan.skippedLinkCount).toBe(2)
    expect(warn.mock.calls.some((args) => String(args[0]).startsWith('[cloud-archive-7z]'))).toBe(true)
  })

  it('文件名含换行时拒绝扫描并返回 CLOUD_INVALID_PATH', async () => {
    const modDir = makeMod('newline-name')
    writeFileAt(modDir, 'bad\nname.ini', 'x')

    await expectCloudError(() => scanModAssets(modDir), 'CLOUD_INVALID_PATH')
  })

  it('只改保留白名单文件不会改变指纹，改业务文件才会', async () => {
    const modDir = makeMod('fingerprint')
    writeFileAt(modDir, 'mod.json', '{"name":"a"}')
    writeFileAt(modDir, 'tags.json', '[]')
    writeFileAt(modDir, 'main.ini', 'v1')

    const first = await scanModAssets(modDir)
    writeFileAt(modDir, 'tags.json', '[{"tag":"b"}]')
    writeFileAt(modDir, 'mod.json', '{"name":"b"}')
    const afterMetaEdit = await scanModAssets(modDir)
    expect(afterMetaEdit.contentFingerprint).toBe(first.contentFingerprint)

    // 同尺寸 + 同毫秒的写入在指纹口径下看起来没变，这里用不同字节数确保业务资产确实变化
    writeFileAt(modDir, 'main.ini', 'v2-changed')
    const afterPayloadEdit = await scanModAssets(modDir)
    expect(afterPayloadEdit.contentFingerprint).not.toBe(first.contentFingerprint)

    const recomputed = await computeContentFingerprint(modDir, first.payloadRelPaths)
    expect(recomputed).toBe(afterPayloadEdit.contentFingerprint)
  })
})

describePosix('cloud-archive-7z 打包', () => {
  it('按模板参数打包，返回包体 SHA-256 与业务资产统计，并清理清单文件', async () => {
    const modDir = makeMod('pack-ok')
    writeFileAt(modDir, 'mod.json', '{"name":"pack"}')
    writeFileAt(modDir, 'tags.json', '[]')
    writeFileAt(modDir, 'main.ini', 'payload')
    writeFileAt(modDir, '贴图/纹理.dds', Buffer.from([9, 8, 7]))

    const archivePath = archivePathFor('pack-ok.7z')
    const result = await packModArchive({
      modDir,
      archivePath,
      password: SECRET,
      sevenZipPath: fake7za,
      compressionLevel: 0
    })

    expect(result.archivePath).toBe(archivePath)
    expect(result.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(result.archiveSize).toBe(fs.statSync(archivePath).size)
    expect(result.unpackedFileCount).toBe(2)
    expect(result.unpackedSize).toBe(Buffer.byteLength('payload') + 3)
    expect(result.contentFingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(fs.existsSync(`${archivePath}.listfile.txt`)).toBe(false)

    const archiveJson = JSON.parse(fs.readFileSync(archivePath, 'utf8'))
    expect(archiveJson.password).toBe(SECRET)
    expect(archiveJson.files.map((f: any) => f.path).sort()).toEqual([
      'main.ini',
      'mod.json',
      'tags.json',
      '贴图/纹理.dds'
    ])

    // 打包参数必须与 §4.2.3 模板一致
    expect(readCallLog()).toBe('a\n')
    const recorded: string[] = JSON.parse(
      fs.readFileSync(`${callLogPath}.argv`, 'utf8')
    )
    expect(recorded).toContain('-t7z')
    expect(recorded).toContain('-mx=0')
    expect(recorded).toContain('-mhe=on')
    expect(recorded).toContain('-sccUTF-8')
    expect(recorded).toContain('-scsUTF-8')
    expect(recorded).toContain('-y')

    // 压缩等级由调用方注入，另一档同样要如实落到 argv
    const archivePathMx3 = archivePathFor('pack-ok-mx3.7z')
    await packModArchive({
      modDir,
      archivePath: archivePathMx3,
      password: SECRET,
      sevenZipPath: fake7za,
      compressionLevel: 3
    })
    const recordedMx3: string[] = JSON.parse(
      fs.readFileSync(`${callLogPath}.argv`, 'utf8')
    )
    expect(recordedMx3).toContain('-mx=3')
  })

  it('门禁：只有 mod.json 时前置返回 CLOUD_NOTHING_TO_ARCHIVE，不调用 7za', async () => {
    const modDir = makeMod('nothing')
    writeFileAt(modDir, 'mod.json', '{}')
    writeFileAt(modDir, '.lz_images/a.png', 'img')

    const archivePath = archivePathFor('nothing.7z')
    await expectCloudError(
      () => packModArchive({ modDir, archivePath, password: SECRET, sevenZipPath: fake7za, compressionLevel: 1 }),
      'CLOUD_NOTHING_TO_ARCHIVE'
    )
    expect(fs.existsSync(archivePath)).toBe(false)
    expect(readCallLog()).toBe('')
  })

  it('退出码非 0 判 CLOUD_7ZA_FAILED、删除临时包并脱敏密码', async () => {
    const modDir = makeMod('pack-fail')
    writeFileAt(modDir, 'a.ini', 'x')
    vi.stubEnv('LZ_FAKE7Z_PACK_EXIT', '1')

    const archivePath = archivePathFor('pack-fail.7z')
    const err = await expectCloudError(
      () => packModArchive({ modDir, archivePath, password: SECRET, sevenZipPath: fake7za, compressionLevel: 1 }),
      'CLOUD_7ZA_FAILED'
    )
    expect(fs.existsSync(archivePath)).toBe(false)
    expect(err.message).toContain('-p***')
    expect(err.message).not.toContain(SECRET)
  })

  it('打包期间业务文件被修改时删除临时包并返回 CLOUD_TOCTOU_MODIFIED', async () => {
    const modDir = makeMod('toctou')
    const target = path.join(modDir, 'a.ini')
    writeFileAt(modDir, 'a.ini', 'before')
    vi.stubEnv('LZ_FAKE7Z_MUTATE_TARGET', target)

    const archivePath = archivePathFor('toctou.7z')
    await expectCloudError(
      () => packModArchive({ modDir, archivePath, password: SECRET, sevenZipPath: fake7za, compressionLevel: 1 }),
      'CLOUD_TOCTOU_MODIFIED'
    )
    expect(fs.existsSync(archivePath)).toBe(false)
  })
})

describePosix('cloud-archive-7z 校验与安全解压', () => {
  it('SHA-256 一致时通过，不一致或格式非法时返回 CLOUD_SHA256_MISMATCH', async () => {
    const modDir = makeMod('sha')
    writeFileAt(modDir, 'a.ini', 'sha')
    const archivePath = archivePathFor('sha.7z')
    const pack = await packModArchive({
      modDir, archivePath, password: SECRET, sevenZipPath: fake7za, compressionLevel: 1
    })

    await expect(verifyArchiveSha256(archivePath, pack.sha256)).resolves.toBeUndefined()
    await expectCloudError(
      () => verifyArchiveSha256(archivePath, '0'.repeat(64)),
      'CLOUD_SHA256_MISMATCH'
    )
    await expectCloudError(
      () => verifyArchiveSha256(archivePath, 'not-a-hash'),
      'CLOUD_SHA256_MISMATCH'
    )
  })

  it('打包 → 预检 → 解压往返后文件字节一致', async () => {
    const modDir = makeMod('roundtrip')
    writeFileAt(modDir, 'mod.json', '{"name":"rt"}')
    writeFileAt(modDir, 'main.ini', 'ini-payload')
    writeFileAt(modDir, '贴图/纹理.dds', Buffer.from([1, 2, 3, 4, 5]))

    const archivePath = archivePathFor('roundtrip.7z')
    await packModArchive({ modDir, archivePath, password: SECRET, sevenZipPath: fake7za, compressionLevel: 1 })

    const stageDir = path.join(workRoot, 'stage-roundtrip')
    const result = await extractModArchive({
      archivePath, stageDir, password: SECRET, sevenZipPath: fake7za
    })

    expect(result.entriesCount).toBe(3)
    expect(result.totalUnpackedBytes).toBe(
      Buffer.byteLength('{"name":"rt"}') + Buffer.byteLength('ini-payload') + 5
    )
    expect(fs.readFileSync(path.join(stageDir, 'mod.json'), 'utf8')).toBe('{"name":"rt"}')
    expect(fs.readFileSync(path.join(stageDir, 'main.ini'), 'utf8')).toBe('ini-payload')
    expect([...fs.readFileSync(path.join(stageDir, '贴图/纹理.dds'))]).toEqual([1, 2, 3, 4, 5])
  })

  it('密码错误映射 CLOUD_WRONG_PASSWORD 且错误信息不含密码明文', async () => {
    const modDir = makeMod('wrong-password')
    writeFileAt(modDir, 'a.ini', 'x')
    const archivePath = archivePathFor('wrong-password.7z')
    await packModArchive({ modDir, archivePath, password: SECRET, sevenZipPath: fake7za, compressionLevel: 1 })

    const stageDir = path.join(workRoot, 'stage-wrong-password')
    const err = await expectCloudError(
      () => extractModArchive({
        archivePath, stageDir, password: WRONG_SECRET, sevenZipPath: fake7za
      }),
      'CLOUD_WRONG_PASSWORD'
    )
    expect(err.message).not.toContain(WRONG_SECRET)
    expect(err.message).toContain('-p***')
  })

  it('预检发现路径穿越时拒绝，不启动 7za x', async () => {
    const archivePath = archivePathFor('evil.7z')
    fs.writeFileSync(archivePath, JSON.stringify({
      password: SECRET,
      files: [{ path: '../evil.ini', data: '' }]
    }))
    const stageDir = path.join(workRoot, 'stage-evil')

    await expectCloudError(
      () => extractModArchive({
        archivePath, stageDir, password: SECRET, sevenZipPath: fake7za
      }),
      'CLOUD_ARCHIVE_SECURITY_REJECTED',
      'SECURITY_PATH_TRAVERSAL'
    )
    expect(readCallLog()).toBe('l\n')
    expect(fs.existsSync(path.join(stageDir, 'evil.ini'))).toBe(false)
  })

  it('stageDir 非空时在解压前拒绝，且不启动 7za x', async () => {
    const modDir = makeMod('dirty-stage')
    writeFileAt(modDir, 'a.ini', 'x')
    const archivePath = archivePathFor('dirty-stage.7z')
    await packModArchive({ modDir, archivePath, password: SECRET, sevenZipPath: fake7za, compressionLevel: 1 })

    const stageDir = path.join(workRoot, 'stage-dirty')
    fs.mkdirSync(stageDir, { recursive: true })
    writeFileAt(stageDir, 'leftover.ini', 'stale')

    await expectCloudError(
      () => extractModArchive({
        archivePath, stageDir, password: SECRET, sevenZipPath: fake7za
      }),
      'CLOUD_INVALID_PATH'
    )
    expect(readCallLog()).toBe('a\n')
  })

  it('解压落盘后出现符号链接时由 assertNoLinksInDir 拒绝', async () => {
    const modDir = makeMod('symlink')
    writeFileAt(modDir, 'a.ini', 'x')
    const archivePath = archivePathFor('symlink.7z')
    await packModArchive({ modDir, archivePath, password: SECRET, sevenZipPath: fake7za, compressionLevel: 1 })
    vi.stubEnv('LZ_FAKE7Z_X_LINK', '1')

    const stageDir = path.join(workRoot, 'stage-symlink')
    let caught: any
    try {
      await extractModArchive({
        archivePath, stageDir, password: SECRET, sevenZipPath: fake7za
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(Error)
    expect(String(caught.message)).toContain('符号链接')
  })
})

describe('cloud-archive-7z 密码与日志脱敏', () => {
  it('空密码返回 CLOUD_SECRETS_MISSING，含换行/NUL 返回 CLOUD_WRONG_PASSWORD', () => {
    expect(() => assertArchivePassword('')).toThrowError(ArchiveSecurityError)
    try {
      assertArchivePassword('')
    } catch (err: any) {
      expect(err.code).toBe('CLOUD_SECRETS_MISSING')
    }
    for (const bad of ['a\nb', 'a\rb', 'a\0b']) {
      expect(() => assertArchivePassword(bad)).toThrowError(ArchiveSecurityError)
      try {
        assertArchivePassword(bad)
      } catch (err: any) {
        expect(err.code).toBe('CLOUD_WRONG_PASSWORD')
      }
    }
  })

  it('sanitize7zArgs 把 -p<密码> 与裸密码都替换为 -p***', () => {
    expect(sanitize7zArgs(['a', '-pTopSecret', '-mx=1'], ['TopSecret'])).toEqual([
      'a', '-p***', '-mx=1'
    ])
  })
})

// win32 上的真实二进制回归门禁：真实随包 resources/binaries/7za.exe，不注入假 7za。
// 夹具必须含业务文件（只有 mod.json 会被 CLOUD_NOTHING_TO_ARCHIVE 拦下）；21.07 在此
// emoji 文件名夹具上以 exit 7 失败，26.06 才能通过，因此该用例能防止随包二进制回退。
// 显式传绝对路径：resolve7zaPath 在 vitest 下会命中 cwd 相对候选，而 7za 子进程 cwd 是 modDir。
describeWin32('cloud-archive-7z 随包 7za 真实打包（win32）', () => {
  it('随包 7za 能打包含 emoji 文件名的业务资产并往返还原', async () => {
    const bundled7za = path.resolve('resources', 'binaries', '7za.exe')
    const modDir = makeMod('win32-emoji')
    writeFileAt(modDir, 'mod.json', '{"name":"emoji"}')
    writeFileAt(modDir, 'tags.json', '[]')
    writeFileAt(modDir, 'main.ini', 'ini-payload')
    const emojiRel = '贴图/表情😀-テスト.txt'
    const emojiContent = 'emoji😀payload'
    writeFileAt(modDir, emojiRel, emojiContent)

    const archivePath = archivePathFor('win32-emoji.7z')
    const packed = await packModArchive({
      modDir, archivePath, password: SECRET, compressionLevel: 1, sevenZipPath: bundled7za
    })

    expect(packed.unpackedFileCount).toBe(2)
    expect(packed.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(fs.statSync(archivePath).size).toBeGreaterThan(0)

    const stageDir = path.join(workRoot, 'stage-win32-emoji')
    const extracted = await extractModArchive({
      archivePath, stageDir, password: SECRET, sevenZipPath: bundled7za
    })
    expect(extracted.entriesCount).toBeGreaterThanOrEqual(4)
    expect(fs.readFileSync(path.join(stageDir, emojiRel), 'utf8')).toBe(emojiContent)
    expect(fs.readFileSync(path.join(stageDir, 'main.ini'), 'utf8')).toBe('ini-payload')
  })
})

describeWin32('cloud-archive-7z 随包 7za 解压专用工作目录（win32）', () => {
  const bundled7za = path.resolve('resources', 'binaries', '7za.exe')

  it('相对 sevenZipPath 在专用 cwd 下仍可预检与解压，密码错误后仍能再次解压', async () => {
    const modDir = makeMod('win32-cwd')
    writeFileAt(modDir, 'main.ini', 'ini-payload')
    const archivePath = archivePathFor('win32-cwd.7z')
    await packModArchive({
      modDir, archivePath, password: SECRET, compressionLevel: 1, sevenZipPath: bundled7za
    })

    const relativeSevenZip = path.relative(process.cwd(), bundled7za)
    expect(path.isAbsolute(relativeSevenZip)).toBe(false)

    const stageDir = path.join(workRoot, 'stage-win32-cwd')
    await expectCloudError(
      () => extractModArchive({
        archivePath, stageDir, password: WRONG_SECRET, sevenZipPath: relativeSevenZip
      }),
      'CLOUD_WRONG_PASSWORD'
    )
    expect(fs.readdirSync(stageDir)).toEqual([])

    const extracted = await extractModArchive({
      archivePath, stageDir, password: SECRET, sevenZipPath: relativeSevenZip
    })
    expect(extracted.entriesCount).toBeGreaterThanOrEqual(1)
    expect(fs.readFileSync(path.join(stageDir, 'main.ini'), 'utf8')).toBe('ini-payload')
  })

  it('并发解压两个归档共享专用 cwd 均成功', async () => {
    const modDir = makeMod('win32-cwd-concurrent')
    writeFileAt(modDir, 'main.ini', 'concurrent-payload')
    const archivePath = archivePathFor('win32-cwd-concurrent.7z')
    await packModArchive({
      modDir, archivePath, password: SECRET, compressionLevel: 1, sevenZipPath: bundled7za
    })
    const stageA = path.join(workRoot, 'stage-win32-cwd-a')
    const stageB = path.join(workRoot, 'stage-win32-cwd-b')
    const [a, b] = await Promise.all([
      extractModArchive({ archivePath, stageDir: stageA, password: SECRET, sevenZipPath: bundled7za }),
      extractModArchive({ archivePath, stageDir: stageB, password: SECRET, sevenZipPath: bundled7za })
    ])
    expect(a.entriesCount).toBeGreaterThanOrEqual(1)
    expect(b.entriesCount).toBeGreaterThanOrEqual(1)
    expect(fs.readFileSync(path.join(stageA, 'main.ini'), 'utf8')).toBe('concurrent-payload')
    expect(fs.readFileSync(path.join(stageB, 'main.ini'), 'utf8')).toBe('concurrent-payload')
  })
})

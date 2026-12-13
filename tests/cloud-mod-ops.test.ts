import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { ConfigStore } from '../src/core/config-store'
import { ModEngine } from '../src/core/mod-engine'
import { PersistBridgeManager } from '../src/core/persist-bridge'
import { createCloudModOps } from '../src/main/cloud-mod-ops'

/**
 * CloudModOps 适配器：真实两级目录 + 真 ModEngine，不 mock 文件系统。
 * 适配器全部按任务绑定的 modRoot（或从 modFullPath 反推的根）建临时引擎，不复用主进程单例。
 */

let tmpRoot: string
let modsRoot: string
let envRoot: string
let ops: ReturnType<typeof createCloudModOps>

function makeMod(characterName: string, folderName: string, meta?: Record<string, unknown>): string {
  const modDir = path.join(modsRoot, characterName, folderName)
  fs.mkdirSync(modDir, { recursive: true })
  fs.writeFileSync(path.join(modDir, 'mod.ini'), '[TextureOverride]\nhash = abc\n', 'utf8')
  if (meta) {
    fs.writeFileSync(path.join(modDir, 'mod.json'), JSON.stringify(meta, null, 2), 'utf8')
  }
  return modDir
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-cloud-mod-ops-'))
  modsRoot = path.join(tmpRoot, 'Mods')
  envRoot = path.join(tmpRoot, 'env')
  fs.mkdirSync(modsRoot, { recursive: true })
  fs.mkdirSync(envRoot, { recursive: true })

  const configStore = new ConfigStore(path.join(tmpRoot, 'cfg'))
  ops = createCloudModOps({
    configStore,
    persistBridgeManager: new PersistBridgeManager()
  })
})

afterEach(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  } catch (_) {}
})

describe('createCloudModOps.disableMod', () => {
  it('已启用 Mod 停用后目录改名为 DISABLED_ 前缀并返回存在的路径', async () => {
    const modDir = makeMod('安比', 'ModA')

    const result = await ops.disableMod({
      gameId: 'zzz',
      modRoot: modsRoot,
      envRoot,
      characterName: '安比',
      modName: 'ModA',
      modFullPath: modDir
    })

    expect(result.success).toBe(true)
    const expected = path.join(modsRoot, '安比', 'DISABLED_ModA')
    expect(result.newFullPath).toBe(expected)
    expect(fs.existsSync(expected)).toBe(true)
    expect(fs.existsSync(modDir)).toBe(false)
    expect(fs.readFileSync(path.join(expected, 'mod.ini'), 'utf8')).toContain('hash = abc')
  })

  it('已停用 Mod 再调不改目录，直接回报原路径', async () => {
    const disabledDir = makeMod('安比', 'DISABLED_ModB')

    const result = await ops.disableMod({
      gameId: 'zzz',
      modRoot: modsRoot,
      envRoot,
      characterName: '安比',
      modName: 'ModB',
      modFullPath: disabledDir
    })

    expect(result).toEqual({ success: true, newFullPath: disabledDir })
    expect(fs.existsSync(disabledDir)).toBe(true)
  })

  it('modFullPath 越界时拒绝且不改动目录', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-cloud-outside-'))
    const outsideMod = path.join(outside, '角色X', 'ModX')
    fs.mkdirSync(outsideMod, { recursive: true })
    fs.writeFileSync(path.join(outsideMod, 'mod.ini'), 'x', 'utf8')

    try {
      const result = await ops.disableMod({
        gameId: 'zzz',
        modRoot: modsRoot,
        envRoot,
        characterName: '角色X',
        modName: 'ModX',
        modFullPath: outsideMod
      })

      expect(result.success).toBe(false)
      expect(result.error).toContain('越界')
      expect(fs.existsSync(outsideMod)).toBe(true)
      expect(path.basename(outsideMod)).toBe('ModX')
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it('带 Persist Bridge 配置停用不抛异常（macOS 无 Windows 注入点，只验证调用链）', async () => {
    const modDir = makeMod('安比', 'ModC')

    const result = await ops.disableMod({
      gameId: 'zzz',
      modRoot: modsRoot,
      envRoot,
      characterName: '安比',
      modName: 'ModC',
      modFullPath: modDir
    })

    expect(result.success).toBe(true)
    expect(fs.existsSync(path.join(modsRoot, '安比', 'DISABLED_ModC'))).toBe(true)
    // sink 是否落盘取决于环境（envRoot/qaqm 可能被创建也可能没有），不作强断言
  })
})

describe('createCloudModOps.saveModMetadata / getBaseModDisableGuard', () => {
  it('按父父层反推 modRoot 并写入元数据，拒绝相对路径与 .. 段', () => {
    const modDir = makeMod('安比', 'ModD', { name: '旧名' })

    expect(ops.saveModMetadata(modDir, { name: '新名', author: '作者' })).toBe(true)
    const meta = JSON.parse(fs.readFileSync(path.join(modDir, 'mod.json'), 'utf8'))
    expect(meta.name).toBe('新名')
    expect(meta.author).toBe('作者')

    expect(ops.saveModMetadata('Mods/安比/ModD', { name: 'x' })).toBe(false)
    // 直接拼字符串，path.join 会把 .. 归一化掉导致测不到原始段
    expect(ops.saveModMetadata(`${modDir}${path.sep}..${path.sep}ModD`, { name: 'x' })).toBe(false)
  })

  it('基底 Mod 返回守卫，普通 Mod 返回 null', () => {
    makeMod('安比', 'BaseMod', { baseMod: true })
    makeMod('安比', 'NormalMod')

    expect(ops.getBaseModDisableGuard('安比', 'BaseMod', modsRoot)).not.toBeNull()
    expect(ops.getBaseModDisableGuard('安比', 'NormalMod', modsRoot)).toBeNull()
  })
})

describe('createCloudModOps.getModDetails', () => {
  it('单例根漂移时仍按入参反推根，baseModInfo 不丢失', () => {
    const modDir = makeMod('安比', 'BaseMod', { baseMod: true })
    const driftedRoot = path.join(tmpRoot, 'AnotherGame', 'Mods')
    fs.mkdirSync(driftedRoot, { recursive: true })
    // 模拟主进程单例随 applyActiveGame() 切到了另一游戏的根
    const driftedEngine = new ModEngine(driftedRoot, 'section')

    // 旧实现复用单例：根右键后 detectBaseMod 的 resolveInsideModRoot 判为越界，baseModInfo 恒 null
    const drifted = driftedEngine.getModDetails(modDir)
    expect(drifted).not.toBeNull()
    expect(drifted?.baseModInfo).toBeUndefined()

    const details = ops.getModDetails(modDir)
    expect(details).not.toBeNull()
    expect(details?.baseModInfo).toBeTruthy()
    expect((details?.baseModInfo as any)?.explicit).toBe(true)
    expect(details?.characterName).toBe('安比')
    expect(details?.fullPath).toBe(modDir)
  })

  it('相对路径与 .. 段直接拒绝', () => {
    const modDir = makeMod('安比', 'ModG')

    expect(ops.getModDetails('Mods/安比/ModG')).toBeNull()
    expect(ops.getModDetails(`${modDir}${path.sep}..${path.sep}ModG`)).toBeNull()
  })
})

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { ConfigStore } from '../src/core/config-store'
import { ModEngine } from '../src/core/mod-engine'
import { PresetEngine } from '../src/core/preset-engine'

interface Harness {
  root: string
  cfgDir: string
  modsDir: string
  store: ConfigStore
  modEngine: ModEngine
  presetEngine: PresetEngine
}

const GAME_ID = 'zzz'
const tmpRoots: string[] = []

function createHarness(options: { createModsDir?: boolean } = {}): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-preset-engine-'))
  tmpRoots.push(root)
  const cfgDir = path.join(root, 'cfg')
  const modsDir = path.join(root, 'Mods')
  fs.mkdirSync(cfgDir, { recursive: true })
  if (options.createModsDir !== false) {
    fs.mkdirSync(modsDir, { recursive: true })
  }

  const store = new ConfigStore(cfgDir)
  const modEngine = new ModEngine(modsDir, false)
  const presetEngine = new PresetEngine(store, modEngine)
  return { root, cfgDir, modsDir, store, modEngine, presetEngine }
}

function addMod(modsDir: string, characterName: string, name: string, enabled = true): void {
  const folderName = enabled ? name : `DISABLED_${name}`
  fs.mkdirSync(path.join(modsDir, characterName, folderName), { recursive: true })
}

// 归档骨架：磁盘上只剩禁用目录与 mod.json 元数据，扫描器据此标记 cloudStatus=archived
function addArchivedMod(modsDir: string, characterName: string, name: string): void {
  const dir = path.join(modsDir, characterName, `DISABLED_${name}`)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'mod.json'),
    JSON.stringify({ cloudArchive: { status: 'archived', archiveId: `a-${name}`, unpackedSize: 1024 } })
  )
}

// 模拟恢复成功后骨架被实体文件替换：状态转为 local_synced，仍保持停用，等待方案启用
function markModRestored(modsDir: string, characterName: string, name: string): void {
  const dir = path.join(modsDir, characterName, `DISABLED_${name}`)
  fs.writeFileSync(
    path.join(dir, 'mod.json'),
    JSON.stringify({ cloudArchive: { status: 'local_synced', archiveId: `a-${name}` } })
  )
}

function setModEnabled(modsDir: string, characterName: string, name: string, enabled: boolean): void {
  const charDir = path.join(modsDir, characterName)
  const from = path.join(charDir, enabled ? `DISABLED_${name}` : name)
  const to = path.join(charDir, enabled ? name : `DISABLED_${name}`)
  fs.renameSync(from, to)
}

function isModEnabled(modsDir: string, characterName: string, name: string): boolean {
  return fs.existsSync(path.join(modsDir, characterName, name))
}

function findPreset(store: ConfigStore, presetId: string) {
  return store.getPresets().presetsByGame[GAME_ID].presets.find((preset) => preset.id === presetId)
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

let harness: Harness

// 构造「方案内 A 被停用、B 已归档」的现场：方案必须先包含 B，再把它替换成归档骨架
async function setupArchivedApply(): Promise<string> {
  addMod(harness.modsDir, '安比', 'A', true)
  addMod(harness.modsDir, '安比', 'B', true)
  const created = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '含归档项')
  const presetId = created.preset!.id
  harness.store.getPresets().presetsByGame[GAME_ID].activePresetId = null
  harness.store.savePresets()

  setModEnabled(harness.modsDir, '安比', 'A', false)
  fs.rmSync(path.join(harness.modsDir, '安比', 'B'), { recursive: true, force: true })
  addArchivedMod(harness.modsDir, '安比', 'B')
  return presetId
}

beforeEach(() => {
  harness = createHarness()
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of tmpRoots.splice(0)) {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch (_) {
      // 临时目录清理失败不影响用例结论
    }
  }
})

describe('PresetEngine.createPresetFromCurrent', () => {
  it('快照只收录当前已启用项，并把新方案设为激活', async () => {
    addMod(harness.modsDir, '安比', 'A', true)
    addMod(harness.modsDir, '安比', 'B', false)
    addMod(harness.modsDir, '妮可', 'C', true)

    const res = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '  主力方案  ', '  深渊配置  ')

    expect(res.success).toBe(true)
    expect(res.error).toBeUndefined()
    const preset = res.preset!
    expect(preset.name).toBe('主力方案')
    expect(preset.description).toBe('深渊配置')
    expect(preset.mods).toHaveLength(2)
    expect(preset.mods).toContainEqual({ characterName: '安比', modName: 'A', enabled: true })
    expect(preset.mods).toContainEqual({ characterName: '妮可', modName: 'C', enabled: true })
    expect(preset.mods.some((ref) => ref.modName === 'B')).toBe(false)

    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBe(preset.id)
    const persisted = harness.store.getPresets().presetsByGame[GAME_ID]
    expect(persisted.presets).toHaveLength(1)
    expect(persisted.activePresetId).toBe(preset.id)
    // 快照只读，不应改动磁盘上的启用状态
    expect(isModEnabled(harness.modsDir, '安比', 'A')).toBe(true)
    expect(isModEnabled(harness.modsDir, '安比', 'B')).toBe(false)
  })

  it('非法名称/描述返回中文错误且不落盘', async () => {
    const empty = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '   ')
    expect(empty.success).toBe(false)
    expect(empty.error).toContain('方案名称不能为空')

    const tooLong = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '方'.repeat(61))
    expect(tooLong.success).toBe(false)
    expect(tooLong.error).toContain('60')

    const longDesc = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '合法名称', '描'.repeat(201))
    expect(longDesc.success).toBe(false)
    expect(longDesc.error).toContain('200')

    expect(harness.presetEngine.getGamePresets(GAME_ID)).toHaveLength(0)
  })

  it('同游戏内重名创建被拒，改名后即可用旧名称创建', async () => {
    const first = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '主力阵容')
    expect(first.success).toBe(true)

    const duplicate = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '  主力阵容  ')
    expect(duplicate.success).toBe(false)
    expect(duplicate.error).toContain('已存在同名方案「主力阵容」')
    expect(harness.presetEngine.getGamePresets(GAME_ID)).toHaveLength(1)
    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBe(first.preset!.id)

    // 重名判定大小写不敏感
    expect((await harness.presetEngine.createPresetFromCurrent(GAME_ID, 'Alpha')).success).toBe(true)
    const caseDuplicate = await harness.presetEngine.createPresetFromCurrent(GAME_ID, ' alpha ')
    expect(caseDuplicate.success).toBe(false)

    // 原方案改名让出名称后，同名创建才能成功
    const renamed = harness.presetEngine.updatePreset(GAME_ID, first.preset!.id, { name: '备用阵容' })
    expect(renamed.success).toBe(true)
    const recreated = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '主力阵容')
    expect(recreated.success).toBe(true)
    expect(harness.presetEngine.getGamePresets(GAME_ID)).toHaveLength(3)
  })
})

describe('PresetEngine.applyPreset', () => {
  it('replace 严格还原：启用方案内、停用方案外，并写入 activePresetId/lastAppliedAt', async () => {
    addMod(harness.modsDir, '安比', 'A', true)
    addMod(harness.modsDir, '安比', 'B', false)
    addMod(harness.modsDir, '妮可', 'C', true)
    addMod(harness.modsDir, '妮可', 'D', false)

    const created = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '替换模式')
    const presetId = created.preset!.id

    // 把磁盘状态改成与方案完全相反
    setModEnabled(harness.modsDir, '安比', 'A', false)
    setModEnabled(harness.modsDir, '安比', 'B', true)
    setModEnabled(harness.modsDir, '妮可', 'C', false)
    setModEnabled(harness.modsDir, '妮可', 'D', true)
    harness.store.getPresets().presetsByGame[GAME_ID].activePresetId = null
    harness.store.savePresets()

    const res = await harness.presetEngine.applyPreset(GAME_ID, presetId)

    expect(res.success).toBe(true)
    expect(res.applied).toBe(4)
    expect(res.enabled).toBe(2)
    expect(res.disabled).toBe(2)
    expect(res.failed).toEqual([])
    expect(res.missing).toEqual([])
    expect(res.mode).toBe('replace')

    expect(isModEnabled(harness.modsDir, '安比', 'A')).toBe(true)
    expect(isModEnabled(harness.modsDir, '安比', 'B')).toBe(false)
    expect(isModEnabled(harness.modsDir, '妮可', 'C')).toBe(true)
    expect(isModEnabled(harness.modsDir, '妮可', 'D')).toBe(false)

    const stored = findPreset(harness.store, presetId)!
    expect(stored.lastAppliedAt).toBeTruthy()
    expect(Number.isNaN(Date.parse(stored.lastAppliedAt!))).toBe(false)
    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBe(presetId)
  })

  it('merge 只叠加启用，保留方案外 Mod，且不写 activePresetId', async () => {
    addMod(harness.modsDir, '安比', 'A', true)
    addMod(harness.modsDir, '安比', 'B', false)
    addMod(harness.modsDir, '妮可', 'C', true)
    addMod(harness.modsDir, '妮可', 'D', false)

    const created = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '合并模式')
    const presetId = created.preset!.id
    // 快照后：方案内的 A 被停用，方案外的 D 被启用
    setModEnabled(harness.modsDir, '安比', 'A', false)
    setModEnabled(harness.modsDir, '妮可', 'D', true)
    harness.store.getPresets().presetsByGame[GAME_ID].activePresetId = null
    harness.store.savePresets()

    const res = await harness.presetEngine.applyPreset(GAME_ID, presetId, { mode: 'merge' })

    expect(res.success).toBe(true)
    expect(res.mode).toBe('merge')
    expect(res.applied).toBe(1)
    expect(res.enabled).toBe(1)
    expect(res.disabled).toBe(0)

    expect(isModEnabled(harness.modsDir, '安比', 'A')).toBe(true)
    expect(isModEnabled(harness.modsDir, '妮可', 'C')).toBe(true)
    // 方案外已启用项必须保留
    expect(isModEnabled(harness.modsDir, '妮可', 'D')).toBe(true)
    // 方案外停用项也不能被 merge 顺手启用
    expect(isModEnabled(harness.modsDir, '安比', 'B')).toBe(false)

    expect(findPreset(harness.store, presetId)!.lastAppliedAt).toBeTruthy()
    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBeNull()
  })

  it('方案含已删除引用时不算完整应用，不写 lastAppliedAt/activePresetId', async () => {
    addMod(harness.modsDir, '安比', 'A', true)
    addMod(harness.modsDir, '安比', 'B', true)
    const created = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '含已删除引用')
    const presetId = created.preset!.id
    harness.store.getPresets().presetsByGame[GAME_ID].activePresetId = null
    harness.store.savePresets()

    fs.rmSync(path.join(harness.modsDir, '安比', 'B'), { recursive: true, force: true })

    const res = await harness.presetEngine.applyPreset(GAME_ID, presetId)

    // missing 只跳过、不算失败，但方案没有完整还原，不能标记为已生效
    expect(res.success).toBe(true)
    expect(res.failed).toEqual([])
    expect(res.missing).toHaveLength(1)
    expect(res.missing[0].modName).toBe('B')
    expect(findPreset(harness.store, presetId)!.lastAppliedAt).toBeUndefined()
    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBeNull()
  })

  it('部分失败时不写 lastAppliedAt/activePresetId，并返回中文提示', async () => {
    addMod(harness.modsDir, '安比', 'A', true)
    const created = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '会失败的方案')
    const presetId = created.preset!.id
    harness.store.getPresets().presetsByGame[GAME_ID].activePresetId = null
    harness.store.savePresets()

    vi.spyOn(harness.modEngine, 'applyPresetMods').mockResolvedValue({
      success: false,
      applied: 1,
      enabled: 1,
      disabled: 0,
      failed: [{ characterName: '安比', modName: 'A', error: '更名失败 (文件可能被游戏占用)' }]
    })

    const res = await harness.presetEngine.applyPreset(GAME_ID, presetId)

    expect(res.success).toBe(false)
    expect(res.applied).toBe(1)
    expect(res.failed).toHaveLength(1)
    expect(res.message).toContain('方案部分生效：1 项成功，1 项失败')
    expect(res.message).toContain('A: 更名失败')

    const stored = findPreset(harness.store, presetId)!
    expect(stored.lastAppliedAt).toBeUndefined()
    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBeNull()
  })

  it('应用期间方案被删除时不再回写 activePresetId/lastAppliedAt', async () => {
    addMod(harness.modsDir, '安比', 'A', true)
    const created = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '应用中被删')
    const presetId = created.preset!.id
    harness.store.getPresets().presetsByGame[GAME_ID].activePresetId = null
    harness.store.savePresets()

    vi.spyOn(harness.modEngine, 'applyPresetMods').mockImplementation(async (tasks) => {
      // 模拟应用执行期间另一条 IPC 删掉了方案
      harness.presetEngine.deletePreset(GAME_ID, presetId)
      return {
        success: true,
        applied: tasks.length,
        enabled: tasks.filter((task) => task.enabled).length,
        disabled: tasks.filter((task) => !task.enabled).length,
        failed: []
      }
    })

    const res = await harness.presetEngine.applyPreset(GAME_ID, presetId)

    expect(res.success).toBe(true)
    expect(harness.presetEngine.getGamePresets(GAME_ID)).toHaveLength(0)
    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBeNull()

    const raw = JSON.parse(fs.readFileSync(path.join(harness.cfgDir, 'presets.json'), 'utf8'))
    expect(raw.presetsByGame[GAME_ID].presets).toHaveLength(0)
    expect(raw.presetsByGame[GAME_ID].activePresetId ?? null).toBeNull()
  })

  it('Mod 根目录不存在时返回中文错误且不写应用时间', async () => {
    const missingRootHarness = createHarness({ createModsDir: false })
    const created = await missingRootHarness.presetEngine.createPresetFromCurrent(GAME_ID, '空方案')
    expect(created.success).toBe(true)

    const res = await missingRootHarness.presetEngine.applyPreset(GAME_ID, created.preset!.id)

    expect(res.success).toBe(false)
    expect(res.message).toContain('Mod 根目录未配置或不存在')
    expect(res.mode).toBe('replace')
    expect(res.applied).toBe(0)
    expect(findPreset(missingRootHarness.store, created.preset!.id)!.lastAppliedAt).toBeUndefined()
  })

  it('方案不存在时返回结构化错误而不是抛异常', async () => {
    const res = await harness.presetEngine.applyPreset(GAME_ID, 'not-exists', { mode: 'merge' })

    expect(res.success).toBe(false)
    expect(res.mode).toBe('merge')
    expect(res.applied).toBe(0)
    expect(res.failed).toEqual([])
    expect(res.message).toContain('方案不存在')
  })

  it('restore-first：逐个调用注入回调，成功恢复后重扫并启用，写回 activePresetId/lastAppliedAt', async () => {
    const presetId = await setupArchivedApply()
    const handler = vi.fn(async ({ characterName, modName }: { characterName: string; modName: string }) => {
      markModRestored(harness.modsDir, characterName, modName)
      return { success: true }
    })
    harness.presetEngine.setRestoreModHandler(handler)

    const res = await harness.presetEngine.applyPreset(GAME_ID, presetId, {
      archivedStrategy: 'restore-first'
    })

    expect(handler).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledWith({ gameId: GAME_ID, characterName: '安比', modName: 'B' })
    expect(res.restored).toEqual([{ characterName: '安比', modName: 'B', enabled: true }])
    expect(res.restoreFailed).toEqual([])
    expect(res.skippedArchived).toEqual([])
    expect(res.success).toBe(true)
    // 恢复后重算计划：A 与 B 都需要启用
    expect(res.applied).toBe(2)
    expect(isModEnabled(harness.modsDir, '安比', 'A')).toBe(true)
    expect(isModEnabled(harness.modsDir, '安比', 'B')).toBe(true)

    expect(findPreset(harness.store, presetId)!.lastAppliedAt).toBeTruthy()
    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBe(presetId)
  })

  it('restore-first：单个恢复失败透传 errorCode，其余 Mod 照常应用但不写应用状态', async () => {
    const presetId = await setupArchivedApply()
    const handler = vi.fn(async () => ({
      success: false,
      errorCode: 'CLOUD_GAME_RUNNING' as const,
      error: '游戏运行中'
    }))
    harness.presetEngine.setRestoreModHandler(handler)

    const res = await harness.presetEngine.applyPreset(GAME_ID, presetId, {
      archivedStrategy: 'restore-first'
    })

    expect(res.success).toBe(false)
    expect(res.restored).toEqual([])
    expect(res.restoreFailed).toEqual([
      { characterName: '安比', modName: 'B', errorCode: 'CLOUD_GAME_RUNNING', error: '游戏运行中' }
    ])
    expect(res.message).toContain('云端恢复失败')
    expect(res.message).toContain('B: 游戏运行中')
    // 归档项失败不应阻断其余 Mod 的切换
    expect(res.applied).toBe(1)
    expect(isModEnabled(harness.modsDir, '安比', 'A')).toBe(true)
    expect(isModEnabled(harness.modsDir, '安比', 'B')).toBe(false)

    expect(findPreset(harness.store, presetId)!.lastAppliedAt).toBeUndefined()
    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBeNull()
  })

  it('skip：不调用恢复回调，记录 skippedArchived 且不写应用状态', async () => {
    const presetId = await setupArchivedApply()
    const handler = vi.fn(async () => ({ success: true }))
    harness.presetEngine.setRestoreModHandler(handler)

    const res = await harness.presetEngine.applyPreset(GAME_ID, presetId, {
      archivedStrategy: 'skip'
    })

    expect(handler).not.toHaveBeenCalled()
    expect(res.success).toBe(true)
    expect(res.skippedArchived).toEqual([{ characterName: '安比', modName: 'B', enabled: true }])
    expect(res.restored).toEqual([])
    expect(res.restoreFailed).toEqual([])
    expect(res.applied).toBe(1)
    expect(res.message).toContain('跳过 1 项归档 Mod')

    expect(findPreset(harness.store, presetId)!.lastAppliedAt).toBeUndefined()
    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBeNull()
  })

  it('省略 archivedStrategy 时默认 skip，绝不自动触发网络恢复', async () => {
    const presetId = await setupArchivedApply()
    const handler = vi.fn(async () => ({ success: true }))
    harness.presetEngine.setRestoreModHandler(handler)

    const res = await harness.presetEngine.applyPreset(GAME_ID, presetId)

    expect(handler).not.toHaveBeenCalled()
    expect(res.skippedArchived).toHaveLength(1)
    expect(res.success).toBe(true)
    expect(findPreset(harness.store, presetId)!.lastAppliedAt).toBeUndefined()
  })

  it('restore-first 未注入回调时逐项报「云端恢复未配置」且不带 errorCode', async () => {
    const presetId = await setupArchivedApply()

    const res = await harness.presetEngine.applyPreset(GAME_ID, presetId, {
      archivedStrategy: 'restore-first'
    })

    expect(res.success).toBe(false)
    expect(res.restoreFailed).toEqual([
      { characterName: '安比', modName: 'B', error: '云端恢复未配置' }
    ])
    expect(res.restoreFailed[0].errorCode).toBeUndefined()
    expect(res.applied).toBe(1)
    expect(findPreset(harness.store, presetId)!.lastAppliedAt).toBeUndefined()
  })

  it('恢复回调抛异常时被捕获，异常信息进入 restoreFailed 且不外抛', async () => {
    const presetId = await setupArchivedApply()
    harness.presetEngine.setRestoreModHandler(async () => {
      throw new Error('boom')
    })

    const res = await harness.presetEngine.applyPreset(GAME_ID, presetId, {
      archivedStrategy: 'restore-first'
    })

    expect(res.success).toBe(false)
    expect(res.restoreFailed).toHaveLength(1)
    expect(res.restoreFailed[0].modName).toBe('B')
    expect(res.restoreFailed[0].error).toContain('boom')
    expect(res.restoreFailed[0].errorCode).toBeUndefined()
    expect(res.applied).toBe(1)
    expect(findPreset(harness.store, presetId)!.lastAppliedAt).toBeUndefined()
  })

  it('restore-first：部分恢复成功时只把真正落地的项计入 restored，失败项不重复入账', async () => {
    addMod(harness.modsDir, '安比', 'A', true)
    addMod(harness.modsDir, '安比', 'B', true)
    addMod(harness.modsDir, '安比', 'C', true)
    const created = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '部分恢复')
    const presetId = created.preset!.id
    harness.store.getPresets().presetsByGame[GAME_ID].activePresetId = null
    harness.store.savePresets()

    setModEnabled(harness.modsDir, '安比', 'A', false)
    for (const name of ['B', 'C']) {
      fs.rmSync(path.join(harness.modsDir, '安比', name), { recursive: true, force: true })
      addArchivedMod(harness.modsDir, '安比', name)
    }

    harness.presetEngine.setRestoreModHandler(async ({ characterName, modName }) => {
      if (modName === 'B') {
        markModRestored(harness.modsDir, characterName, modName)
        return { success: true }
      }
      return { success: false, errorCode: 'CLOUD_GAME_RUNNING' as const, error: '游戏运行中' }
    })

    const res = await harness.presetEngine.applyPreset(GAME_ID, presetId, {
      archivedStrategy: 'restore-first'
    })

    expect(res.restored).toEqual([{ characterName: '安比', modName: 'B', enabled: true }])
    // C 只在首轮失败结果中记录一次，重算后不得再次入账
    expect(res.restoreFailed).toEqual([
      { characterName: '安比', modName: 'C', errorCode: 'CLOUD_GAME_RUNNING', error: '游戏运行中' }
    ])
    expect(res.success).toBe(false)
    expect(isModEnabled(harness.modsDir, '安比', 'B')).toBe(true)
    expect(isModEnabled(harness.modsDir, '安比', 'C')).toBe(false)
    expect(findPreset(harness.store, presetId)!.lastAppliedAt).toBeUndefined()
    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBeNull()
  })

  it('恢复回调抛带 .code 的错误对象时透传错误码并保留原文', async () => {
    const presetId = await setupArchivedApply()
    harness.presetEngine.setRestoreModHandler(async () => {
      // 模拟 CloudArchiveServiceError 形态：Error 子类带 code 字段
      throw Object.assign(new Error('busy'), { code: 'CLOUD_MOD_BUSY' })
    })

    const res = await harness.presetEngine.applyPreset(GAME_ID, presetId, {
      archivedStrategy: 'restore-first'
    })

    expect(res.restoreFailed).toHaveLength(1)
    expect(res.restoreFailed[0].errorCode).toBe('CLOUD_MOD_BUSY')
    expect(res.restoreFailed[0].error).toContain('busy')
    expect(res.success).toBe(false)
  })

  it('handler 报成功但重扫仍是归档骨架时补记失败，不误写 activePresetId/lastAppliedAt', async () => {
    const presetId = await setupArchivedApply()
    // 只返回成功、不改磁盘，模拟服务层提前回报或落盘失败
    harness.presetEngine.setRestoreModHandler(async () => ({ success: true }))

    const res = await harness.presetEngine.applyPreset(GAME_ID, presetId, {
      archivedStrategy: 'restore-first'
    })

    expect(res.restored).toEqual([])
    expect(res.restoreFailed).toEqual([
      { characterName: '安比', modName: 'B', error: '恢复后仍为归档骨架' }
    ])
    expect(res.success).toBe(false)
    expect(isModEnabled(harness.modsDir, '安比', 'B')).toBe(false)
    expect(findPreset(harness.store, presetId)!.lastAppliedAt).toBeUndefined()
    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBeNull()
  })
})

describe('PresetEngine.updatePreset', () => {
  it('校验空名/超长/描述上限，并拒绝同游戏内大小写不敏感的重名', async () => {
    const alpha = await harness.presetEngine.createPresetFromCurrent(GAME_ID, 'Alpha')
    const beta = await harness.presetEngine.createPresetFromCurrent(GAME_ID, 'Beta')
    const alphaId = alpha.preset!.id
    const betaId = beta.preset!.id

    expect(harness.presetEngine.updatePreset(GAME_ID, betaId, { name: '   ' }).success).toBe(false)
    expect(harness.presetEngine.updatePreset(GAME_ID, betaId, { name: 'x'.repeat(61) }).success).toBe(false)
    expect(harness.presetEngine.updatePreset(GAME_ID, betaId, { description: 'd'.repeat(201) }).success).toBe(false)

    const duplicate = harness.presetEngine.updatePreset(GAME_ID, betaId, { name: 'alpha' })
    expect(duplicate.success).toBe(false)
    expect(duplicate.error).toContain('已存在同名方案')

    // 排除自身：允许把名称改成自己的大小写变体
    const selfSame = harness.presetEngine.updatePreset(GAME_ID, alphaId, { name: ' alpha ' })
    expect(selfSame.success).toBe(true)
    expect(selfSame.preset!.name).toBe('alpha')

    const missing = harness.presetEngine.updatePreset(GAME_ID, 'not-exists', { name: 'X' })
    expect(missing.success).toBe(false)
    expect(missing.error).toContain('方案不存在')
  })

  it('更新名称/描述并刷新 updatedAt', async () => {
    const created = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '旧名称', '旧描述')
    const presetId = created.preset!.id
    const oldUpdatedAt = created.preset!.updatedAt
    await wait(5)

    const res = harness.presetEngine.updatePreset(GAME_ID, presetId, {
      name: '  新名称  ',
      description: '  新描述  '
    })

    expect(res.success).toBe(true)
    expect(res.preset!.name).toBe('新名称')
    expect(res.preset!.description).toBe('新描述')
    expect(Date.parse(res.preset!.updatedAt)).toBeGreaterThan(Date.parse(oldUpdatedAt))
    expect(findPreset(harness.store, presetId)!.name).toBe('新名称')
  })
})

describe('PresetEngine.duplicatePreset', () => {
  it('复制 mods/description，名称自动避让重名，且不改变 activePresetId', async () => {
    addMod(harness.modsDir, '安比', 'A', true)
    const created = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '阵容', '说明')
    const sourceId = created.preset!.id
    harness.store.getPresets().presetsByGame[GAME_ID].activePresetId = null
    harness.store.savePresets()

    const first = harness.presetEngine.duplicatePreset(GAME_ID, sourceId)
    expect(first.success).toBe(true)
    expect(first.preset!.id).not.toBe(sourceId)
    expect(first.preset!.name).toBe('阵容 副本')
    expect(first.preset!.description).toBe('说明')
    expect(first.preset!.mods).toEqual([{ characterName: '安比', modName: 'A', enabled: true }])

    const second = harness.presetEngine.duplicatePreset(GAME_ID, sourceId)
    expect(second.preset!.name).toBe('阵容 副本 2')

    const third = harness.presetEngine.duplicatePreset(GAME_ID, sourceId)
    expect(third.preset!.name).toBe('阵容 副本 3')

    expect(harness.presetEngine.getGamePresets(GAME_ID)).toHaveLength(4)
    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBeNull()

    const missing = harness.presetEngine.duplicatePreset(GAME_ID, 'not-exists')
    expect(missing.success).toBe(false)
    expect(missing.error).toContain('方案不存在')
  })
})

describe('PresetEngine.overwriteFromCurrent', () => {
  it('用当前启用项覆盖方案并重新激活，刷新 updatedAt 且清空 lastAppliedAt', async () => {
    addMod(harness.modsDir, '安比', 'A', true)
    addMod(harness.modsDir, '妮可', 'C', true)
    const created = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '旧快照')
    const presetId = created.preset!.id
    const oldUpdatedAt = created.preset!.updatedAt
    // 模拟旧快照此前成功应用过，覆盖后这个时间必须失效
    findPreset(harness.store, presetId)!.lastAppliedAt = new Date().toISOString()
    harness.store.savePresets()
    await wait(5)

    setModEnabled(harness.modsDir, '安比', 'A', false)
    setModEnabled(harness.modsDir, '妮可', 'C', false)
    addMod(harness.modsDir, '安比', 'B', true)
    harness.store.getPresets().presetsByGame[GAME_ID].activePresetId = null
    harness.store.savePresets()

    const res = await harness.presetEngine.overwriteFromCurrent(GAME_ID, presetId)

    expect(res.success).toBe(true)
    expect(res.preset!.mods).toEqual([{ characterName: '安比', modName: 'B', enabled: true }])
    expect(Date.parse(res.preset!.updatedAt)).toBeGreaterThan(Date.parse(oldUpdatedAt))
    expect(res.preset!.lastAppliedAt).toBeUndefined()
    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBe(presetId)

    const missing = await harness.presetEngine.overwriteFromCurrent(GAME_ID, 'not-exists')
    expect(missing.success).toBe(false)
    expect(missing.error).toContain('方案不存在')
  })
})

describe('PresetEngine.pruneMissingRefs', () => {
  it('删除目录后 apply 报告 missing 且不写应用状态，prune 精确移除失效引用且不改 activePresetId', async () => {
    addMod(harness.modsDir, '安比', 'A', true)
    addMod(harness.modsDir, '安比', 'B', true)
    const created = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '含幽灵引用')
    const presetId = created.preset!.id
    expect(created.preset!.mods).toHaveLength(2)
    harness.store.getPresets().presetsByGame[GAME_ID].activePresetId = null
    harness.store.savePresets()

    fs.rmSync(path.join(harness.modsDir, '安比', 'B'), { recursive: true, force: true })

    const applyRes = await harness.presetEngine.applyPreset(GAME_ID, presetId)
    expect(applyRes.success).toBe(true)
    expect(applyRes.applied).toBe(0)
    expect(applyRes.missing).toHaveLength(1)
    expect(applyRes.missing[0].modName).toBe('B')
    // 含缺失引用不算完整应用，不能写入 lastAppliedAt / activePresetId
    expect(findPreset(harness.store, presetId)!.lastAppliedAt).toBeUndefined()
    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBeNull()

    const pruneRes = await harness.presetEngine.pruneMissingRefs(GAME_ID, presetId)
    expect(pruneRes.success).toBe(true)
    expect(pruneRes.removed).toBe(1)
    expect(pruneRes.preset!.mods).toEqual([{ characterName: '安比', modName: 'A', enabled: true }])
    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBeNull()

    const updatedAtBefore = pruneRes.preset!.updatedAt
    await wait(5)
    const again = await harness.presetEngine.pruneMissingRefs(GAME_ID, presetId)
    expect(again.success).toBe(true)
    expect(again.removed).toBe(0)
    expect(again.preset!.updatedAt).toBe(updatedAtBefore)

    const missing = await harness.presetEngine.pruneMissingRefs(GAME_ID, 'not-exists')
    expect(missing.success).toBe(false)
    expect(missing.removed).toBe(0)
    expect(missing.error).toContain('方案不存在')
  })

  it('归档骨架仍会被 scanMods 返回，prune 不得把它当幽灵引用清掉', async () => {
    addMod(harness.modsDir, '安比', 'A', true)
    addMod(harness.modsDir, '安比', 'B', true)
    const created = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '含归档骨架')
    const presetId = created.preset!.id

    fs.rmSync(path.join(harness.modsDir, '安比', 'B'), { recursive: true, force: true })
    addArchivedMod(harness.modsDir, '安比', 'B')

    const pruneRes = await harness.presetEngine.pruneMissingRefs(GAME_ID, presetId)
    expect(pruneRes.success).toBe(true)
    expect(pruneRes.removed).toBe(0)
    expect(pruneRes.preset!.mods).toHaveLength(2)
    expect(pruneRes.preset!.mods).toContainEqual({ characterName: '安比', modName: 'B', enabled: true })

    // 真正删除目录后才应移除引用
    fs.rmSync(path.join(harness.modsDir, '安比', 'DISABLED_B'), { recursive: true, force: true })
    const afterDelete = await harness.presetEngine.pruneMissingRefs(GAME_ID, presetId)
    expect(afterDelete.removed).toBe(1)
    expect(afterDelete.preset!.mods).toEqual([{ characterName: '安比', modName: 'A', enabled: true }])
  })
})

describe('PresetEngine.deletePreset', () => {
  it('删除激活方案清空 activePresetId，删除非激活方案不影响激活状态，且不动磁盘', async () => {
    addMod(harness.modsDir, '安比', 'A', true)
    const first = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '第一套')
    const second = await harness.presetEngine.createPresetFromCurrent(GAME_ID, '第二套')

    expect(harness.presetEngine.deletePreset(GAME_ID, first.preset!.id)).toBe(true)
    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBe(second.preset!.id)
    expect(harness.presetEngine.deletePreset(GAME_ID, first.preset!.id)).toBe(false)
    expect(harness.presetEngine.deletePreset(GAME_ID, 'not-exists')).toBe(false)

    expect(harness.presetEngine.deletePreset(GAME_ID, second.preset!.id)).toBe(true)
    expect(harness.presetEngine.getActivePresetId(GAME_ID)).toBeNull()
    expect(harness.presetEngine.getGamePresets(GAME_ID)).toHaveLength(0)
    // 删除方案只动 presets.json，不允许触碰 Mod 目录
    expect(isModEnabled(harness.modsDir, '安比', 'A')).toBe(true)
  })
})

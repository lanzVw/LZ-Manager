import fs from 'fs'
import path from 'path'
import { ModEngine } from '../core/mod-engine'
import { resolvePathInsideRoot, toWinLongPath } from '../core/user-paths'
import type { ConfigStore } from '../core/config-store'
import type { PersistBridgeManager } from '../core/persist-bridge'
import type {
  CloudDisableModInput,
  CloudDisableModResult,
  CloudModDetails,
  CloudModOps
} from '../core/cloud-archive-service'

/**
 * CloudModOps 的主进程适配器。
 *
 * 为什么不能直接复用主进程单例：下面这些路径都以实例的 this.modFolderPath 做
 * resolveInsideModRoot，单例根随 applyActiveGame() 切换后会漂移（B3）：
 * - getModDetails 内部经 getMarketPreviews / detectBaseMod 做根守卫，根不对会静默丢图或 baseModInfo 恒 null；
 * - saveModMetadata 内部经 markCloudMetaDirtyIfTracked / setModAppearanceSection 做根守卫；
 * - getBaseModDisableGuard 直接按 this.modFolderPath 拼角色/Mod 路径。
 * 因此除 getModDetails 可以在按入参反推的根上临时建实例外，全部按任务绑定的根新建引擎。
 *
 * persistInfo 恒为 undefined：它依赖实例的 modFolderPath + envRoot，适配器不持有任务 envRoot；
 * CloudModDetails 类型本就不含该字段，云端归档也没有消费者（服务层判定基底另有 hasShaderCache
 * 直接 existsSync 兜底，见 cloud-archive-service 的 assertExistingModDir 调用方），故可接受。
 */

export interface CloudModOpsDeps {
  /** 只读取 exclusivityMode / persistBridgeEnabled / persistBridgeCacheSize */
  configStore: ConfigStore
  persistBridgeManager: PersistBridgeManager
}

const DISABLED_PREFIX = 'DISABLED_'

/** 与 mod-engine 的循环剥离口径一致，兼容历史上 DISABLED_DISABLED_ 半失败残留 */
function stripDisabledPrefix(name: string): string {
  let base = name
  while (base.startsWith(DISABLED_PREFIX)) {
    base = base.slice(DISABLED_PREFIX.length)
  }
  return base
}

/**
 * 按 Mods/<角色>/<Mod> 的固定布局从路径反推 modRoot。
 *
 * 只拒相对路径与原始 .. 段形态；modRoot 由路径自反推，因此随后的 resolvePathInsideRoot
 * 恒真，也不解析符号链接。路径在册性由调用方（服务层 assertExistingModDir，含 lstat +
 * 符号链接拒绝）自证——本适配器不得被新 IPC 直达面复用，否则会绕过服务层的存在性与软链校验。
 */
function resolveModTarget(modFullPath: unknown): { modRoot: string; modDir: string } | null {
  if (typeof modFullPath !== 'string' || !modFullPath || !path.isAbsolute(modFullPath)) return null
  if (modFullPath.split(/[\\/]+/).includes('..')) return null
  const resolved = path.resolve(modFullPath)
  if (!path.basename(resolved)) return null
  const modRoot = path.dirname(path.dirname(resolved))
  const guarded = resolvePathInsideRoot(modRoot, resolved)
  if (!guarded) return null
  return { modRoot, modDir: guarded }
}

export function createCloudModOps(deps: CloudModOpsDeps): CloudModOps {
  const readConfig = () => deps.configStore.getConfig()

  const createEngine = (modRoot: string): ModEngine =>
    new ModEngine(modRoot, readConfig().exclusivityMode ?? 'section')

  const applyPersistBridge = (engine: ModEngine, envRoot: string): void => {
    const config = readConfig()
    engine.setPersistBridge(
      deps.persistBridgeManager,
      envRoot,
      config.persistBridgeEnabled ?? true,
      config.persistBridgeCacheSize ?? 12
    )
  }

  return {
    // 单例根漂移时 detectBaseMod / getMarketPreviews 会因根守卫返回 null / 空，
    // 因此必须按入参反推 modRoot 新建实例，不能复用主进程单例。
    getModDetails(modFullPath: string): CloudModDetails | null {
      const target = resolveModTarget(modFullPath)
      if (!target) return null
      return createEngine(target.modRoot).getModDetails(target.modDir) as CloudModDetails | null
    },

    async disableMod(input: CloudDisableModInput): Promise<CloudDisableModResult> {
      const guarded = resolvePathInsideRoot(input.modRoot, input.modFullPath)
      if (!guarded) return { success: false, error: 'Mod 路径越界' }

      const engine = createEngine(input.modRoot)
      applyPersistBridge(engine, input.envRoot)

      const details = engine.getModDetails(guarded)
      if (!details) return { success: false, error: 'Mod 不存在' }
      if (!details.enabled) {
        // 服务层只要求“最终处于停用态”，已停用时不能为了统一路径再改一次目录
        return { success: true, newFullPath: guarded }
      }

      const toggled = await engine.toggleMod(
        details.characterName,
        stripDisabledPrefix(path.basename(guarded)),
        false
      )
      if (!toggled.success) return { success: false, error: toggled.error }

      const fallbackPath = path.join(
        path.dirname(guarded),
        `${DISABLED_PREFIX}${stripDisabledPrefix(path.basename(guarded))}`
      )
      const nextPath = resolvePathInsideRoot(input.modRoot, toggled.newFullPath || fallbackPath)
      if (!nextPath || !fs.existsSync(toWinLongPath(nextPath))) {
        return { success: false, error: toggled.error || '停用后目录不存在' }
      }
      return { success: true, newFullPath: nextPath }
    },

    saveModMetadata(modFullPath: string, metadata: Record<string, unknown>): boolean {
      const target = resolveModTarget(modFullPath)
      if (!target) return false
      // 内部会经 this.modFolderPath 做路径守卫，因此不能用可能与任务 modRoot 不一致的单例
      return createEngine(target.modRoot).saveModMetadata(target.modDir, metadata)
    },

    getBaseModDisableGuard(
      characterName: string,
      modRawName: string,
      modRoot: string
    ) {
      if (!modRoot) return null
      return createEngine(modRoot).getBaseModDisableGuard(characterName, modRawName)
    }
  }
}

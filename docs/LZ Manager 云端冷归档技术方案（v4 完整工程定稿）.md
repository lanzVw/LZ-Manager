# LZ Manager 云端冷归档技术方案（v4 完整工程定稿）

> **适用代码基线**：`lz-manager` v1.5.0（Electron `^44.5.1` / React `^19.3.0` / TypeScript `^7.0.2` / Vite `^8.3.2` / Vitest `^5.0.3` / `electron-builder` `^26.15.3`）  
> **目标**：为不常用 Mod 提供安全、可验证、可断电自愈的本地瘦身与 WebDAV 加密冷归档能力，严格兼容现有两级目录架构、预设引擎（`PresetEngine`）、存储体检（`ModStorageInspector`）、冲突检测、悬浮窗（Overlay）与 GameBanana 下载安全基建。

---

## 1. 架构定位与硬性不变量

### 1.1 核心定位

- **本地瘦身**：将已归档 Mod 的重资产（`.ib` / `.vb` / `.buf` / `.dds` / `.ini` 等）移出本地，仅保留极轻量的目录骨架与卡片展示资产，释放本地磁盘空间。
- **WebDAV 加密冷归档**：使用项目已打包的 `resources/binaries/7za.exe`（AES-256 + 文件头加密 `-mhe=on`）打包并上传至用户自备 WebDAV 后端，支持标准 WebDAV 与 OpenList/AList + 115 网盘两类链路模型。
- **按需一键恢复**：已归档 Mod 仍保留在角色列表与预设中，点击恢复后从云端拉取、SHA-256 校验、三道防线预检、解压并原子替换回本地目录，且保留归档期间用户在本地修改的标签/备注/封面。
- **换机索引重建**：新设备配置同一 WebDAV 与加密密码后，拉取远端 `manifest.json`，一键在本地创建 `DISABLED_<folderName>` 轻量骨架，不覆盖本地已有差异 Mod，按需恢复。

### 1.2 六条工程红线（不可违背的架构不变量）

1. **严格两级目录结构**：Mod 根目录固定为 `Mods/<characterName>/<folderName>`，`ModItem.id` 严格保持 `"${charName}::${rawName}"`（不含 `DISABLED_` 前缀）。任何临时目录（`.lz_cloud_tmp`、`.__lzt_stage_<shortId>`、`.__lzt_bak_<shortId>`）必须对 `ModEngine`、`ModStorageInspector`、`ConflictDetector` 完全不可见。
2. **完整保留卡片展示与元数据资产**：本地瘦身后必须严格保留（且不打包进 `.7z` 覆盖本地最新元数据）：
   - `mod.json`
   - `tags.json`（严格维持 `qaqm` 权威字段与 `lz` 镜像字段双写一致）
   - `.lz_images/` 目录（市场图集缓存）
   - `mod.json.coverImage` 指向的封面文件（相对路径解析后必须在 Mod 目录内）
   - 老 Mod 自动探测到的封面文件（如 `_cover.*`、`preview.*`、`cover.*`）
   - `preview.png.lz_bak`（若存在）
3. **云端路径唯一键锁定 `GameConfig.id`**：严禁使用游戏显示名或本地目录名作为云端路径键，必须严格使用 `config-store.ts` 规范化 ID：`zzz`、`endfield`、`wuwa`、`honkai-star-rail`、`genshin`。
4. **远端 `.7z` 严格不可变对象（Immutable Blob）**：每次真正产生新包体（首次归档或本地修改后的二次归档）必须签发全新 `archiveId`（UUID v4），绝不原地覆写既有 `blobs/<archiveId>.7z`，杜绝半写损坏、网盘/CDN 缓存撕裂与并发读取错乱。
5. **写入顺序铁律（先上传验真 → 再本地瘦身 → 最后提交云端清单）**：绝不在确认远端 `blobs/<archiveId>.7z` 完整可读前删改本地原目录；所有本地目录切换必须走 WAL + NTFS 同级兄弟目录原子交换。
6. **复用安全基建与构建白名单**：
   - 7za 路径解析、压缩包静态预检、解压后符号链接复查必须复用 `src/core/gamebanana-service.ts` 中的 `resolve7zaPath()`、`inspectArchiveSecurity()`、`assertNoLinksInDir()`（抽离至 `src/core/archive-security.ts` 供两侧共用）。
   - 所有来自渲染进程的 `modFullPath` / `modId` 参数必须经 `modEngine.resolvePathInsideModRoot()` 校验。
   - 若新增任何 Node 内置模块子路径（如 `fs/promises`、`stream/promises`、`timers/promises` 等），必须登记至 `vite.config.main.ts` 的 `rollupOptions.external`，防止 rolldown 生成损坏的 `__vite-browser-external` shim（当前已包含 `fs/promises`、`stream/promises`、`buffer` 等）。

### 1.3 两类后端链路模型对比

| 维度 | `standard_webdav`（标准 WebDAV：Nginx / Nextcloud / 坚果云等） | `openlist_115`（本地/内网 OpenList/AList 挂载 115 网盘） |
| :--- | :--- | :--- |
| **网络流向** | 客户端直连远端 WebDAV，受外网上传/下载带宽直接约束 | 客户端 → 本地/内网 OpenList（极快）→ 后台转存 115（收尾等待响应极长） |
| **限速与游戏暂停** | 默认 `uploadLimitKBps = 2048`（可调，`0` 不限速）；开启 `pauseWhenGameRunning` 防抢占带宽 | 默认 `uploadLimitKBps = 0`；开启 `pauseWhenGameRunning` 暂停新任务与活跃流，避免 OpenList 后台上传抢带宽 |
| **动态收尾超时 (`finalizeTimeoutMs`)** | 固定常规响应超时 `120_000` ms（2 分钟） | 请求体发送完毕后等待 HTTP 响应的超时动态计算：`Math.min(3_600_000, Math.max(600_000, Math.ceil(bytes / (1.5 * 1024 * 1024)) * 1000))`（10 分钟 ~ 60 分钟） |
| **异源 302 重定向策略** | 允许跟随最多 3 跳，但跨不同 Origin（`protocol + host + port`）时**严格剥离 `Authorization` 请求头** | **严格拦截异源 302**（115 直链带防盗链与 Referer 校验且易泄露凭据），返回错误码 `CLOUD_CROSS_ORIGIN_REDIRECT` 并提示用户在 OpenList 开启代理/中转 |
| **代理策略** | 走 Electron `net.fetch`（遵循系统/应用代理） | 目标主机为 `127.0.0.1`、`localhost`、`::1` 时**强制直连（绕过系统代理）**，使用 `node:http` / `node:https` 直连或 `session` 旁路，避免本地回环被代理拦截 |

---

## 2. 模块布局与本地存储路径

### 2.1 新增与抽离模块清单

| 模块路径 | 职责边界 |
| :--- | :--- |
| `src/core/archive-security.ts` | 从 `gamebanana-service.ts` 抽离并导出 `resolve7zaPath()`、`inspectArchiveSecurity()`、`assertNoLinksInDir()`，补充 4KB 簇对齐占盘估算、文件数与目录深度上限校验 |
| `src/core/types.ts` | 新增第 3 节全部云归档类型定义，并扩展 `AppConfig`、`ModItem`、`ModDetailedInfo`、`ToggleModResult`、`ModStorageEntry`、`ModStorageReport`、`PresetPlan`、`PresetApplyResult` |
| `src/core/user-paths.ts` | 统一新增云归档凭据、清单缓存、队列持久化、WAL 目录、大包临时工作目录的路径解析函数 |
| `src/core/cloud-webdav.ts` | WebDAV 协议客户端：RFC 3986 分段编码、XML `<href>` 归一化、6 步连通性探针、流式限速上传/下载、异源 302 策略、`manifestMutex` 与 `manifest.json` 零蒸发读写 |
| `src/core/cloud-archive-7z.ts` | 7za 加密打包/解压封装：`-sccUTF-8`、`shell: false`、退出码严格判 0、白名单保留与持久化备份包含、内容指纹计算、TOCTOU 二次快照复核、密码校验与 `-p***` 脱敏 |
| `src/core/cloud-wal.ts` | WAL 事务持久化（`.tmp` + `fsync` + `rename`）、NTFS 同级兄弟目录原子交换、Windows 240 字符长路径 `\\?\` 适配、5 次指数退避锁重试、4 种崩溃态启动自愈 |
| `src/core/cloud-archive-service.ts` | 业务编排与单飞队列调度：归档、秒归档、二次归档、恢复、换机重建、远端删除、脏元数据同步、进度节流广播（200ms） |
| `src/main/cloud-secret-store.ts` | 基于 Electron `safeStorage` 的凭据加密读写（`cloud-secrets.bin`），仅向渲染层暴露布尔状态 |
| `src/main/cloud-game-watcher.ts` | 独立游戏进程监测器：仅在有活跃队列且启用暂停时每 5 秒轮询 `gameLauncher.isGameRunning()`，退出连续 2 次（10 秒）防抖恢复 |

### 2.2 本地路径扩展（`src/core/user-paths.ts`）

在 `src/core/user-paths.ts` 中基于现有 `getLzUserDataDir()` 与 `getLocalAppDataBaseDir()` 扩展以下导出函数（不回退写入旧 `QAQManager` 目录）：

```ts
export function getCloudSecretsPath(): string {
  // %APPDATA%\LZ Manager\cloud-secrets.bin
  return path.join(getLzUserDataDir(), 'cloud-secrets.bin')
}

export function getCloudCacheDir(gameId: string): string {
  // %APPDATA%\LZ Manager\cloud-cache\<gameId>
  return path.join(getLzUserDataDir(), 'cloud-cache', gameId)
}

export function getCloudManifestCachePath(gameId: string): string {
  return path.join(getCloudCacheDir(gameId), 'manifest.json')
}

export function getCloudQueuePath(gameId: string): string {
  return path.join(getCloudCacheDir(gameId), 'queue.json')
}

export function getCloudWalDir(): string {
  // %APPDATA%\LZ Manager\cloud-wal\tx-<txId>.json
  return path.join(getLzUserDataDir(), 'cloud-wal')
}

export function resolveCloudTempRoot(modRoot?: string): string {
  // 优先同卷 <modRoot>\.lz_cloud_tmp（避免跨盘符复制），不可写时回退 LocalAppData
  if (modRoot) {
    const candidate = path.join(path.resolve(modRoot), '.lz_cloud_tmp')
    try {
      fs.mkdirSync(candidate, { recursive: true })
      fs.accessSync(candidate, fs.constants.W_OK)
      return candidate
    } catch {
      // fallback below
    }
  }
  const fallback = path.join(getLocalAppDataBaseDir(), LZ_APP_DATA_DIR_NAME, 'cache', 'cloud_tmp')
  fs.mkdirSync(fallback, { recursive: true })
  return fallback
}
```

---

## 3. 完整数据模型与持久化契约（`src/core/types.ts`）

### 3.1 应用配置与默认值（`CloudArchiveConfig`）

挂接在 `AppConfig.cloudArchive?: CloudArchiveConfig`，并**必须**注册进 `src/main/index.ts` 的 `APP_CONFIG_KEYS` 白名单：

```ts
export type CloudBackendProfile = 'standard_webdav' | 'openlist_115'

export interface CloudArchiveConfig {
  enabled: boolean
  backendProfile: CloudBackendProfile
  webdavUrl: string              // 如 [https://dav.example.com/dav](https://dav.example.com/dav) 或 [http://127.0.0.1:5244/dav](http://127.0.0.1:5244/dav)
  remoteBasePath: string         // 规范化为以 / 开头、不以 / 结尾，如 /LZManagerArchive
  username: string
  deviceId: string               // 首次启用时通过 crypto.randomUUID() 生成并持久化
  uploadLimitKBps: number        // 0 = 不限速；默认 standard_webdav=2048, openlist_115=0
  pauseWhenGameRunning: boolean  // 默认 true
  autoSyncMetaOnChange: boolean  // 默认 true（节流 10s 批量同步 metaDirty）
  compressionLevel: 0 | 1 | 3    // 默认 0（Mod 贴图/模型多为不可压缩二进制，0 级极速且省 CPU）
}

export function createDefaultCloudArchiveConfig(deviceId: string): CloudArchiveConfig {
  return {
    enabled: false,
    backendProfile: 'standard_webdav',
    webdavUrl: '',
    remoteBasePath: '/LZManagerArchive',
    username: '',
    deviceId,
    uploadLimitKBps: 2048,
    pauseWhenGameRunning: true,
    autoSyncMetaOnChange: true,
    compressionLevel: 0
  }
}

export interface CloudSecretStatus {
  hasWebdavPassword: boolean
  hasArchivePassword: boolean
  safeStorageAvailable: boolean
}
```

### 3.2 本地 Mod 元数据与 `ModItem` 投影

写入 `<modDir>/mod.json` 的 `cloudArchive` 字段（**严禁存储 `passwordKeyHint` 或任何密码派生信息**）：

```ts
export type ModCloudStatus = 'archived' | 'local_synced'

export interface ModCloudArchiveMeta {
  schemaVersion: 1
  status: ModCloudStatus         // 'archived'=仅留轻量骨架; 'local_synced'=本地完整且云端已有对应归档
  archiveId: string              // 对应远端 blobs/<archiveId>.7z
  archiveSha256: string          // 加密 .7z 包体的 SHA-256 十六进制（小写 64 字符）
  archiveSize: number            // 加密 .7z 字节数
  unpackedSize: number           // 归档资产原始总字节数（不含瘦身保留白名单文件）
  unpackedFileCount: number      // 归档资产文件总数
  contentFingerprint: string     // SHA-256(排序后的 "<relPath>\0<size>\0<mtimeMs>\n")
  archivedAt: string             // ISO 8601
  metaUpdatedAt: string          // ISO 8601，最近一次本地标签/名称/封面/备注修改时间
  metaDirty?: boolean            // 本地元数据改动未同步至远端 manifest 时置 true
}
```

`ModItem`（`src/core/types.ts`）新增投影字段：

```ts
export interface ModItem {
  // ... 既有字段保持不变
  cloudStatus?: ModCloudStatus
  cloudArchivedSize?: number     // 优先展示 unpackedSize（已释放/可释放空间）
  cloudArchiveId?: string
}
```

### 3.3 远端 WebDAV 目录布局与 `CloudManifestV1`

```text
<remoteBasePath>/
  <gameId>/                         # zzz | endfield | wuwa | honkai-star-rail | genshin
    manifest.json                   # 主清单
    manifest.prev.json              # 上一版容灾备份清单
    blobs/
      <archiveId>.7z                # 严格不可变加密归档包
```

```ts
export interface CloudManifestEntry {
  modKey: string                 // "${characterName}::${folderName}"（不含 DISABLED_ 前缀）
  characterName: string
  folderName: string             // 逻辑目录名（不含 DISABLED_ 前缀）
  displayName: string
  archiveId: string
  archiveSha256: string
  archiveSize: number
  unpackedSize: number
  unpackedFileCount: number
  contentFingerprint: string
  archivedAt: string
  metaUpdatedAt: string
  metaSnapshot: {
    author?: string
    version?: string
    description?: string
    sourceUrl?: string
    modId?: number
    appearanceSectionId?: string
    tags?: string[]
    coverFileName?: string
  }
  deleted?: boolean              // 软删除墓碑，三路合并时防止旧设备复活已删条目
  deletedAt?: string
}

export interface CloudManifestV1 {
  schemaVersion: 1
  gameId: string
  revision: number               // 单调递增版本号
  updatedAt: string
  writerDeviceId: string
  entries: Record<string, CloudManifestEntry> // key = modKey
}
```

### 3.4 任务队列、WAL 事务与统一错误码

```ts
export type CloudTaskType = 'archive' | 'restore' | 'delete_remote'

export type CloudTaskPhase =
  | 'queued'
  | 'paused_by_game'
  | 'preflight'
  | 'packing'
  | 'uploading'
  | 'finalizing'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'swapping'
  | 'committing_manifest'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface CloudTaskState {
  taskId: string
  gameId: string
  modId: string                  // "${characterName}::${rawName}"
  modName: string
  characterName: string
  type: CloudTaskType
  phase: CloudTaskPhase
  percent: number                // 0 ~ 100
  bytesTransferred: number
  totalBytes: number
  speedBps: number
  instantArchive?: boolean       // 秒归档命中标记
  errorCode?: CloudErrorCode
  errorMessage?: string
  createdAt: string
  updatedAt: string
}

export type WalPhase =
  | 'preparing'
  | 'uploading'
  | 'staging'
  | 'swapping'
  | 'swapped'
  | 'needs_manual_recovery'

export interface WalTransaction {
  schemaVersion: 1
  txId: string
  type: 'archive' | 'restore'
  phase: WalPhase
  gameId: string
  modKey: string
  modDir: string                 // 目标 Mod 目录绝对路径
  stageDir: string               // 同级兄弟目录 <charDir>/__lzt_stage_<shortId>（以 . 开头）
  backupDir: string              // 同级兄弟目录 <charDir>/.__lzt_bak_<shortId>
  tempArchivePath?: string       // 临时 .7z 路径
  archiveId: string
  archiveSha256: string
  archiveSize: number
  unpackedSize: number
  unpackedFileCount: number
  contentFingerprint: string
  manifestCommitted: boolean
  lastError?: string
  createdAt: string
  updatedAt: string
}

export interface WalRecoveryItem {
  txId: string
  gameId: string
  modKey: string
  modDir: string
  backupDir: string
  type: 'archive' | 'restore'
  lastError: string
  createdAt: string
}

export type CloudErrorCode =
  | 'CLOUD_NOT_CONFIGURED'
  | 'CLOUD_SECRETS_MISSING'
  | 'CLOUD_SAFE_STORAGE_UNAVAILABLE'
  | 'CLOUD_FIX_RUNNING_CONFLICT'
  | 'CLOUD_MOD_BUSY'
  | 'CLOUD_GAME_RUNNING'
  | 'CLOUD_INVALID_PATH'
  | 'CLOUD_DISK_SPACE_INSUFFICIENT'
  | 'CLOUD_TOCTOU_MODIFIED'
  | 'CLOUD_7ZA_FAILED'
  | 'CLOUD_ARCHIVE_SECURITY_REJECTED'
  | 'CLOUD_SHA256_MISMATCH'
  | 'CLOUD_WEBDAV_AUTH_FAILED'
  | 'CLOUD_WEBDAV_HTTP_ERROR'
  | 'CLOUD_CROSS_ORIGIN_REDIRECT'
  | 'CLOUD_MANIFEST_CORRUPTED'
  | 'CLOUD_FS_LOCKED'
  | 'CLOUD_MANUAL_RECOVERY_REQUIRED'
  | 'MOD_CLOUD_ARCHIVED'
```

---

## 4. 核心引擎与防丢数据协议

### 4.1 WebDAV 客户端与 `manifest.json` 零蒸发协议（`src/core/cloud-webdav.ts`）

#### 4.1.1 RFC 3986 分段编码与 XML `<href>` 归一化

```ts
export function encodeWebDavSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  )
}

export function buildWebDavUrl(baseUrl: string, ...relSegments: string[]): string {
  const u = new URL(baseUrl)
  const baseParts = u.pathname.split('/').filter(Boolean)
  const extraParts = relSegments
    .flatMap((s) => s.split('/'))
    .filter(Boolean)
    .map(encodeWebDavSegment)
  u.pathname = '/' + [...baseParts, ...extraParts].join('/')
  return u.toString()
}

export function normalizeHrefPath(href: string): string {
  const pathOnly = href.startsWith('http://') || href.startsWith('https://')
    ? new URL(href).pathname
    : href
  return decodeURIComponent(pathOnly).replace(/\/+$/, '') || '/'
}
```

#### 4.1.2 6 步连通性与能力探针（`cloud:testConnection`）

按顺序执行并记录每步耗时与状态：
1. **URL 与代理策略校验**：验证 `http:`/`https:` 协议；若主机为 `127.0.0.1`/`localhost`/`::1` 标记 `directLoopback = true`（强制绕过代理）。
2. **目录检查与初始化**：`PROPFIND`（`Depth: 0`）检测 `<remoteBasePath>`；若返回 `404`，按层级依次 `MKCOL` 创建目录树。
3. **写权限探测**：`PUT` 写入 `<remoteBasePath>/.lz_probe_<uuid>.tmp`（体内容 `LZ_PROBE_V4`）。
4. **原子重命名探测**：`MOVE`（Header `Destination: <encodedMovedUrl>`, `Overwrite: T`）移动至 `.lz_probe_<uuid>.moved`，成功则 `supportsMove = true`，失败则 `supportsMove = false`（不阻断整体成功）。
5. **Range 下载探测**：对探针文件发起 `GET`（Header `Range: bytes=0-3`），返回 `206` 且内容为 `LZ_P` 则 `supportsRange = true`。
6. **清理探针**：`DELETE` 删除探针文件（忽略 `404`），返回 `{ ok, latencyMs, supportsMove, supportsRange, steps }`。

#### 4.1.3 `manifest.json` 并发互斥与三路合并伪代码

```ts
// 进程内单飞互斥锁：同一 gameId 的清单写操作严格串行
async function commitManifestAtomic(
  gameId: string,
  mutator: (draft: CloudManifestV1) => void
): Promise<CloudManifestV1> {
  return manifestMutex.runExclusive(gameId, async () => {
    // 1. 先读远端最新清单（主清单损坏/缺失时自动回退 manifest.prev.json）
    const { manifest: remote, rawText: prevRaw } = await readRemoteManifestWithFallback(gameId)

    // 2. 克隆并应用本次变更
    const localNext = structuredClone(remote)
    mutator(localNext)

    // 3. 条目级三路合并（保护其他设备并发写入，按最新时间戳决策）
    const merged: CloudManifestV1 = {
      schemaVersion: 1,
      gameId,
      revision: Math.max(remote.revision, localNext.revision) + 1,
      updatedAt: new Date().toISOString(),
      writerDeviceId: config.deviceId,
      entries: mergeEntries(remote.entries, localNext.entries)
    }

    const payload = JSON.stringify(merged, null, 2)

    // 4. 按后端能力执行零蒸发写入
    if (capabilities.supportsMove) {
      const tmpPath = `${gameId}/manifest.tmp.${crypto.randomUUID().slice(0, 8)}.json`
      await webdavPut(tmpPath, payload, 'application/json; charset=utf-8')
      await webdavMove(tmpPath, `${gameId}/manifest.json`, { overwrite: true })
      // 异步备份上一版，不阻断主流程
      if (prevRaw) {
        void webdavPut(`${gameId}/manifest.prev.json`, prevRaw, 'application/json; charset=utf-8').catch(() => {})
      }
    } else {
      // 不支持 MOVE：先写备份清单确认 2xx，再覆盖主清单
      if (prevRaw) {
        await webdavPut(`${gameId}/manifest.prev.json`, prevRaw, 'application/json; charset=utf-8')
      }
      await webdavPut(`${gameId}/manifest.json`, payload, 'application/json; charset=utf-8')
    }

    // 5. 同步更新本地缓存镜像
    await atomicWriteJson(getCloudManifestCachePath(gameId), merged)
    return merged
  })
}

function mergeEntries(
  remote: Record<string, CloudManifestEntry>,
  incoming: Record<string, CloudManifestEntry>
): Record<string, CloudManifestEntry> {
  const result: Record<string, CloudManifestEntry> = { ...remote }
  for (const [modKey, next] of Object.entries(incoming)) {
    const prev = result[modKey]
    if (!prev) {
      result[modKey] = next
      continue
    }
    const prevTs = Math.max(
      Date.parse(prev.metaUpdatedAt || '0'),
      Date.parse(prev.archivedAt || '0'),
      Date.parse(prev.deletedAt || '0')
    )
    const nextTs = Math.max(
      Date.parse(next.metaUpdatedAt || '0'),
      Date.parse(next.archivedAt || '0'),
      Date.parse(next.deletedAt || '0')
    )
    result[modKey] = nextTs >= prevTs ? next : prev
  }
  return result
}
```

---

### 4.2 7za 加密打包与安全预检（`src/core/cloud-archive-7z.ts`）

#### 4.2.1 瘦身保留清单（本地保留，不打包进 `.7z`）

收集 `preserveRelPaths: Set<string>` 时必须覆盖：
1. `mod.json`
2. `tags.json`
3. `.lz_images`（整目录及内部全部文件）
4. `mod.json.coverImage` 指向的相对路径（经 `path.relative(modDir, resolved)` 校验在 `modDir` 内）
5. 老 Mod 自动探测的封面文件（复用 `mod-engine.ts` 的封面探测规则，如 `_cover.*`、`preview.*`、`cover.*`）
6. `preview.png.lz_bak`（若存在）

**明确包含进 `.7z` 归档包的文件**：除上述保留清单之外的所有文件，包括 `.qaqm-persistbak`、`.lz-persistbak`、`.qaqm-inibak-*`、子目录内的所有 `.ini`/`.dds`/`.ib`/`.vb`/`.buf`/`.hlsl` 等，确保用户持久化参数与修复备份零丢失。

#### 4.2.2 精确的 `7za` 命令参数模板

严禁拼接字符串，全程 `spawn(resolve7zaPath(), args, { cwd, shell: false, windowsHide: true })`：

1. **加密打包（`a`）**：
   - 将所有待打包的相对路径写入临时列表文件 `listfile.txt`（UTF-8 无 BOM，每行一个相对路径），避免排除通配符误伤或命令行长度溢出：
   ```ts
   const args = [
     'a',
     '-t7z',
     `-mx=${compressionLevel}`, // 0 | 1 | 3
     '-mhe=on',                 // 加密文件名头
     '-sccUTF-8',               // 强制控制台与 listfile 使用 UTF-8
     '-scsUTF-8',
     '-y',
     `-p${archivePassword}`,    // 日志层必须替换为 -p***
     tempArchivePath,
     `@${listFilePath}`
   ]
   ```
   - **退出码铁律**：仅 `exitCode === 0` 视为成功；`exitCode === 1`（警告，如文件被占用跳过）直接判 `CLOUD_7ZA_FAILED`，中止归档。

2. **静态安全预检（`l -slt`）**：
   ```ts
   const args = [
     'l',
     '-slt',
     '-sccUTF-8',
     '-y',
     `-p${archivePassword}`,
     tempArchivePath
   ]
   ```
   解析输出后执行 **第一道防线**：
   - 复用 `inspectArchiveSecurity()` 拦截 `..` 路径穿越、盘符/UNC 绝对路径、非法符号链接属性。
   - `entryCount <= 15_000`
   - `maxDepth <= 12`
   - 4KB 簇对齐占盘估算：`allocatedBytes += Math.ceil(fileSize / 4096) * 4096`，确认 `allocatedBytes <= freeDiskBytes * 0.85` 且未触发解压炸弹阈值。

3. **沙箱解压（`x`）**：
   ```ts
   const args = [
     'x',
     '-sccUTF-8',
     '-y',
     `-p${archivePassword}`,
     `-o${stageDir}`,
     tempArchivePath
   ]
   ```
   - **第二道防线**：仅解压至同卷兄弟临时目录 `.__lzt_stage_<shortId>`。
   - **第三道防线**：解压完成后立即调用 `assertNoLinksInDir(stageDir)` 二次复查目录树，确认无任何符号链接/Junction。

#### 4.2.3 密码校验、脱敏与 TOCTOU 二次快照

- **密码校验**：必须满足 `password.length > 0 && !/[\r\n\0]/.test(password)`。
- **日志脱敏**：封装 `sanitize7zArgs(args)` 与 `redactSecretError(msg, secrets)`，在任何日志、WAL、IPC 错误返回前将 `-p...` 替换为 `-p***`。
- **TOCTOU 二次快照复核**：
  - 打包前扫描待打包文件生成快照 `S1`（按相对路径字典序排序，记录 `relPath + size + Math.trunc(mtimeMs)` 并计算 SHA-256 作为 `contentFingerprint`）。
  - 7za 打包退出 `0` 后立即重新生成快照 `S2`。
  - 若 `S1 !== S2`，说明打包期间目录被游戏/用户/修复器改动，立即删除临时 `.7z` 并返回 `CLOUD_TOCTOU_MODIFIED`。

---

### 4.3 WAL 原子持久化与 NTFS 原子交换（`src/core/cloud-wal.ts`）

#### 4.3.1 长路径适配与锁重试原语

```ts
export function toWinLongPath(p: string): string {
  const abs = path.resolve(p)
  if (process.platform !== 'win32') return abs
  if (abs.startsWith('\\\\?\\')) return abs
  if (abs.length < 240) return abs // 与 mod-storage-inspector.ts LONG_PATH_WARNING_THRESHOLD 对齐
  if (abs.startsWith('\\\\')) return `\\\\?\\UNC\\${abs.slice(2)}`
  return `\\\\?\\${abs}`
}

const RETRY_DELAYS_MS = [200, 400, 800, 1600, 3200]
const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

export async function renameWithRetry(src: string, dest: string): Promise<void> {
  const from = toWinLongPath(src)
  const to = toWinLongPath(dest)
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      await fs.promises.rename(from, to)
      return
    } catch (err: any) {
      if (!RETRYABLE_CODES.has(err?.code) || attempt === RETRY_DELAYS_MS.length) {
        throw err
      }
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]))
    }
  }
}
```

#### 4.3.2 NTFS 同级兄弟目录原子交换伪代码

```ts
async function atomicSwapModDir(tx: WalTransaction): Promise<void> {
  // 1. WAL 推进至 swapping 并 fsync 落盘
  tx.phase = 'swapping'
  await writeWalAtomic(tx)

  // 2. 移走原目录至同级备份兄弟目录 .__lzt_bak_<shortId>
  await renameWithRetry(tx.modDir, tx.backupDir)

  // 3. 将已备妥的 .__lzt_stage_<shortId> 原子重命名为原目录名
  try {
    await renameWithRetry(tx.stageDir, tx.modDir)
  } catch (swapErr: any) {
    // 尝试自动回滚原目录
    try {
      await renameWithRetry(tx.backupDir, tx.modDir)
      await fs.promises.rm(toWinLongPath(tx.stageDir), { recursive: true, force: true }).catch(() => {})
      await deleteWal(tx.txId)
      throw swapErr
    } catch (rollbackErr: any) {
      // 回滚失败：严禁删除 backupDir！进入人工恢复态
      tx.phase = 'needs_manual_recovery'
      tx.lastError = `交换失败(${swapErr?.code || swapErr?.message})且回滚失败(${rollbackErr?.code || rollbackErr?.message})`
      await writeWalAtomic(tx)
      throw Object.assign(new Error(tx.lastError), { code: 'CLOUD_MANUAL_RECOVERY_REQUIRED' })
    }
  }

  // 4. 新目录已就位，落盘 swapped
  tx.phase = 'swapped'
  await writeWalAtomic(tx)
}
```

#### 4.3.3 启动崩溃自愈状态机（4 种崩溃态全覆盖）

应用启动后由 `main/index.ts` 调用 `cloudArchiveService.recoverPendingTransactions()`，扫描 `%APPDATA%\LZ Manager\cloud-wal\tx-*.json`：

| 崩溃阶段 (`tx.phase`) | 磁盘现场特征 | 启动自愈动作 |
| :--- | :--- | :--- |
| **`preparing` / `uploading` / `staging`** | 原 `modDir` 完整无损；可能残留临时 `.7z` 或 `stageDir` | 删除 `tempArchivePath` 与 `stageDir`，删除 WAL；原 Mod 不受任何影响 |
| **`swapping`** | `modDir` 不存在，`backupDir` 存在，`stageDir` 存在 | 优先 `renameWithRetry(backupDir, modDir)` 恢复原状；成功后删除 `stageDir` 与 WAL；若恢复失败转入 `needs_manual_recovery` |
| **`swapped`** | `modDir` 已是目标态，`backupDir` 可能残留，`manifestCommitted` 可能为 `false` | 若 `type === 'archive'` 且 `!manifestCommitted`，先 `HEAD` 确认远端 blob 存在并幂等补提交 `manifest.json`；随后安全清理 `backupDir` 与 `tempArchivePath`，关闭 WAL |
| **`needs_manual_recovery`** | 原目录与备份目录处于锁定异常态 | **绝不删除 `backupDir`**；保留 WAL 并通过 `cloud:stateChanged` 通知前端展示人工恢复横幅（提供“重试自动恢复”和“打开目录”按钮） |

---

### 4.4 归档 / 秒归档 / 二次归档 / 恢复 / 换机重建主流程

#### 4.4.1 5 项前置守卫（所有任务入口强制校验）

1. **互斥锁校验**：检查主进程 `isFixRunning`（修复/备份互斥）与同 `modKey` 单飞锁，冲突则返回 `CLOUD_FIX_RUNNING_CONFLICT` / `CLOUD_MOD_BUSY`。
2. **游戏运行态检查**：若 `pauseWhenGameRunning === true` 且目标游戏正在运行，任务以 `paused_by_game` 入队等待，不执行磁盘读写与上传。
3. **路径越界校验**：通过 `modEngine.resolvePathInsideModRoot(modDir)` 校验且 `lstat` 确认非符号链接。
4. **磁盘剩余空间预检**（`fs.promises.statfs`）：
   - 归档：`freeBytes >= unpackedSize * 1.1`
   - 恢复：`freeBytes >= archiveSize + unpackedSize * 1.2`
   - 不足直接返回 `CLOUD_DISK_SPACE_INSUFFICIENT`。
5. **凭据就绪校验**：确认 `cloud-secret-store` 中 WebDAV 密码与 7z 密码均已配置。

#### 4.4.2 归档 / 秒归档 / 二次归档流转

1. 计算当前业务文件快照 `S1` 与 `contentFingerprint`。
2. **秒归档判定**（非 `forceReupload` 且本地 `mod.json.cloudArchive?.status === 'local_synced'`）：
   - 若 `contentFingerprint === cloudArchive.contentFingerprint`，向远端发起 `HEAD blobs/<archiveId>.7z` 校验 `200 OK` 且 `Content-Length === cloudArchive.archiveSize`。
   - 命中则跳过打包与上传，直接进入步骤 5（构造瘦身骨架 → WAL 原子交换 → 提交清单）。
3. **新包/二次归档**：
   - 签发全新 `archiveId = crypto.randomUUID()`（绝不覆写旧 blob）。
   - 执行 7za 加密打包 → 二次快照 `S2` TOCTOU 复核 → 计算 `.7z` 的 `archiveSha256` 与 `archiveSize`。
4. **上传与远端验真**：
   - 流式限速 `PUT` 至 `<gameId>/blobs/<archiveId>.7z`（`openlist_115` 启用动态 `finalizeTimeoutMs`）。
   - 上传完成后发起 `HEAD` 校验远端存在且 `Content-Length === archiveSize`。
5. **本地瘦身原子交换**：
   - 在同级目录创建 `.__lzt_stage_<shortId>`，复制全部白名单保留文件（`mod.json`、`tags.json`、`.lz_images/`、封面、`preview.png.lz_bak`），并在新 `mod.json` 中写入 `cloudArchive`（`status: 'archived'`, `metaDirty: false`）。
   - 若 Mod 当前处于启用态，瘦身骨架目录自动切为 `DISABLED_<folderName>`（避免游戏加载空骨架）。
   - 执行 `atomicSwapModDir(tx)`。
6. **提交清单与清理**：
   - 调用 `commitManifestAtomic()` 写入远端 `manifest.json`，标记 `tx.manifestCommitted = true`，清理 `backupDir` 与临时 `.7z`，删除 WAL。
   - 若为二次归档且存在旧 `oldArchiveId`，异步 `DELETE blobs/<oldArchiveId>.7z`（失败仅记日志，不影响主流程）。

#### 4.4.3 一键恢复与本地元数据优先合并

1. 从本地 `mod.json.cloudArchive`（或缓存清单）读取 `archiveId`、`archiveSha256`、`archiveSize`、`unpackedSize`。
2. 5 项前置守卫通过后，流式下载 `blobs/<archiveId>.7z` 至 `tempArchivePath`，同步计算 SHA-256；若与 `archiveSha256` 不一致，立即删除临时包返回 `CLOUD_SHA256_MISMATCH`。
3. 执行三道安全防线（`7za l -slt` 静态预检 → 解压至 `.__lzt_stage_<shortId>` → `assertNoLinksInDir(stageDir)`）。
4. **本地用户数据优先合并**：
   - 将当前本地骨架目录中的 `mod.json`、`tags.json`、`.lz_images/`、封面文件、`preview.png.lz_bak` 优先复制覆盖到 `stageDir`（确保归档后用户在本地改过的标签、备注、封面不被覆盖）。
   - 更新 `stageDir/mod.json` 中 `cloudArchive.status = 'local_synced'`。
5. 执行 `atomicSwapModDir(tx)`，清理 `backupDir` 与临时包，删除 WAL，广播 `cloud:stateChanged` 至主窗口与悬浮窗。

#### 4.4.4 换机索引重建与冲突保护（`cloud:pullManifest`）

1. 拉取远端 `manifest.json`（容灾回退 `manifest.prev.json`）。
2. 遍历所有 `deleted !== true` 的条目：
   - 检查本地 `<modRoot>/<characterName>/<folderName>` 与 `DISABLED_<folderName>`：
     - **本地不存在**且 `createSkeletons === true`：创建 `DISABLED_<folderName>`，写入 `mod.json`（含 `cloudArchive.status = 'archived'` 与 `metaSnapshot`）及 `tags.json`（同时写入 `qaqm` 与 `lz` 字段），计入 `added`。
     - **本地已存在**：绝不覆盖或清空本地目录；计算本地内容指纹：
       - 指纹一致 → 静默写入 `cloudArchive.status = 'local_synced'`，计入 `linked`。
       - 指纹不一致 → 不改动磁盘，将条目推入 `conflicts[]` 返回前端由用户决策。

---

### 4.5 后台调度与游戏运行态监测（`src/main/cloud-game-watcher.ts`）

- **严禁复用 `GameFocusService`**：`GameFocusService` 仅监听前台窗口焦点且缺失 Helper 时回退 `isGame: true`，不能代表进程存活。
- **实现规则**：
  - 仅当队列非空且 `config.cloudArchive.pauseWhenGameRunning === true` 时启动 5 秒轮询定时器，调用 `gameLauncher.isGameRunning(activeGame.gameExeName)`。
  - 检测到 `true`：立即将队列置为 `pausedByGame = true`，中止/挂起当前上传流（已上传部分不提交清单，恢复后重传）。
  - 检测到 `false`：计数器 `consecutiveNotRunning++`，仅当连续 2 次（累计 10 秒）均为 `false` 时才重置 `pausedByGame = false` 并恢复队列调度，防止启动器切进程抖动。
  - 队列清空后自动 `clearInterval` 释放定时器。

---

## 5. 现有 7 大子系统的精确代码级改造清单

| # | 文件路径与精确符号锚点 | 现状问题 | 精确改造方案 |
| :--- | :--- | :--- | :--- |
| **1** | `src/core/mod-storage-inspector.ts`<br>· `readModMeta()` (L292)<br>· `inspectAll()` (L172)<br>· `ModStorageEntry` / `ModStorageReport` (`types.ts`) | 第 172 行 `emptyShell: stats.iniCount === 0 && !isBaseMod` 会把已归档轻量骨架误判为“空壳垃圾” | (a) `readModMeta()` 额外读取 `cloudArchived: parsed?.cloudArchive?.status === 'archived'` 与 `cloudArchivedSize`；<br>(b) 第 172 行改为 `emptyShell: stats.iniCount === 0 && !isBaseMod && !meta.cloudArchived`；<br>(c) `ModStorageEntry` 新增 `cloudArchived?: boolean`，`ModStorageReport` 新增 `cloudArchivedCount` 与 `cloudSavedBytes` 统计 |
| **2** | `src/core/mod-engine.ts`<br>· `scanMods()`<br>· `toggleMod()` / `applyPresetMods()`<br>· `resolvePathInsideModRoot()`<br>· 元数据/标签/封面/重命名写入方法 | (a) 扫描器可能扫入临时目录；(b) 允许直接启用已归档 Mod（游戏加载空目录）；(c) 修改标签/备注/封面未标脏 | (a) 扫描角色与 Mod 目录时忽略 `.lz_cloud_tmp` 及以 `.__lzt_` 开头的目录；<br>(b) 读取 `mod.json.cloudArchive` 投影到 `ModItem.cloudStatus` / `cloudArchivedSize` / `cloudArchiveId`；<br>(c) `toggleMod()` 启用分支拦截 `cloudStatus === 'archived'`，返回 `{ success: false, errorCode: 'MOD_CLOUD_ARCHIVED', error: '该 Mod 已云端归档，请先从云端恢复' }`；<br>(d) 修改标签（保持 `qaqm`/`lz` 双写）、备注、封面时，若 `mod.json` 存在 `cloudArchive`，置 `metaDirty = true` 并更新 `metaUpdatedAt`；<br>(e) 重命名或删除已归档 Mod 时提示同步远端清单 |
| **3** | `src/core/preset-plan.ts`<br>· `PresetPlanAction` / `PresetPlan` / `planPresetApply()`<br>`src/core/preset-engine.ts`<br>· `applyPreset()` / `pruneMissingRefs()` | 预设中若包含已归档 Mod，当前会直接生成 `enable` 任务并导致启用失败 | (a) `PresetPlanAction` 新增 `'archived-needs-restore'`，`PresetPlan` 新增 `archivedToRestore: PresetModRef[]`；<br>(b) `planPresetApply()` 检测到期望启用的 Mod 为 `cloudStatus === 'archived'` 时，将其收入 `archivedToRestore` 而非直接塞进 `tasks`（`match` 判定同步要求 `archivedToRestore.length === 0`）；<br>(c) `PresetEngine.applyPreset()` 支持 `options?: { mode?: PresetApplyMode; archivedStrategy?: 'restore-first' | 'skip' }`：`restore-first` 先批量调用 `cloudArchiveService.restoreMod()`，全部完成后再执行 `applyPresetMods()`；`pruneMissingRefs()` 保留已归档骨架（绝不误当幽灵清理） |
| **4** | `src/core/gamebanana-service.ts` → `src/core/archive-security.ts` | `resolve7zaPath()`、`inspectArchiveSecurity()`、`assertNoLinksInDir()` 耦合在 GameBanana 服务内部 | 抽离至 `src/core/archive-security.ts` 并统一导出，`gamebanana-service.ts` 与 `cloud-archive-7z.ts` 共同引用，补充 4KB 簇对齐估算与 `entryCount <= 15000` / `maxDepth <= 12` 选项 |
| **5** | `src/main/index.ts`<br>· `APP_CONFIG_KEYS`<br>· `isFixRunning`<br>· `setHttpFetch`<br>· `overlayManager.getWindow()` | 白名单未放行 `cloudArchive`；未与修复流程互斥；未触发启动自愈；未广播悬浮窗 | (a) 将 `'cloudArchive'` 加入 `APP_CONFIG_KEYS`；<br>(b) 暴露/共享 `isFixRunning` 给 `cloudArchiveService` 做前置守卫；<br>(c) 主窗口就绪后执行 `cloudArchiveService.recoverPendingTransactions()`；<br>(d) 复用 `net.fetch` 并对回环地址注入直连通道；<br>(e) 注册第 6 节全部 `cloud:*` IPC，进度与状态变更同步广播至 `mainWindow` 与 `overlayManager.getWindow()` |
| **6** | `src/preload/index.ts`<br>`src/renderer/types.d.ts` | 尚未暴露 `window.electronAPI.cloud` 命名空间 | 暴露全部 10 个 `invoke` 方法与 `onProgress` / `onStateChanged` 订阅（返回清理函数），并补齐严格 TypeScript 声明 |
| **7** | `src/renderer/`（主界面 + Overlay 悬浮窗） | 缺少云归档设置、卡片交互与异常处理 UI | (a) 设置页新增“云端冷归档”面板（后端模式、WebDAV URL/目录/用户名、密码状态与独立设置框、限速、压缩等级、6 步连通测试、换机拉取清单）；<br>(b) Mod 卡片新增云端角标（已归档/云端已备份）、右键/更多菜单“云端归档”/“从云端恢复”/“删除云端归档”、卡片内进度条；<br>(c) 预设应用弹窗展示 `archivedToRestore` 列表，提供“先恢复并应用”与“跳过已归档项”；<br>(d) 悬浮窗识别 `cloudStatus === 'archived'` 禁用直接切换并提示前往主界面恢复；<br>(e) 顶部新增 `needs_manual_recovery` 异常恢复横幅 |

---

## 6. IPC 通信契约表

所有 `invoke` 通道统一返回 `{ ok: true, data: T } | { ok: false, code: CloudErrorCode, message: string }`，严禁透传密码明文或内部堆栈。

| 通道名 | 方向 | 入参 | 返回值 / 事件载荷 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `cloud:getSecretStatus` | Renderer → Main | 无 | `CloudSecretStatus` | 查询 WebDAV/7z 密码是否已保存及 `safeStorage` 可用性 |
| `cloud:setSecrets` | Renderer → Main | `{ webdavPassword?: string; archivePassword?: string }` | `{ updated: boolean }` | 写入/更新加密凭据；传空串清除对应凭据 |
| `cloud:testConnection` | Renderer → Main | `{ configOverride?: Partial<CloudArchiveConfig>; tempWebdavPassword?: string }` | `{ ok, latencyMs, supportsMove, supportsRange, steps: { name, ok, detail? }[] }` | 6 步连通性与能力探针（支持保存前测试） |
| `cloud:archiveMod` | Renderer → Main | `{ gameId: string; modId: string; forceReupload?: boolean }` | `{ taskId: string }` | 入队归档（自动判定秒归档或完整归档） |
| `cloud:restoreMod` | Renderer → Main | `{ gameId: string; modId: string }` | `{ taskId: string }` | 入队恢复 |
| `cloud:deleteRemoteArchive` | Renderer → Main | `{ gameId: string; modId: string; deleteLocalSkeleton?: boolean }` | `{ deleted: boolean }` | 删除远端 `.7z` 并在清单写入软删除墓碑 |
| `cloud:pullManifest` | Renderer → Main | `{ gameId: string; createSkeletons: boolean }` | `{ added: number; linked: number; conflicts: { modKey: string; reason: string }[]; revision: number }` | 拉取清单并执行换机重建与冲突报告 |
| `cloud:syncDirtyMeta` | Renderer → Main | `{ gameId: string }` | `{ syncedCount: number }` | 批量同步本地 `metaDirty === true` 的元数据 |
| `cloud:getQueueState` | Renderer → Main | `{ gameId?: string }` | `{ pausedByGame: boolean; tasks: CloudTaskState[]; manualRecoveries: WalRecoveryItem[] }` | 查询队列、游戏暂停态与待人工恢复项 |
| `cloud:cancelTask` | Renderer → Main | `{ taskId: string }` | `{ cancelled: boolean }` | 取消排队/进行中任务（已进入 `swapping` 不可中止） |
| `cloud:progress` | Main → Renderer | — | `CloudTaskState` | 200ms 节流推送至主窗口与悬浮窗 |
| `cloud:stateChanged` | Main → Renderer | — | `{ gameId: string; reason: 'archived' \| 'restored' \| 'manifest_pulled' \| 'wal_recovered' \| 'manual_recovery_needed'; affectedModIds: string[] }` | 通知前端刷新 Mod 列表、预设预检与存储体检 |

---

## 7. 分阶段里程碑（M1–M5）与 Vitest 强制验收矩阵（T1–T20）

### 7.1 分阶段实施计划

- **M1（基础设施与协议层）**：完成 `types.ts`、`user-paths.ts`、`cloud-secret-store.ts`、`cloud-webdav.ts`（6 步探针、`manifest.json` 零蒸发协议、异源 302 与回环直连）、核查 `vite.config.main.ts` `rollupOptions.external`。
- **M2（安全打包与崩溃自愈层）**：抽离 `archive-security.ts`，完成 `cloud-archive-7z.ts`（`-sccUTF-8`、TOCTOU、三道防线）与 `cloud-wal.ts`（NTFS 原子交换、240 字符长路径、5 次锁重试、4 崩溃态自愈）。
- **M3（业务编排与子系统耦合）**：完成 `cloud-archive-service.ts`、`cloud-game-watcher.ts`，改造 `mod-storage-inspector.ts`、`mod-engine.ts`、`preset-plan.ts`、`preset-engine.ts` 与 `src/main/index.ts`。
- **M4（Preload 与前端交互）**：完成 `preload/index.ts`、`renderer/types.d.ts`、设置页、Mod 卡片角标/菜单/进度条、预设恢复确认弹窗、悬浮窗拦截提示与人工恢复横幅。
- **M5（自动化验收与真机压测）**：跑通全部 T1–T20 Vitest 测试用例，并在 Windows 实机针对标准 WebDAV 与本地 OpenList + 115 完成 >500MB 大包断网、强杀进程、换机重建实测。

### 7.2 Vitest 强制验收矩阵（T1–T20）

| 编号 | 测试用例 | 验证目标与断言标准 |
| :--- | :--- | :--- |
| **T1** | `APP_CONFIG_KEYS` 白名单持久化 | 调用 `config:updateApp` 更新 `cloudArchive` 全字段，重新加载 `ConfigStore` 后无任何字段被丢弃 |
| **T2** | 凭据隔离与日志脱敏 | `cloud-secrets.bin` 加密落盘；`config.json`、`mod.json`、`manifest.json` 与所有日志/错误对象中均不含密码明文或 `passwordKeyHint` |
| **T3** | RFC 3986 分段编码与 XML 归一化 | 含空格、中文、`#`、`%`、`()` 的角色名与 Mod 名正确分段编码上传，且 `PROPFIND` `<href>` 解析精确匹配 |
| **T4** | 异源 302 重定向策略 | `standard_webdav` 跨 Origin 重定向时剥离 `Authorization`；`openlist_115` 跨 Origin 302 直接返回 `CLOUD_CROSS_ORIGIN_REDIRECT` |
| **T5** | 回环直连与动态收尾超时 | `127.0.0.1`/`localhost`/`::1` 走直连绕过代理；`openlist_115` 对 100MB/2GB/10GB 包计算的 `finalizeTimeoutMs` 严格落在 `[600_000, 3_600_000]` |
| **T6** | `manifest.json` 并发三路合并与容灾 | 模拟设备 A/B 并发提交，双方条目均保留且 `revision` 单调递增；主清单损坏/404 时自动从 `manifest.prev.json` 恢复 |
| **T7** | 不支持 `MOVE` 后端的安全降级 | `supportsMove === false` 时严格按先 `PUT manifest.prev.json`（确认 2xx）再 `PUT manifest.json` 顺序执行 |
| **T8** | 7za 退出码与 UTF-8 编码 | `exitCode === 1`（警告）必须判 `CLOUD_7ZA_FAILED` 且绝不触发本地瘦身；`-sccUTF-8` 下中文/日文/符号路径无乱码 |
| **T9** | 瘦身保留清单与持久化备份包含 | 本地严格保留 `mod.json`/`tags.json`/`.lz_images/`/封面/`preview.png.lz_bak`；`.7z` 内包含 `.qaqm-persistbak`/`.lz-persistbak`/`.qaqm-inibak-*` |
| **T10** | TOCTOU 二次快照防撕裂 | 打包过程中向源目录写入或修改文件，打包完成后快照比对不一致，立即删临时包并返回 `CLOUD_TOCTOU_MODIFIED` |
| **T11** | 解压三道防线拦截 | 分别构造路径穿越、`entryCount > 15000`、`maxDepth > 12`、4KB 簇对齐超限与符号链接归档包，全部在原子交换前被 `CLOUD_ARCHIVE_SECURITY_REJECTED` 拦截 |
| **T12** | SHA-256 校验失败保护 | 篡改远端 `.7z` 任意 1 字节，恢复流校验失败返回 `CLOUD_SHA256_MISMATCH` 并删除临时包，本地骨架原封不动 |
| **T13** | WAL 4 种崩溃态启动自愈 | 分别注入 `staging`、`swapping`、`swapped`、`needs_manual_recovery` 断点，重启调用 `recoverPendingTransactions()` 严格按 4.3.3 节恢复，且 `needs_manual_recovery` 绝不删 `backupDir` |
| **T14** | NTFS 锁重试与 240 字符长路径 | 模拟前 3 次 `EBUSY` 第 4 次成功，指数退避重试通过；路径 >= 240 字符时自动加 `\\?\` 前缀 |
| **T15** | 秒归档与二次归档不可变对象 | 指纹未变且远端 `HEAD` 匹配时跳过打包上传；修改本地文件后二次归档签发全新 `archiveId`，不覆写旧 `.7z` |
| **T16** | 恢复时本地用户数据优先合并 | 归档后在本地修改标签与备注，恢复后本地最新 `tags.json`（含 `qaqm`/`lz` 双写）与 `mod.json` 备注不被云端旧快照覆盖 |
| **T17** | 换机重建与本地冲突保护 | 新设备拉取清单生成 `DISABLED_<folderName>` 骨架；本地已存在同名差异 Mod 时绝不覆盖并上报 `conflicts[]` |
| **T18** | `ModStorageInspector` 空壳豁免 | 已归档 Mod 目录 `iniCount === 0` 时，`entry.flags.emptyShell` 必须为 `false`，且不出现在 `report.emptyShells` 中 |
| **T19** | `ModEngine` 与 `PresetEngine` 联动 | 扫描器忽略 `.lz_cloud_tmp` 与 `.__lzt_*`；启用已归档 Mod 返回 `MOD_CLOUD_ARCHIVED`；`planPresetApply()` 正确拆出 `archivedToRestore` |
| **T20** | 游戏运行态监测防抖 | `isGameRunning()` 返回 `true` 立即置 `pausedByGame = true`；单次返回 `false` 不恢复，连续 2 次（10s）返回 `false` 后恢复队列调度 |
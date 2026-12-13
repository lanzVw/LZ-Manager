# LZ Manager 云端冷归档技术方案（v5 修订定稿）

> **适用代码基线**：`lz-manager` v1.5.0（Electron `^44.5.1` / React `^19.3.0` / TypeScript `^7.0.2` / Vite `^8.3.2` / Vitest `^5.0.3` / `electron-builder` `^26.15.3`；仅作基线说明，开发期不修改 `package.json` 版本号）  
> **文档定位**：本文件为按终审意见（6 Blocker / 4 Major / 2 Minor）全面修订后的可独立阅读工程定稿，所有条款以本文件为准，不保留旧版矛盾设计。

---

## 0. v4→v5 修订记录

| 编号 | 终审问题摘要 | v5 落点章节 | 处理方式 |
| :--- | :--- | :--- | :--- |
| **B1** | `.7z` 曾排除 `mod.json`/`tags.json`/`.lz_images/`/封面/`preview.png.lz_bak`；`metaSnapshot` 缺字段；T9 与新契约矛盾 | §1.2(2)、§3.3、§4.2.1、§4.4.4、§4.4.5、§7.4(T9/T16) | 改为**完整 Mod 目录打包**（自包含 `.7z`）；「不覆盖本地最新元数据」由恢复解压至 `stageDir` 后以本地骨架资产优先覆盖保证；`contentFingerprint` 仍仅对业务资产计算以免改标签触发无效重传；补齐 `metaSnapshot` 字段（含 `originalName`/`baseMod`/`modBroken`/`brokenReason`/`brokenDate`）；删除旧排除条款并重写 T9 |
| **B2** | Preload 挂载点命名不符合项目实际，`types.d.ts` 环境声明约束未说明 | §5(6)、§6 | 全文统一挂载至 `src/preload/index.ts` 的 `flairxApi.cloud`（即 `window.lz.cloud` / `window.flairx.cloud`），同步扩展 `LZApi` / `FlairXApi`；`src/renderer/types.d.ts` 严格保持无顶层 `import`/`export` 的全局环境声明文件形式 |
| **B3** | 引用了 `GameConfig` 不存在的进程字段；路径守卫复用全局单例 `modEngine` 会被 `applyActiveGame()` 切游戏改写；跨游戏后台任务语义缺失 | §1.2(6)、§2.1、§4.4.1、§4.5、§5(2/5) | 进程名改用 `gameFocusService.getCandidateProcessNames(g)` + `path.basename(g.gamePath)`；抽离接受显式 `modRoot` 的独立路径守卫 `resolvePathInsideRoot(modRoot, targetPath)`，按任务 `gameId` 从 `configStore` 读对应 `GameConfig.modFolderPath`；补充跨游戏任务在切游戏时的隔离、F10/UI 刷新与进程监测语义 |
| **B4** | 现有 `inspectArchiveSecurity`（`gamebanana-service.ts:963`）签名不支持密码/UTF-8/条数/深度/簇对齐，且子进程未关闭 stdin | §1.2(6)、§2.1、§4.2.2、§5(4) | 定稿抽离至 `src/core/archive-security.ts` 的扩展签名（兼容旧位置参数并新增 `InspectArchiveSecurityOptions`）；写明 `7za l -slt` 传 `-p`、`stdio: ['ignore', 'pipe', 'pipe']` 关闭 stdin 防卡死、密码 `-p***` 脱敏、条数 `<= 15000` / 深度 `<= 12` / 4KB 簇对齐超限与错误码映射 |
| **B5** | 缺少云任务与 Mod 写 IPC / 修复任务的双向互斥；启用态归档未走规范停用流程且未固化 BaseMod 标记；`tags.json` 未统一 `qaqm`/`lz` 双写与标脏 | §3.2、§4.4.2、§5(1/2/5) | ① 云占用期间阻塞全部 Mod 写 IPC，且 `fix:*`/`iniBackup:restore` 同步校验云任务锁（兼容 `isFixRunning` 单飞互斥）；② 启用态归档前先走规范停用（`getBaseModDisableGuard` + `syncModPersistOnToggle` 快照）并固化 `mod.json.baseMod = true` 解决 `mod-storage-inspector.ts:189` 丢标记问题；③ 统一所有 `tags.json` 写入口走 `writeCompatTagMetadata` 双写 `qaqm`/`lz`，全部元数据/封面修改统一标 `metaDirty` |
| **B6** | 已归档 Mod 改名/移动/删除缺乏云端契约（`manifest` 主键与 `mods:delete`/`trash` 直删脱节） | §4.4.6、§5(2)(e)、§5(5)、§8.3 | 给出完整契约（含推荐默认与备选）：`archived` 禁止直接改名/移动、`local_synced` 允许并迁移 manifest key（旧 key 写软删除墓碑 + 新 key 复用原 `archiveId`）；删除含 `cloudArchive` 的目录时触发「仅删本地」vs「同时删本地与云端」二选一弹窗与主进程防呆拦截；决策最终拍板收口至 §8.3（待确认-3） |
| **M1** | 大文件传输依赖与 `http-client.ts` 单一 `FetchLike` 注入冲突，不满足显式 `Content-Length` 与 60 分钟收尾超时 | §1.3、§4.1.1、§5(5) | 放弃传输层对通用 `fetch` 包装与 `http-client.ts` 的依赖，统一 `cloud-webdav.ts` 基于 `node:http` / `node:https`（显式 `Content-Length`、发送停滞与收尾期分离超时、经注入 `ProxyResolver` 调 `session.defaultSession.resolveProxy()` 隧道、手动重定向）；覆盖 `>500MB` 与 `60` 分钟收尾 |
| **M2** | `PresetEngine` 直接耦合 `cloudArchiveService` 破坏单测；缺恢复等待终态、`PresetApplyResult` 汇总字段与 `fullyApplied` 约束 | §3.5、§5(3)、§7.4(T19) | `PresetEngine` 注入可选 `RestoreModHandler` 回调等待任务终态（处理超时/取消/`paused_by_game`）；扩展 `PresetApplyResult`（`restored`/`restoreFailed`/`skippedArchived`）；`archivedStrategy === 'skip'` 或任意恢复失败时 `fullyApplied = false` 且不写 `activePresetId`/`lastAppliedAt` |
| **M3** | 缺少密码错误与空重资产错误码；`toWinLongPath()` 仅局限在 WAL，未覆盖遍历/拷贝/7za | §2.2、§3.4、§4.2.1、§4.2.2、§4.2.3、§4.3.1 | `CloudErrorCode` 新增 `CLOUD_WRONG_PASSWORD`（7za 退出码 2）与 `CLOUD_NOTHING_TO_ARCHIVE`（剔除本地骨架保留文件后无重资产时前置拦截）；统一在目录遍历、拷贝与 7za 调用侧接入 `toWinLongPath()` 并明确 `<240`/`>=240` 与 `>=260` 行为 |
| **M4** | `queue.json` 有路径无设计；缺少远端孤儿 `blobs/` 清理入口 | §2.1、§2.2、§4.1.5、§4.3.3、§6、§7.4(T23) | 拍板**删除 `queue.json`**（重启仅依靠 WAL 崩溃自愈，YAGNI），全文清除相关矛盾表述；新增远端孤儿 `blobs/` 按 `manifest.json` 差集扫描与清理协议（含 24h 保护期、在途 WAL 保护、`cloud:cleanupOrphanBlobs` IPC 与维护 UI 入口） |
| **Minor** | 行号/命名笔误；`stageDir` 缺前导 `.`；manifest 404 与损坏未分开；`ToggleModResult` 缺 `errorCode`；`coverFileName` 未防路径穿越；缺少提交与检查纪律 | §3.2、§3.4、§4.1.4、§4.4.5、§5(1/2)、§7.1 | 修正 `readModMeta` (L316) / `emptyShell` (L207) / `isBaseMod` (L189) 等实际行号；`stageDir` 统一为 `.__lzt_stage_<shortId>`；首次 404 返回空清单，200 坏 JSON 才报 `CLOUD_MANIFEST_CORRUPTED`；`ToggleModResult` 补 `errorCode`；`coverFileName` 落盘前做相对路径防穿越校验；第 7 节写入按子步骤独立提交、开发期不改版本号、每提交前四项全检纪律 |

---

## 1. 架构定位、范围与硬性不变量

### 1.1 核心定位与非目标

**核心定位**：
- **本地瘦身**：将已归档 Mod 的重资产（`.ib` / `.vb` / `.buf` / `.dds` / `.ini` / 持久化备份等）移出本地磁盘，仅保留极轻量的目录骨架与卡片展示资产，释放本地存储空间。
- **WebDAV 加密冷归档**：使用随包携带的 `resources/binaries/7za.exe`（AES-256 + 文件头加密 `-mhe=on`）打包并上传至用户自备 WebDAV 后端，支持标准 WebDAV 与 OpenList/AList + 115 网盘两类链路模型。
- **按需一键恢复**：已归档 Mod 仍保留在角色列表与预设方案中；恢复时流式下载、SHA-256 校验、三道安全防线预检、沙箱解压、本地最新元数据优先合并，并原子替换回本地目录。
- **换机索引重建**：新设备配置同一 WebDAV 与归档密码后，拉取远端 `manifest.json`，一键在本地创建 `DISABLED_<folderName>` 轻量骨架，不覆盖本地已有差异 Mod，按需恢复。

**非目标（Non-Goals）**：
- **不做二进制块级增量同步**：单个 Mod 每次实体内容变化产生新的不可变 UUID `.7z` 对象，不做文件切片 diff 合并。
- **不做多端实时并发协同锁**：WebDAV 协议无可靠跨客户端分布锁；多设备仅通过单端清单互斥 + 条目级时间戳三路合并 + 不可变 blob 防覆写保证最终一致与零蒸发。
- **不做自动跨游戏迁移**：云端严格以 `GameConfig.id` 隔离，不自动将 A 游戏的 Mod 同步到 B 游戏。
- **不支持无加密或旧式明文压缩包恢复**：所有云端归档对象均按 AES-256 加密契约读写与校验。

### 1.2 六条工程红线（不可违背的架构不变量）

1. **严格两级目录结构**：Mod 根目录固定为 `Mods/<characterName>/<folderName>`，`ModItem.id` 严格保持 `"${charName}::${rawName}"`（不含 `DISABLED_` 前缀）。任何临时目录（`.lz_cloud_tmp`、`.__lzt_stage_<shortId>`、`.__lzt_bak_<shortId>`）均以 `.` 开头，必须对 `ModEngine`、`ModStorageInspector`、`ConflictDetector` 完全不可见。
2. **完整包体与本地骨架分离保护**：
   - **完整 Mod 目录打包**：`.7z` 归档包必须打包 Mod 根目录下的**完整内容**（既包含重资产与 `.qaqm-persistbak`/`.lz-persistbak`/`.qaqm-inibak-*` 等持久化/修复备份，也包含 `mod.json`、`tags.json`、`.lz_images/`、封面与 `preview.png.lz_bak`，排除以 `.` 开头的临时交换目录和系统垃圾文件如 `Thumbs.db`/`.DS_Store`），确保远端 blob 自包含、支持独立解压与完整换机。
   - **本地瘦身保留骨架**：瘦身完成后，本地骨架目录严格保留以下轻资产：`mod.json`、`tags.json`（严格维持 `qaqm` 权威字段与 `lz` 镜像字段双写一致）、`.lz_images/`、`mod.json.coverImage` 指向的封面（校验在 Mod 目录内）、老 Mod 自动探测封面（如 `_cover.*`、`preview.*`、`cover.*`）、`preview.png.lz_bak`（若存在）。
   - **「不覆盖本地最新元数据」保证机制**：恢复时将 `.7z` 完整解压到 `.__lzt_stage_<shortId>` 后，**强制以当前本地骨架中的上述轻资产优先覆盖到 `stageDir`**，再执行目录原子交换；`contentFingerprint` 仅对剔除上述轻资产后的业务重资产计算，保证归档后用户在本地改标签/备注/封面不使业务指纹失效，也不会在恢复时被包内历史快照覆写。
3. **云端路径唯一键锁定 `GameConfig.id`**：严禁使用游戏显示名或本地目录名作为云端路径键，必须严格使用 `config-store.ts` 规范化 ID：`zzz`、`endfield`、`wuwa`、`honkai-star-rail`、`genshin`。
4. **远端 `.7z` 严格不可变对象（Immutable Blob）**：每次真正产生新包体（首次归档或业务文件变更后的二次归档）必须签发全新 `archiveId`（UUID v4），绝不原地覆写既有 `blobs/<archiveId>.7z`，杜绝半写损坏、网盘/CDN 缓存撕裂与并发读取错乱。
5. **写入顺序铁律（先上传验真 → 再本地瘦身 → 最后提交云端清单）**：绝不在确认远端 `blobs/<archiveId>.7z` 完整可读前删改本地原目录；所有本地目录切换必须走 WAL + NTFS 同级兄弟目录原子交换。
6. **复用安全基建、独立路径守卫与构建白名单**：
   - 7za 路径解析、压缩包静态预检、解压后符号链接复查抽离至 `src/core/archive-security.ts`，由 `gamebanana-service.ts` 与 `cloud-archive-7z.ts` 共同引用。
   - 云归档服务**严禁**依赖全局单例 `modEngine.resolvePathInsideModRoot()`（防止用户切换激活游戏或自动焦点切换时 `applyActiveGame()` 改写 `modEngine` 的 `modFolderPath` 导致后台任务路径错乱）。必须使用接受显式 `modRoot` 的独立路径守卫 `resolvePathInsideRoot(modRoot, targetPath)`，按任务 `gameId` 从 `configStore.getGameById(gameId)` 获取对应的 `modFolderPath`。
   - 确认 `vite.config.main.ts` 的 `rollupOptions.external` 包含主进程与 core 用到的全部 Node 内置模块及子路径（当前已含 `'http'`、`'https'`、`'stream'`、`'stream/promises'`、`'fs/promises'`、`'buffer'` 等；若引入 `'net'`、`'tls'`、`'timers/promises'` 等子路径，必须同步加入 `external`，防止 rolldown 生成坏掉的 `__vite-browser-external` shim）。

### 1.3 两类后端链路模型对比

全链路**统一采用 `node:http` / `node:https`**（不使用 Electron `net.fetch`，不复用 `src/core/http-client.ts` 单一 `FetchLike` 注入点），通过显式 `Content-Length`、流控限速管道、代理隧道与两阶段超时控制，精确适配以下两类后端：

| 维度 | `standard_webdav`（标准 WebDAV：Nginx / Nextcloud / 坚果云等） | `openlist_115`（本地/内网 OpenList/AList 挂载 115 网盘） |
| :--- | :--- | :--- |
| **网络流向** | 客户端直连远端 WebDAV，受外网上传/下载带宽直接约束 | 客户端 → 本地/内网 OpenList（极快）→ 后台转存 115（收尾等待响应极长） |
| **传输底座与头部** | `node:http` / `node:https` 直连流；上传**强制显式 `Content-Length`**，禁用 `chunked` 编码 | 同左；显式 `Content-Length` 保障 OpenList 精确感知文件大小并透传至 115 分片上传 |
| **限速与游戏暂停** | 默认 `uploadLimitKBps = 2048`（可调，`0` 不限速）；开启 `pauseWhenGameRunning` 防抢占带宽 | 默认 `uploadLimitKBps = 0`；开启 `pauseWhenGameRunning` 暂停新任务与活跃流，避免 OpenList 后台上传抢占网络与磁盘 IO |
| **两阶段超时 (`stall` / `finalizeTimeoutMs`)** | 发送期停滞超时 `30_000` ms（有字节推进即刷新）；收尾等待响应超时固定 `120_000` ms（2 分钟） | 发送期停滞超时 `30_000` ms；请求体发送完毕后的收尾超时动态计算：`Math.min(3_600_000, Math.max(600_000, Math.ceil(bytes / (1.5 * 1024 * 1024)) * 1000))`（10 分钟 ~ 60 分钟） |
| **异源 302 重定向策略** | 手动跟随最多 3 跳，跨不同 Origin（`protocol + host + port`）时**严格剥离 `Authorization` 与 `Cookie` 请求头** | **严格拦截异源 302**（115 直链带防盗链与 Referer 校验且易泄露凭据），返回错误码 `CLOUD_CROSS_ORIGIN_REDIRECT` 并提示用户在 OpenList 开启代理/中转 |
| **代理策略** | 经注入的 `ProxyResolver`（主进程绑定 `session.defaultSession.resolveProxy(url)`）解析代理；`HTTP` 目标直接代理转发，`HTTPS` 目标建立 `HTTP CONNECT` 隧道 | 目标主机为 `127.0.0.1`、`localhost`、`::1` 时**强制直连（`DIRECT`，完全跳过 `resolveProxy`）**，防止本地回环被系统代理劫持 |

---

## 2. 模块布局与本地存储路径

### 2.1 新增与抽离模块清单

| 模块路径 | 职责边界 |
| :--- | :--- |
| `src/core/archive-security.ts` | 从 `gamebanana-service.ts` 抽离并导出 `resolve7zaPath()`、`resolveUnrarPath()`、`inspectArchiveSecurity()`、`assertNoLinksInDir()`；扩展 `InspectArchiveSecurityOptions`（密码、`-sccUTF-8`、`maxEntries`、`maxDepth`、4KB 簇对齐占盘预检） |
| `src/core/types.ts` | 新增第 3 节全部云归档类型定义，扩展 `AppConfig`、`ModItem`、`ModDetailedInfo`、`ToggleModResult`（含 `errorCode`）、`ModStorageEntry`、`ModStorageReport`、`PresetApplyResult` |
| `src/core/user-paths.ts` | 统一新增云归档凭据、清单缓存、WAL 目录、大包临时工作目录的路径解析函数；导出独立纯函数 `resolvePathInsideRoot(rootDir, targetPath)` 与 `toWinLongPath(p)` |
| `src/core/cloud-webdav.ts` | 基于 `node:http`/`node:https` 的独立 WebDAV 客户端：显式 `Content-Length`、发送/收尾双超时、Proxy 隧道、手动重定向、RFC 3986 分段编码、XML `<href>` 归一化、6 步探针、`manifestMutex` 与 `manifest.json` 零蒸发读写、远端孤儿 `blobs/` 差集清理 |
| `src/core/cloud-archive-7z.ts` | 7za 完整打包/沙箱解压封装：`toWinLongPath` 适配、`stdio: ['ignore', 'pipe', 'pipe']`、`-sccUTF-8`/`-scsUTF-8`/`-mhe=on`、退出码严格判 0（退出码 2 密码错误映射 `CLOUD_WRONG_PASSWORD`）、业务指纹计算与无重资产前置拦截（`CLOUD_NOTHING_TO_ARCHIVE`）、TOCTOU 二次快照复核、`-p***` 脱敏 |
| `src/core/cloud-wal.ts` | WAL 事务持久化（`.tmp` + `fsync` + `rename`）、NTFS 同级兄弟目录原子交换（`.__lzt_stage_<shortId>` / `.__lzt_bak_<shortId>`）、`toWinLongPath` 适配、5 次指数退避锁重试、4 种崩溃态启动自愈（已删 `queue.json`，重启仅依靠 WAL 自愈） |
| `src/core/cloud-archive-service.ts` | 业务编排与内存单飞队列调度：归档（含启用态规范停用与 BaseMod 标记固化）、秒归档、二次归档、恢复（本地骨架优先覆盖）、换机重建、远端删除、改名/移动云契约、脏元数据同步、孤儿 blob 清理、200ms 进度广播、双向锁查询 |
| `src/main/cloud-secret-store.ts` | 基于 Electron `safeStorage` 的凭据加密读写（`cloud-secrets.bin`），仅向渲染层暴露布尔状态 |
| `src/main/cloud-game-watcher.ts` | 独立游戏进程监测器：在有队列且开启暂停时每 5 秒调用 `gameFocusService.getCandidateProcessNames(g)` + `path.basename(g.gamePath)` 并传 `gameLauncher.isGameRunning(candidates)`；退出连续 2 次（10 秒）防抖恢复 |

### 2.2 本地路径扩展与长路径原语（`src/core/user-paths.ts`）

基于现有 `getLzUserDataDir()` 与 `getLocalAppDataBaseDir()` 扩展以下导出函数（不回退写入旧 `QAQManager` 目录；**已取消 `queue.json` 及对应路径函数**）：

```ts
export function getCloudSecretsPath(): string {
  // %APPDATA%\LZ Manager\cloud-secrets.bin
  return path.join(getLzUserDataDir(), 'cloud-secrets.bin')
}

export function getCloudCacheDir(gameId: string): string {
  // %APPDATA%\LZ Manager\cloud-cache\<gameId>
  // 守卫：空值、路径分隔符、.. 段、盘符/绝对路径形态直接抛错，防止拼出用户目录之外的路径
  if (
    !gameId ||
    gameId === '.' ||
    gameId === '..' ||
    /[\\/]/.test(gameId) ||
    /^[A-Za-z]:/.test(gameId) ||
    path.isAbsolute(gameId) ||
    /[\u0000-\u001f]/.test(gameId)
  ) {
    throw new Error(`getCloudCacheDir: 非法 gameId "${gameId}"`)
  }
  return path.join(getLzUserDataDir(), 'cloud-cache', gameId)
}

export function getCloudManifestCachePath(gameId: string): string {
  return path.join(getCloudCacheDir(gameId), 'manifest.json')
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
      fs.mkdirSync(toWinLongPath(candidate), { recursive: true })
      fs.accessSync(toWinLongPath(candidate), fs.constants.W_OK)
      return candidate
    } catch {
      // fallback below
    }
  }
  const fallback = path.join(getLocalAppDataBaseDir(), LZ_APP_DATA_DIR_NAME, 'cache', 'cloud_tmp')
  fs.mkdirSync(toWinLongPath(fallback), { recursive: true })
  return fallback
}

/**
 * 独立路径守卫：不依赖全局单例 modEngine，接受显式 modRoot。
 * 校验 targetPath 必须严格位于 modRoot 内部且不等于 modRoot 本身。
 */
export function resolvePathInsideRoot(modRoot: string, targetPath: string): string | null {
  try {
    if (!modRoot || !targetPath) return null
    const root = path.resolve(modRoot)
    const resolved = path.resolve(String(targetPath))
    const rel = path.relative(root, resolved)
    // 只认真正的父级跳转；根内合法名 "..foo" 不应被 startsWith('..') 误杀
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null
    return resolved
  } catch {
    return null
  }
}

/**
 * Windows 长路径适配：
 * - 非 win32 或已带 \\?\ 前缀直接返回 path.resolve(p)
 * - 长度 < 240（与 mod-storage-inspector.ts LONG_PATH_WARNING_THRESHOLD 对齐）返回常规绝对路径
 * - 长度 >= 240（含 >= 260 MAX_PATH 边界）统一转为 \\?\ 或 \\?\UNC\ 形式
 */
export function toWinLongPath(p: string): string {
  const abs = path.resolve(p)
  if (process.platform !== 'win32') return abs
  if (abs.startsWith('\\\\?\\')) return abs
  if (abs.length < 240) return abs
  if (abs.startsWith('\\\\')) return `\\\\?\\UNC\\${abs.slice(2)}`
  return `\\\\?\\${abs}`
}
```

---

## 3. 完整数据模型与持久化契约（`src/core/types.ts`）

### 3.1 应用配置、默认值与白名单边界

`AppConfig` 新增 `cloudArchive?: CloudArchiveConfig`：

```ts
export type CloudBackendProfile = 'standard_webdav' | 'openlist_115'

export interface CloudArchiveConfig {
  enabled: boolean
  backendProfile: CloudBackendProfile
  webdavUrl: string              // 如 https://dav.example.com/dav 或 http://127.0.0.1:5244/dav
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

**白名单清单（`src/main/index.ts` L634–660）**：
- `APP_CONFIG_KEYS` **新增 `'cloudArchive'`**，并在 `sanitizePatch` 中执行结构清洗：
  - 验证为纯对象，仅保留上述 10 个合法键（**显式丢弃任何密码或未知键**）；
  - `backendProfile` 仅允许 `'standard_webdav' | 'openlist_115'`；
  - `webdavUrl` / `remoteBasePath` / `username` / `deviceId` 为不含控制字符 `[\u0000-\u001f]` 的字符串；
  - `uploadLimitKBps` 为有限非负整数；`compressionLevel` 仅允许 `0 | 1 | 3`；布尔键严格为 `boolean`。
- `GAME_CONFIG_KEYS` **本次不新增任何键**：云归档进程名由 `gameFocusService.getCandidateProcessNames(g)` + `path.basename(g.gamePath)` 获取，Mod 根目录由 `g.modFolderPath` 获取，云端目录键锁定 `g.id`。

### 3.2 本地 Mod 元数据、`ModItem` 与 `ToggleModResult` 投影

写入 `<modDir>/mod.json` 的 `cloudArchive` 字段（**严禁存储 `passwordKeyHint` 或任何密码派生信息**）：

```ts
export type ModCloudStatus = 'archived' | 'local_synced'

export interface ModCloudArchiveMeta {
  schemaVersion: 1
  status: ModCloudStatus         // 'archived'=仅留轻量骨架; 'local_synced'=本地完整且云端已有对应归档
  archiveId: string              // 对应远端 blobs/<archiveId>.7z
  archiveSha256: string          // 加密 .7z 包体的 SHA-256 十六进制（小写 64 字符）
  archiveSize: number            // 加密 .7z 字节数
  unpackedSize: number           // 归档业务资产原始总字节数（不含瘦身保留白名单文件，用于释放空间统计）
  unpackedFileCount: number      // 归档业务资产文件总数
  contentFingerprint: string     // SHA-256(排序后的业务资产 "<relPath>\0<size>\0<Math.trunc(mtimeMs)>\n")
  archivedAt: string             // ISO 8601
  metaUpdatedAt: string          // ISO 8601，最近一次本地标签/名称/封面/备注修改时间
  metaDirty?: boolean            // 本地元数据改动未同步至远端 manifest 时置 true
  pendingKeyMigrationFrom?: string // 仅 local_synced 离线改名/移动后尚未同步到云端时记录旧 modKey
}
```

既有接口扩展（`src/core/types.ts`）：
- `ModItem` 新增：`cloudStatus?: ModCloudStatus`、`cloudArchivedSize?: number`（展示 `unpackedSize`）、`cloudArchiveId?: string`；
- `ModDetailedInfo` 新增：`cloudArchive?: ModCloudArchiveMeta`；
- `ToggleModResult`（`src/core/types.ts:408-420`）新增：`errorCode?: CloudErrorCode | string`（与既有 `success`/`error`/`needsConfirm` 等字段协同）；
- `ModStorageEntry`（`src/core/types.ts:558-572`）新增：`cloudArchived?: boolean`、`cloudArchivedSize?: number`；
- `ModStorageReport`（`src/core/types.ts:585-599`）新增：`cloudArchivedCount?: number`、`cloudSavedBytes?: number`。

### 3.3 远端 WebDAV 目录布局与 `CloudManifestV1`

```text
<remoteBasePath>/
  <gameId>/                         # zzz | endfield | wuwa | honkai-star-rail | genshin
    manifest.json                   # 主清单
    manifest.prev.json              # 上一版容灾备份清单
    blobs/
      <archiveId>.7z                # 严格不可变完整加密归档包
```

```ts
export interface CloudManifestMetaSnapshot {
  name?: string
  originalName?: string          // 首次重命名保留的作者原名（mod-engine.ts:776）
  author?: string
  version?: string
  description?: string
  sourceUrl?: string
  modId?: number
  appearanceSectionId?: string
  baseMod?: boolean              // 基底 Mod 显式标记（B5）
  modBroken?: boolean            // 失效/损坏标记（mod-engine.ts:1240）
  brokenReason?: string
  brokenDate?: string
  tags?: Array<{ id: string; name: string; color?: string } | string>
  coverFileName?: string         // 经安全校验的 Mod 目录内相对路径，如 _cover.png 或 .lz_images/market_01.png
}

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
  metaSnapshot: CloudManifestMetaSnapshot
  deleted?: boolean              // 软删除墓碑，三路合并时防止旧设备复活已删或已迁走条目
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
  stageDir: string               // 同级兄弟目录 <charDir>/.__lzt_stage_<shortId>（必须以 . 开头）
  backupDir: string              // 同级兄弟目录 <charDir>/.__lzt_bak_<shortId>（必须以 . 开头）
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
  | 'CLOUD_NOTHING_TO_ARCHIVE'
  | 'CLOUD_TOCTOU_MODIFIED'
  | 'CLOUD_WRONG_PASSWORD'
  | 'CLOUD_7ZA_FAILED'
  | 'CLOUD_ARCHIVE_SECURITY_REJECTED'
  | 'CLOUD_SHA256_MISMATCH'
  | 'CLOUD_WEBDAV_AUTH_FAILED'
  | 'CLOUD_WEBDAV_HTTP_ERROR'
  | 'CLOUD_CROSS_ORIGIN_REDIRECT'
  | 'CLOUD_PROXY_UNSUPPORTED'
  | 'CLOUD_MANIFEST_CORRUPTED'
  | 'CLOUD_FS_LOCKED'
  | 'CLOUD_MANUAL_RECOVERY_REQUIRED'
  | 'CLOUD_BASE_MOD_CONFIRM_REQUIRED'
  | 'MOD_CLOUD_ARCHIVED'
  | 'MOD_CLOUD_DELETE_CONFIRM_REQUIRED'
```

**新增错误码核心语义**：
- `CLOUD_WRONG_PASSWORD`：`7za` 预检/解压返回退出码 `2` 且 stderr 命中加密密码错误特征时抛出，明确引导用户检查设置中的归档密码。
- `CLOUD_NOTHING_TO_ARCHIVE`：剔除本地骨架保留白名单后，待压缩释放的业务重资产文件数为 `0` 或总字节 `<= 0`，在写入/打包阶段之前直接阻断。
- `CLOUD_BASE_MOD_CONFIRM_REQUIRED`：启用态基底 Mod 存在活跃依赖者且未传二次确认标记时阻断归档并附带依赖列表（具体策略受 §8.3 待确认-3 门禁约束）。
- `MOD_CLOUD_DELETE_CONFIRM_REQUIRED`：删除包含 `cloudArchive` 的目录且未传 `cloudDeleteMode` 时，主进程防呆拦截（具体弹窗语义受 §8.3 待确认-3 门禁约束）。

### 3.5 `PresetApplyResult` 扩展契约（`src/core/types.ts:162-171`）

```ts
export interface PresetRestoreFailure {
  characterName: string
  modName: string
  errorCode?: CloudErrorCode
  error?: string
}

export interface PresetApplyResult {
  success: boolean
  applied: number
  enabled: number
  disabled: number
  failed: PresetApplyFailure[]
  missing: PresetModRef[]
  restored: PresetModRef[]              // 本次应用前从云端成功恢复的 Mod
  restoreFailed: PresetRestoreFailure[] // 云端恢复失败 / 超时 / 取消 / 游戏运行暂停的 Mod
  skippedArchived: PresetModRef[]       // archivedStrategy === 'skip' 时跳过的已归档 Mod
  mode: PresetApplyMode
  message?: string
}
```

---

## 4. 核心引擎与防丢数据协议

### 4.1 WebDAV 客户端与零蒸发协议（`src/core/cloud-webdav.ts`）

#### 4.1.1 统一 `node:http` / `node:https` 传输底座

`cloud-webdav.ts` 不引用 `electron`，也不接入 `src/core/http-client.ts`，在核心层实现可单测的底层请求器：

```ts
export type ProxyResolver = (targetUrl: string) => Promise<string>

export interface WebDavTransportDeps {
  /** 主进程注入 async (u) => session.defaultSession.resolveProxy(u)；单测默认返回 'DIRECT' */
  resolveProxy?: ProxyResolver
  httpAgent?: http.Agent
  httpsAgent?: https.Agent
}
```

1. **代理判定与隧道建立**：
   - 若目标 URL 主机为 `127.0.0.1`、`localhost`、`::1`（含带方括号 `[::1]`），**跳过 `resolveProxy`，强制直连**。
   - 否则调用 `await resolveProxy(targetUrl)` 解析 PAC/系统代理字符串（取首个候选指令）：
     - `DIRECT`：直接 `http.request` / `https.request`。
     - `PROXY host:port` / `HTTPS host:port`：
       - 目标为 `http:` 时，经代理发起绝对 URI 请求；
       - 目标为 `https:` 时，先向代理发 `CONNECT <targetHost>:<targetPort> HTTP/1.1` 建立 TCP 隧道，再以 `tls.connect({ socket, servername: targetHost })` 建立 TLS 并承载 HTTPS 请求。
     - `SOCKS` / `SOCKS5`：若当前未引入 SOCKS 客户端依赖，返回 `CLOUD_PROXY_UNSUPPORTED` 并提示用户切换 HTTP 系统代理或使用直连/OpenList。
2. **上传显式 `Content-Length` 与 Token Bucket 限速流**：
   - 上传文件前以 `fs.promises.stat(toWinLongPath(localFile))` 读取精确 `fileSize`，写入请求头 `'Content-Length': String(fileSize)`（**严禁使用 `chunked` 传输编码**）。
   - 若 `uploadLimitKBps > 0`，通过轻量 `Transform` 节流流（按 64KB 分片令牌桶控制每秒写出字节）将 `fs.createReadStream` 管道接入 `http.ClientRequest`。
3. **发送期与收尾期分离的两阶段 Socket 超时**：
   - **发送期（Stall Timer = `30_000` ms）**：每次从源文件读取并写出数据到 socket（或触发 `drain`）时重置停滞计时器；若连续 30 秒没有任何字节流出则调用 `req.destroy(timeoutErr)` 中止。
   - **收尾期（`finalizeTimeoutMs`）**：当 `req.end()` 且请求体 `finish` 事件触发（数据已全部压入系统/远端缓冲）后，**立即清除发送停滞计时器**，通过 `req.setTimeout(finalizeTimeoutMs)` 等待服务端响应头：
     - `standard_webdav`：`120_000` ms（2 分钟）。
     - `openlist_115`：`Math.min(3_600_000, Math.max(600_000, Math.ceil(totalBytes / (1.5 * 1024 * 1024)) * 1000))`（覆盖 `>500MB` 大包与最高 60 分钟 OpenList 转存 115 收尾等待）。
   - 一旦收到 `response` 事件，切换为**响应体接收停滞计时器（`60_000` ms）**，每次 `data` 事件刷新。
4. **手动重定向控制**：
   - 监听 `301`/`302`/`303`/`307`/`308` 的 `Location`（解析相对路径为绝对 URL）：
     - `openlist_115`：若新 URL 与当前 URL 的 `origin`（`protocol + host + port`）不同，立即终止并抛出 `CLOUD_CROSS_ORIGIN_REDIRECT`。
     - `standard_webdav`：允许最多 3 跳；跨 Origin 时**严格剥离 `Authorization` 与 `Cookie` 请求头**；仅对 `GET`/`HEAD` 或支持流重建的 `PUT`（重新打开文件流且携带 `Content-Length`）执行跳转，超过 3 跳报错。

#### 4.1.2 RFC 3986 分段编码与 XML `<href>` 归一化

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
  const rawParts = relSegments.flatMap((s) => s.split('/')).filter(Boolean)
  // fail-closed：不静默丢弃 '.'/'..'，否则写请求会落到调用方没预期的路径上
  for (const part of rawParts) {
    if (part === '.' || part === '..') {
      throw new CloudWebDavError('CLOUD_INVALID_PATH', `WebDAV 路径段非法：${part}`)
    }
  }
  const extraParts = rawParts.map(encodeWebDavSegment)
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

#### 4.1.3 6 步连通性与能力探针（`cloud:testConnection`）

按顺序执行并记录每步耗时与状态：
1. **URL 与代理策略校验**：验证 `http:`/`https:` 协议；若主机为 `127.0.0.1`/`localhost`/`::1` 标记 `directLoopback = true`（强制绕过代理），否则预调 `resolveProxy`。
2. **目录检查与初始化**：`PROPFIND`（`Depth: 0`）检测 `<remoteBasePath>`；若返回 `404`，按层级依次 `MKCOL` 创建目录树（若 `405`/`301` 视为已存在）。
3. **写权限探测**：`PUT` 写入 `<remoteBasePath>/.lz_probe_<uuid>.tmp`（体内容 `LZ_PROBE_V5`，显式 `Content-Length: 11`）。
4. **原子重命名探测**：`MOVE`（Header `Destination: <encodedMovedUrl>`, `Overwrite: T`）移动至 `.lz_probe_<uuid>.moved`，成功则 `supportsMove = true`，失败则 `supportsMove = false`（不阻断整体成功）。
5. **Range 下载探测**：对探针文件发起 `GET`（Header `Range: bytes=0-3`），返回 `206` 且内容为 `LZ_P` 则 `supportsRange = true`。
6. **清理探针**：`DELETE` 删除探针文件（忽略 `404`），返回 `{ ok, latencyMs, supportsMove, supportsRange, steps }`。

#### 4.1.4 `manifest.json` 并发互斥、404 与损坏区分、三路合并伪代码

```ts
// 首次 404 初始化 vs JSON 损坏错误严格区分
async function readRemoteManifestWithFallback(
  gameId: string
): Promise<{ manifest: CloudManifestV1; rawText: string | null }> {
  const emptyManifest = (): CloudManifestV1 => ({
    schemaVersion: 1,
    gameId,
    revision: 0,
    updatedAt: '',
    writerDeviceId: '',
    entries: {}
  })

  const parseValid = (raw: string): CloudManifestV1 | null => {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && parsed.schemaVersion === 1 && parsed.entries && typeof parsed.entries === 'object') {
        return parsed as CloudManifestV1
      }
      return null
    } catch {
      return null
    }
  }

  const mainRes = await webdavGetTextOrNull(`${gameId}/manifest.json`) // 仅 HTTP 404 返回 null；401/403/5xx/超时直接抛对应网络或鉴权错
  if (mainRes !== null) {
    const valid = parseValid(mainRes)
    if (valid) return { manifest: valid, rawText: mainRes }
    // 主清单返回 200 但 JSON 损坏/结构非法：绝不当空清单，尝试从 prev 容灾
    const prevRes = await webdavGetTextOrNull(`${gameId}/manifest.prev.json`)
    if (prevRes !== null) {
      const validPrev = parseValid(prevRes)
      if (validPrev) return { manifest: validPrev, rawText: prevRes }
    }
    throw Object.assign(new Error('远端 manifest.json 与备份清单均损坏'), { code: 'CLOUD_MANIFEST_CORRUPTED' })
  }

  // 主清单为 404：尝试检查 prev 是否存在（防止上次非 MOVE 写入中途失败）
  const prevRes = await webdavGetTextOrNull(`${gameId}/manifest.prev.json`)
  if (prevRes !== null) {
    const validPrev = parseValid(prevRes)
    if (validPrev) return { manifest: validPrev, rawText: prevRes }
    throw Object.assign(new Error('远端 manifest.json 缺失且 manifest.prev.json 已损坏'), {
      code: 'CLOUD_MANIFEST_CORRUPTED'
    })
  }

  // 两者均为 404：确认首次冷启空清单
  return { manifest: emptyManifest(), rawText: null }
}

// 进程内单飞互斥锁：同一 gameId 的清单写操作严格串行
async function commitManifestAtomic(
  gameId: string,
  mutator: (draft: CloudManifestV1) => void
): Promise<CloudManifestV1> {
  return manifestMutex.runExclusive(gameId, async () => {
    const { manifest: remote, rawText: prevRaw } = await readRemoteManifestWithFallback(gameId)
    const localNext = structuredClone(remote)
    mutator(localNext)

    const merged: CloudManifestV1 = {
      schemaVersion: 1,
      gameId,
      revision: Math.max(remote.revision, localNext.revision) + 1,
      updatedAt: new Date().toISOString(),
      writerDeviceId: config.deviceId,
      entries: mergeEntries(remote.entries, localNext.entries)
    }
    const payload = JSON.stringify(merged, null, 2)

    if (capabilities.supportsMove) {
      const tmpPath = `${gameId}/manifest.tmp.${crypto.randomUUID().slice(0, 8)}.json`
      await webdavPutText(tmpPath, payload, 'application/json; charset=utf-8')
      await webdavMove(tmpPath, `${gameId}/manifest.json`, { overwrite: true })
      if (prevRaw) {
        void webdavPutText(`${gameId}/manifest.prev.json`, prevRaw, 'application/json; charset=utf-8').catch(() => {})
      }
    } else {
      if (prevRaw) {
        await webdavPutText(`${gameId}/manifest.prev.json`, prevRaw, 'application/json; charset=utf-8')
      }
      await webdavPutText(`${gameId}/manifest.json`, payload, 'application/json; charset=utf-8')
    }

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

#### 4.1.5 远端孤儿 `blobs/` 按 `manifest.json` 差集清理协议（M4）

**产生孤儿的场景**：`uploading`/`staging` 阶段崩溃且用户未再次触发同包归档；二次归档或删除条目后异步 `DELETE blobs/<oldArchiveId>.7z` 因网络中断失败。

**差集清理算法（`cloud:cleanupOrphanBlobs`）**：
1. **收集受保护集合（在 `manifestMutex` 保护下读取最新 `manifest.json`）**：
   - 若 `manifest.json` 无法正常读取（非 404 的损坏或网络错误），**立即中止清理**，防止空集误删全库 blob；
   - `activeIds`：所有 `deleted !== true` 的 `entry.archiveId`；
   - `walIds`：扫描本地 `%APPDATA%\LZ Manager\cloud-wal\tx-*.json`，提取所有未完结事务的 `archiveId`。
2. **列举远端 `blobs/`**：发起 `PROPFIND <remoteBasePath>/<gameId>/blobs/`（`Depth: 1`），通过 `normalizeHrefPath` 过滤出文件名为 `<uuid>.7z` 的条目，解析 `<getcontentlength>` 与 `<getlastmodified>`。
3. **孤儿判定（三重安全保护）**：
   - `!activeIds.has(archiveId)` 且 `!walIds.has(archiveId)`；
   - **24 小时时间窗保护**（防另一台设备刚上传完 `.7z` 尚未提交 `manifest.json`）：仅当 `now - lastModifiedMs >= 24 * 3600 * 1000`（`dryRun` 会同时返回 `protectedRecentCount`；仅用户显式勾选 `ignoreGraceWindow: true` 时才放开）；
   - 满足条件者按 `dryRun` 返回预览或逐个调用 `DELETE blobs/<archiveId>.7z`（忽略 404）。
4. **触发时机**：
   - **主触发入口**：设置页「云端冷归档维护」面板提供「扫描并清理远端孤儿归档包」按钮（先 `dryRun: true` 展示数量与可释放空间，确认后删除）。
   - **异常补偿记录**：本地发生 `uploading`/`staging` 崩溃自愈或 `DELETE oldArchiveId` 失败时，在结果状态/日志提示用户“存在未清理的远端旧包，可在设置页运行孤儿包清理”。不建议每次应用启动静默全盘 `PROPFIND`，以免触发坚果云/Nextcloud 限流。

---

### 4.2 7za 完整打包与安全预检（`src/core/cloud-archive-7z.ts` & `src/core/archive-security.ts`）

#### 4.2.1 完整目录打包与本地瘦身保留白名单

必须严格区分以下两个集合：
1. **`preserveRelPaths: Set<string>`（本地瘦身保留白名单）**：
   - `mod.json`
   - `tags.json`
   - `.lz_images`（整目录及内部全部文件）
   - `mod.json.coverImage` 指向的相对路径（经 `resolvePathInsideRoot(modDir, resolved)` 校验在 `modDir` 内）
   - 老 Mod 自动探测的封面文件（复用 `mod-engine.ts` 的探测规则，如 `_cover.*`、`preview.*`、`cover.*` 等）
   - `preview.png.lz_bak`（若存在）
2. **`payloadRelPaths: string[]`（业务重资产集合，用于指纹与空包前置拦截）**：
   - 遍历 `modDir`（统一经 `toWinLongPath()`，忽略 `.` 开头的临时交换目录如 `.__lzt_*`、`.DS_Store`、`Thumbs.db`），剔除 `preserveRelPaths` 内的文件后得到业务文件集合（涵盖 `.ini`、`.dds`、`.ib`、`.vb`、`.buf`、`.hlsl`、`.qaqm-persistbak`、`.lz-persistbak`、`.qaqm-inibak-*` 等）。
   - **空重资产前置拦截（M3）**：若 `payloadRelPaths.length === 0` 或 `unpackedSize <= 0`，立即中止并抛出 **`CLOUD_NOTHING_TO_ARCHIVE`**（绝不生成仅含骨架文件的无意义 `.7z` 上传）。
   - **指纹计算**：`S1` 与 `contentFingerprint` 仅基于排序后的 `payloadRelPaths` 计算，确保归档后修改标签/备注/封面不会破坏指纹，也不会阻塞秒归档。
3. **`packRelPaths: string[]`（写入 `.7z` 的完整目录清单 — B1）**：
   - `packRelPaths = union(payloadRelPaths, preserveExistingFiles)` —— 即**包含 Mod 根目录下的全部业务重资产、持久化备份、以及 `mod.json`、`tags.json`、`.lz_images/`、封面、`preview.png.lz_bak`**！
   - 若 Mod 为启用态且已执行规范停用，打包前 `mod.json` 已固化 `baseMod: true`（如适用），因此 `.7z` 内部同样携带最新完整性元数据与视觉图集。

#### 4.2.2 抽离扩展 `inspectArchiveSecurity()` 签名与错误码（`src/core/archive-security.ts`）

从 `src/core/gamebanana-service.ts`（L98 `resolve7zaPath`、L119 `resolveUnrarPath`、L917 `assertNoLinksInDir`、L963 `inspectArchiveSecurity`）抽离至 `src/core/archive-security.ts`，保留向后兼容的重载以零风险兼容 `gamebanana-service.ts`：

```ts
export interface InspectArchiveSecurityOptions {
  sevenZipPath?: string | null
  format?: string                 // 默认 'zip'；传 '7z' 强制走 7za
  signal?: AbortSignal
  password?: string               // 传入时携带 `-p${password}`
  sccUtf8?: boolean               // true 时附加 `-sccUTF-8`（cloud 场景默认 true）
  maxEntries?: number             // 条目上限（cloud 传入 15_000）
  maxDepth?: number               // 路径深度上限（cloud 传入 12）
  freeDiskBytes?: number          // 所在卷剩余可用空间（由 statfs 获取）
  clusterSize?: number            // 簇大小，默认 4096
  maxDiskUsageRatio?: number      // 占盘比例阈值，默认 0.85
}

export interface InspectArchiveSecurityResult {
  safe: boolean
  entriesCount: number
  entries: Record<string, string>[]
  totalUnpackedBytes: number
  allocatedBytes: number
  maxDepthObserved: number
}

export async function inspectArchiveSecurity(
  archivePath: string,
  optionsOrSevenZipPath?: InspectArchiveSecurityOptions | string | null,
  format?: string,
  signal?: AbortSignal
): Promise<InspectArchiveSecurityResult>
```

**`7za l -slt` 执行与安全约束**：

> 默认上限作用域：旧位置签名（第二参为 `string`/`null`）的 `maxEntries`/`maxDepth` 默认不限（保持 GameBanana 既有安装行为）；仅 `options` 对象形态默认 `15_000`/`12`，调用方显式传值优先。

- **关闭 stdin 防阻塞**：必须使用 `spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true })`（或等效关闭 stdin 的子进程调用），严禁保留可写的 `stdin` 管道——否则密码错误或坏包导致 `7za` 弹 `Enter password:` 时进程将永久死锁。
- **密码与编码参数**：当 `options.password !== undefined` 时传入 `` `-p${options.password}` ``；当 `options.sccUtf8` 为 true 时传入 `'-sccUTF-8'` 与 `'-y'`；路径通过 `toWinLongPath(archivePath)` 传入（实机兼容性见 §8.1 待确认-1）。
- **日志与错误脱敏**：捕获异常或子进程 stderr 后，立即经 `redactSecretError(msg, [password])` 将 `-p...` 与密码明文替换为 `-p***`。
- **精确校验与错误码映射**：
  1. `7za` 退出码 `2` 且 stderr 命中 `Wrong password` / `Data Error in encrypted file` / `Can not open encrypted archive` → 抛出 `CLOUD_WRONG_PASSWORD`（`code = 'CLOUD_WRONG_PASSWORD'`）；其他非 `0` 退出码（含 `1` 警告）→ `CLOUD_7ZA_FAILED`。
  2. 路径穿越（`..`）、绝对路径（`/`、`\`、盘符、UNC）、ADS 冒号（`:`）、控制字符（`[\x00-\x1f]`）、符号链接/硬链接属性（`Attributes L`/`l...`/`Symbolic Link`/`Hard Link`）→ 抛出 `CLOUD_ARCHIVE_SECURITY_REJECTED`（保留 `SECURITY_*` subCode）。
  3. `entries.length > maxEntries`（默认 `15_000`）→ `CLOUD_ARCHIVE_SECURITY_REJECTED`（subCode: `SECURITY_TOO_MANY_ENTRIES`）。
  4. `depth > maxDepth`（默认 `12`）→ `CLOUD_ARCHIVE_SECURITY_REJECTED`（subCode: `SECURITY_DEPTH_EXCEEDED`）。
  5. 4KB 簇对齐占盘估算：对每个文件条目计算 `allocatedBytes += Math.ceil(size / clusterSize) * clusterSize`（文件大小 `<= 0` 或目录计 `0`）。若 `freeDiskBytes !== undefined` 且 `allocatedBytes > freeDiskBytes * maxDiskUsageRatio`（`0.85`），抛出 `CLOUD_DISK_SPACE_INSUFFICIENT`。

#### 4.2.3 精确 `7za` 命令参数模板与长路径行为

全程 `spawn(resolve7zaPath(), args, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })`：

1. **加密打包（`a`）**：
   将 `packRelPaths` 写入临时 UTF-8 无 BOM 清单文件 `listfile.txt`（置于短工作目录 `tempRoot`），避免通配符误伤或命令行长度溢出：
   ```ts
   const args = [
     'a',
     '-t7z',
     `-mx=${compressionLevel}`, // 0 | 1 | 3
     '-mhe=on',                 // 加密文件名头
     '-sccUTF-8',
     '-scsUTF-8',
     '-y',
     `-p${archivePassword}`,    // 任何日志必须经 sanitize7zArgs 替换为 -p***
     toWinLongPath(tempArchivePath),
     `@${toWinLongPath(listFilePath)}`
   ]
   ```
   - **退出码铁律**：仅 `exitCode === 0` 视为成功；`exitCode === 1`（警告，如文件被占用跳过）直接判 `CLOUD_7ZA_FAILED`，立即删除临时 `.7z` 并中止。
2. **静态安全预检（`l -slt`）**：调用 §4.2.2 `inspectArchiveSecurity(tempArchivePath, { format: '7z', password: archivePassword, sccUtf8: true, maxEntries: 15_000, maxDepth: 12, freeDiskBytes, clusterSize: 4096, signal })`。
3. **沙箱解压（`x`）**：
   ```ts
   const args = [
     'x',
     '-sccUTF-8',
     '-y',
     `-p${archivePassword}`,
     `-o${toWinLongPath(stageDir)}`,
     toWinLongPath(tempArchivePath)
   ]
   ```
   - 解压前 `<charDir>/.__lzt_stage_<shortId>` 已创建；退出码 `2` 含密码错误特征映射 `CLOUD_WRONG_PASSWORD`；其余非 `0` 映射 `CLOUD_7ZA_FAILED`。
   - **第三道防线**：解压后立即调用 `assertNoLinksInDir(stageDir)`（内部路径同样经 `toWinLongPath()` 适配）确认无任何符号链接或 NTFS Junction。
4. **`<240` 与 `>=240`/`>=260` 长路径降级说明**：Node `fs.*` 全面经 `toWinLongPath()`；若 M5 Windows 实机验证发现随包 `7za.exe` 的 `cwd` 或 `-o` 不接受 `\\?\` 长路径（见 §8.1 待确认-1），7za 解压阶段将统一先解压到短工作目录（`LocalAppData\LZ Manager\cache\cloud_tmp` 下的短路径中转），再由走 `toWinLongPath()` 的 Node 搬运或同卷 rename 进 `stageDir`。

#### 4.2.4 密码校验、脱敏与 TOCTOU 二次快照

- **密码校验**：必须满足 `password.length > 0 && !/[\r\n\0]/.test(password)`，否则返回 `CLOUD_SECRETS_MISSING` / `CLOUD_WRONG_PASSWORD`。
- **日志脱敏**：`sanitize7zArgs(args)` 与 `redactSecretError(msg, secrets)` 必须在写入日志、WAL `lastError`、IPC 错误返回前将 `-p...` 及密码原文替换为 `-p***`。
- **TOCTOU 二次快照复核**：
  - 打包前对 `payloadRelPaths` 生成快照 `S1`（经 `toWinLongPath()` 读 `lstat`，记录 `<relPath>\0<size>\0<Math.trunc(mtimeMs)>` 并计算 SHA-256 作为 `contentFingerprint`）。
  - 7za 打包退出 `0` 后立即重新生成快照 `S2`。
  - 若 `S1 !== S2`，立即删除临时 `.7z` 并返回 `CLOUD_TOCTOU_MODIFIED`。

---

### 4.3 WAL 原子持久化与 NTFS 原子交换（`src/core/cloud-wal.ts`）

#### 4.3.1 统一长路径适配与锁重试原语

WAL 文件与 NTFS 原子交换中所有 `fs.promises.*` 操作统一调用 `src/core/user-paths.ts` 导出的 `toWinLongPath()`：

```ts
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
  tx.phase = 'swapping'
  await writeWalAtomic(tx) // 写 .tmp → fsync → rename 替换

  // 移走原目录至同级备份兄弟目录 .__lzt_bak_<shortId>
  await renameWithRetry(tx.modDir, tx.backupDir)

  // 将 .__lzt_stage_<shortId> 原子重命名为原目录名（或归档停用后的 DISABLED_<folderName>）
  try {
    await renameWithRetry(tx.stageDir, tx.modDir)
  } catch (swapErr: any) {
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

  tx.phase = 'swapped'
  await writeWalAtomic(tx)
}
```

#### 4.3.3 启动崩溃自愈状态机（4 种崩溃态全覆盖，无 `queue.json`）

应用启动后由 `main/index.ts` 调用 `cloudArchiveService.recoverPendingTransactions()`，扫描 `%APPDATA%\LZ Manager\cloud-wal\tx-*.json`（纯 WAL 驱动，不设独立的 `queue.json` 重放）：

| 崩溃阶段 (`tx.phase`) | 磁盘现场特征 | 启动自愈动作 |
| :--- | :--- | :--- |
| **`preparing` / `uploading` / `staging`** | 原 `modDir` 完整无损；可能残留临时 `.7z` 或 `.__lzt_stage_<shortId>` | 删除 `tempArchivePath` 与 `stageDir`，删除 WAL；原 Mod 不受任何影响 |
| **`swapping`** | `modDir` 不存在，`backupDir` 存在，`stageDir` 存在 | 优先 `renameWithRetry(backupDir, modDir)` 恢复原状；成功后删除 `stageDir` 与 WAL；若恢复失败转入 `needs_manual_recovery` |
| **`swapped`** | `modDir` 已是目标态，`backupDir` 可能残留，`manifestCommitted` 可能为 `false` | 若 `type === 'archive'` 且 `!manifestCommitted`，按 `tx.gameId` 先 `HEAD` 确认远端 blob 存在并幂等补提交 `manifest.json`（若此时无网或凭据未就绪，保留状态并在下次连通后或提示重试）；清理 `backupDir` 与 `tempArchivePath`，关闭 WAL |
| **`needs_manual_recovery`** | 原目录与备份目录处于锁定异常态 | **绝不删除 `backupDir`**；保留 WAL 并通过 `cloud:stateChanged` 通知前端展示人工恢复横幅（提供“重试自动恢复”调用 `cloud:retryManualRecovery` 和“打开目录”按钮） |

---

### 4.4 业务编排、状态流转与并发互斥（`src/core/cloud-archive-service.ts`）

#### 4.4.1 五项前置守卫与跨游戏切游隔离语义

**五项前置守卫**：
1. **互斥锁校验**：检查主进程注入的 `isFixRunning()` 回调（修复/备份互斥）与同 `modKey` 单飞锁，冲突则返回 `CLOUD_FIX_RUNNING_CONFLICT` / `CLOUD_MOD_BUSY`。
2. **游戏运行态检查**：若 `pauseWhenGameRunning === true` 且相关游戏正在运行，任务以 `paused_by_game` 入队等待，不执行磁盘读写与上传。
3. **独立 `modRoot` 路径越界校验（B3）**：
   - 严禁调用全局单例 `modEngine.resolvePathInsideModRoot()`。
   - 必须依据任务的 `task.gameId` 从 `configStore.getGameById(task.gameId)` 读取对应的 `GameConfig.modFolderPath` 作为显式 `modRoot`。
   - 调用 `resolvePathInsideRoot(modRoot, modDir)` 断言两级 Mod 目录合法性，且通过 `fs.promises.lstat(toWinLongPath(modDir))` 确认非符号链接、确为目录。
4. **磁盘剩余空间预检（`fs.promises.statfs`）**：
   - 归档：`freeBytes >= unpackedSize * 1.1`
   - 恢复：`freeBytes >= archiveSize + unpackedSize * 1.2`
   - 不足直接返回 `CLOUD_DISK_SPACE_INSUFFICIENT`。
5. **凭据就绪校验**：确认 `cloud-secret-store` 中 WebDAV 密码与 7z 密码均已配置。

**跨游戏后台任务切游戏语义（B3）**：
- 任务创建/入队时即绑定不可变的 `gameId`、`modRootAtEnqueue`、`envRootAtEnqueue`（不随主界面切换 `activeGameId` 或 `auto-focus` 触发 `applyActiveGame()` 而改变）。
- 用户在后台任务运行期间切换激活游戏（`config:setActiveGame` 或窗口焦点自动切换）**不会中断或错位**其他游戏的进行中归档/恢复任务：所有文件操作严格限制在各自任务的 `modRootAtEnqueue` 与 `envRootAtEnqueue` 内。
- 任务终态后：**仅当 `task.gameId === configStore.getActiveGame()?.id` 时**才触发 `dispatchReloadF10`；`cloud:stateChanged` 事件携带 `gameId` 字段，前端仅在 `event.gameId === activeGameId` 时重扫当前列表与存储体检，并可在跨游戏任务完成时弹出轻量全局通知。

#### 4.4.2 双向互斥、启用态规范停用与 BaseMod 标记固化（B5）

1. **双向互斥锁协议**：
   - `cloudArchiveService` 暴露两个查询接口给 `src/main/index.ts`：
     - `isModLocked(gameId: string, modFullPath: string): boolean`（命中排队/运行中云任务，或 `needs_manual_recovery` 锁定中的目录）；
     - `hasRunningDiskTaskForGame(gameId: string): boolean`（该游戏存在正在执行本地磁盘/归档操作的云任务）。
   - **云占用 → Mod 写 IPC 阻塞**：`mods:toggle`、`mods:rename`、`mods:restoreOriginalName`、`mods:delete`、`mods:trash`、`mods:moveToCharacter`、`mods:saveMetadata`、`mods:setBroken`、`mods:setAsCover`、`mods:clearCover`、`mods:saveCoverFromData`、`mods:rollbackCover`、`mods:deleteImage`、`mods:saveIni`、`mods:translateConfig`、`mods:setVariableAlias`、`baseMod:setShaderCache` 入口先查 `isModLocked`；被占用时立即拒绝并返回 `{ success: false, errorCode: 'CLOUD_MOD_BUSY', error: '该 Mod 正在进行云端归档/恢复操作，请稍后再试' }`。
   - **云任务 ↔ 修复/回滚双向互斥**：`fix:runAll`、`fix:run-all`、`fix:runCharacter`、`fix:run-character`、`fix:runMod`、`fix:run-mod`、`iniBackup:restore`、`ini-backup:restore-mod`（`src/main/index.ts:1005-1225`）在校验 `isFixRunning` 时同步校验云任务锁（单 Mod 回滚/修复检查 `isModLocked`，全量/按角色修复检查 `hasRunningDiskTaskForGame`），冲突时拒绝；反向云任务运行前校验 `isFixRunning`，冲突则返回 `CLOUD_FIX_RUNNING_CONFLICT`。
2. **启用态 Mod 归档前规范停用与 BaseMod 固化（B5）**：
   - 若目标 Mod 当前为启用态（目录名不以 `DISABLED_` 开头），绝不允许在瘦身交换阶段直接偷偷改名绕过持久化与依赖守卫！必须在打包前走**规范停用流程**：
     1. **BaseMod 依赖守卫**：基于任务 `modRoot` 检查 `getBaseModDisableGuard(charName, rawName)`（不依赖受全局切游戏影响的 `modEngine` 单例路径，可按 `modRoot` 独立实例化或调用纯逻辑）。若 `guard?.needsConfirm === true`（且未传强制确认参数），按 §8.3 待确认-3 门禁处理（推荐默认：返回 `CLOUD_BASE_MOD_CONFIRM_REQUIRED` 附带 `dependents` / `namespace` 由前端弹窗确认）。
     2. **目录规范停用与 Persist Bridge 快照**：将目录重命名为 `DISABLED_<rawName>`，按任务 `envRootAtEnqueue` 复用 `mod-engine.ts:615-624` 同款逻辑执行 `persistBridgeManager.syncModPersistOnToggle(envRoot, modRoot, disabledPath, false)` 与 `pruneCache`，将游戏内生效数值安全快照进持久化状态后再进入下一步打包。
   - **BaseMod 显式固化**：打包前执行 `detectBaseMod`（识别 `ShaderCacheSettings.ini` 与 namespace，或原有 `mod.json.baseMod === true`）；若判定为基底 Mod，立即将 `baseMod: true` 写入 `mod.json`（保留至本地骨架、`metaSnapshot.baseMod` 及 `.7z` 内部），彻底解决 `mod-storage-inspector.ts:189`（`meta.explicitBaseMod || this.hasShaderCacheIni(modDir)`）在瘦身移出 `.ini` 后丢失 `isBaseMod` 标记的缺陷。
3. **`tags.json` 统一双写与标脏（B5）**：
   - 将 `src/core/mod-engine.ts` 中的 `writeCompatTagMetadata()`（L109-117）设为所有写 `tags.json` 路径（`setModAppearanceSection` L1506、`setModBrokenStatus` L1251 以及换机骨架创建）的唯一写辅助函数，保证 `qaqm`（权威兼容字段）与 `lz`（镜像字段）同步双写，同时保留顶层 `tags` 数组（`broken` 等 UI 标签）。
   - 统一标脏函数 `markCloudMetaDirtyIfTracked(modDir)`：当 `mod.json` 存在 `cloudArchive` 字段时，在 `saveModMetadata`、`setModBrokenStatus`、`setModAppearanceSection`、`setAsCoverImage`、`clearCoverImage`、`saveCoverFromDataUrl`、`rollbackCover`、`deleteModImage`（若删掉的是封面）执行后，统一更新 `cloudArchive.metaDirty = true` 与 `cloudArchive.metaUpdatedAt = new Date().toISOString()`，并在 `autoSyncMetaOnChange === true` 时触发 10s 防抖 `cloud:syncDirtyMeta`。

#### 4.4.3 归档 / 秒归档 / 二次归档流转

1. 执行五项前置守卫 → 若为启用态先走 §4.4.2 规范停用流程，并按需固化 `mod.json.baseMod = true`。
2. 扫描本地文件，划分 `preserveRelPaths` 与 `payloadRelPaths`；若无重资产立即返回 `CLOUD_NOTHING_TO_ARCHIVE`。计算业务快照 `S1` 与 `contentFingerprint`。
3. **秒归档判定**（非 `forceReupload` 且本地 `mod.json.cloudArchive?.status === 'local_synced'`）：
   - 若 `contentFingerprint === cloudArchive.contentFingerprint`，发起 `HEAD blobs/<archiveId>.7z` 校验 `200 OK` 且 `Content-Length === cloudArchive.archiveSize`。
   - 命中则跳过打包与上传，直接进入步骤 6（构造瘦身骨架 → WAL 原子交换 → 提交清单）。
4. **新包/二次归档**：
   - 签发全新 `archiveId = crypto.randomUUID()`（绝不覆写旧 blob）。
   - 生成完整打包清单 `packRelPaths`（**包含重资产与全部元数据/图片资产**），执行 7za 加密打包 → 二次快照 `S2` TOCTOU 复核 → 计算 `.7z` 的 `archiveSha256` 与 `archiveSize`。
5. **上传与远端验真**：
   - `node:http`/`node:https` 流式限速 + 显式 `Content-Length` `PUT` 至 `<gameId>/blobs/<archiveId>.7z`。
   - 上传完成后发起 `HEAD` 校验远端存在且 `Content-Length === archiveSize`。
6. **本地瘦身原子交换**：
   - 在同级目录创建 `.__lzt_stage_<shortId>`，仅复制 `preserveRelPaths`（`mod.json`、`tags.json`、`.lz_images/`、封面、`preview.png.lz_bak`），并在新 `mod.json` 中写入 `cloudArchive`（`status: 'archived'`, `metaDirty: false`）。
   - 执行 `atomicSwapModDir(tx)`（目标目录名必为 `DISABLED_<folderName>`）。
7. **提交清单与清理**：
   - 调用 `commitManifestAtomic()` 写入远端 `manifest.json`（含完整 `metaSnapshot`），标记 `tx.manifestCommitted = true`，清理 `backupDir` 与临时 `.7z`，删除 WAL。
   - 若为二次归档且存在旧 `oldArchiveId`（且不同于新 `archiveId`），异步 `DELETE blobs/<oldArchiveId>.7z`（失败仅记日志并可由 §4.1.5 孤儿清理兜底，不影响主流程）。

#### 4.4.4 一键恢复与本地元数据优先覆盖合并（B1）

1. 从本地 `mod.json.cloudArchive`（或缓存清单）读取 `archiveId`、`archiveSha256`、`archiveSize`、`unpackedSize`。
2. 五项前置守卫通过后，流式下载 `blobs/<archiveId>.7z` 至 `tempArchivePath`，同步计算 SHA-256；若与 `archiveSha256` 不一致，立即删除临时包返回 `CLOUD_SHA256_MISMATCH`。
3. 执行三道安全防线（`inspectArchiveSecurity` 传 `password`/`sccUtf8`/`maxEntries=15000`/`maxDepth=12`/`freeDiskBytes`/`clusterSize=4096` → 沙箱解压至 `.__lzt_stage_<shortId>` → `assertNoLinksInDir(stageDir)`）。
4. **本地用户数据优先合并（保证不覆盖本地最新元数据）**：
   - 将当前本地骨架目录中的 `mod.json`、`tags.json`、`.lz_images/`、封面文件、`preview.png.lz_bak` **优先复制覆盖到 `stageDir`**（因为 `.7z` 内打包了归档时的历史元数据，此步强制用本地最新版本胜出，确保归档后本地修改过的标签、备注、自定义封面、失效标记完全保留）。
   - 更新 `stageDir/mod.json` 中 `cloudArchive.status = 'local_synced'`（保留用户的 `metaDirty` 状态以便后续继续自动同步）。
5. 执行 `atomicSwapModDir(tx)`（恢复到当前的 `DISABLED_<folderName>` 路径，不擅自启用），清理 `backupDir` 与临时包，删除 WAL，广播 `cloud:stateChanged`（附 `gameId`）。

#### 4.4.5 换机索引重建、冲突保护与 `coverFileName` 防穿越（B1 + Minor）

1. 拉取远端 `manifest.json`（404 与损坏严格区分，见 §4.1.4）。
2. 遍历所有 `deleted !== true` 的条目：
   - 对 `metaSnapshot.coverFileName` 进行路径安全正规化校验：统一 `/` 分隔符、拒绝绝对路径/盘符/UNC/`..` 段/控制字符，校验 `resolvePathInsideRoot(modDir, path.join(modDir, coverFileName))` 不为 `null`；非法则丢弃该字段并记警告。
   - 检查本地 `<modRoot>/<characterName>/<folderName>` 与 `DISABLED_<folderName>`（经 `toWinLongPath`）：
     - **本地不存在**且 `createSkeletons === true`：创建 `DISABLED_<folderName>`，写入 `mod.json`（还原 `metaSnapshot` 全部字段含 `name`/`originalName`/`baseMod`/`modBroken`/`brokenReason`/`brokenDate`/`coverImage` 及 `cloudArchive.status = 'archived'`）及 `tags.json`（通过 `writeCompatTagMetadata` 同步写入 `qaqm` 与 `lz` 字段及 `tags` 数组），计入 `added`。
     - **本地已存在**：绝不覆盖或清空本地目录；计算业务文件指纹：
       - 指纹一致 → 静默写入 `cloudArchive.status = 'local_synced'`，计入 `linked`。
       - 指纹不一致 → 不改动磁盘，将条目推入 `conflicts[]` 返回前端由用户决策。

#### 4.4.6 已归档/已同步 Mod 的改名、移动与删除契约（B6 + §8.3 门禁联动）

> **门禁说明**：以下给出工程完整契约（含推荐默认方案与备选方案的精确接口设计），最终启用哪一分支必须在 **M3 开工前由维护者按 §8.3（待确认-3）拍板**。

1. **改名（`mods:rename` / `mods:restoreOriginalName`）与跨角色移动（`mods:moveToCharacter`）**：
   - **推荐默认方案（仅对 `archived` 阻断，对 `local_synced` 允许并迁移远端键）**：
     - 当 `mod.json.cloudArchive?.status === 'archived'`：直接拦截返回 `{ success: false, errorCode: 'MOD_CLOUD_ARCHIVED', error: '该 Mod 仅保留本地骨架，请先从云端恢复后再重命名或移动' }`（理由：空骨架改名若遇离线会造成本地与远端 `modKey` 分裂，后续换机同步会复活旧条目）。
     - 当 `mod.json.cloudArchive?.status === 'local_synced'`：允许本地改名/移动。因远端 `blobs/<archiveId>.7z` 为 UUID 不可变对象，**无需重传 `.7z`**，仅调用 `migrateManifestKey(gameId, oldModKey, newChar, newFolder, newDisplayName)` 在 `commitManifestAtomic` 内执行原子切换：向 `oldModKey` 写入软删除墓碑 `{ ...oldEntry, deleted: true, deletedAt: now }`，同时向 `newModKey` 写入继承原 `archiveId`/`archiveSha256`/`archiveSize`/`contentFingerprint` 的新条目；若此时离线或云未配置，在 `mod.json.cloudArchive` 记录 `pendingKeyMigrationFrom = oldModKey` 与 `metaDirty = true`，下次执行 `cloud:syncDirtyMeta` 时一并完成旧键墓碑提交与新键写入。
   - **备选方案（在 §8.3 对比）**：允许无论 `archived`/`local_synced` 均直接改名移动（联网时强迁 manifest，无网拒绝）；或全部入云 Mod 一律禁止直接改名移动（须先解除云端绑定）。
2. **删除含 `cloudArchive` 的目录（`mods:delete` / `mods:trash`）**：
   - **推荐默认方案（二选一弹窗 + 主进程防呆拦截）**：
     - 渲染层触发删除（Mod 列表、详情页、存储体检）前，若识别 `mod.cloudStatus` 存在，弹出二选一确认对话框：
       - **选项 A「仅删除本地（保留云端归档）」**：调用 `mods:delete/trash(modFullPath, { cloudDeleteMode: 'local_only' })` 直接移除本地目录；远端清单与 `.7z` 完好保留，后续可拉取重建。
       - **选项 B「同时删除本地与云端归档」**：调用 `cloud:deleteRemoteArchive({ gameId, modId, deleteLocalSkeleton: true })`（先提交远端 `deleted: true, deletedAt` 墓碑并尝试 `DELETE blobs/<archiveId>.7z`，确认清单提交成功后再安全删除本地目录，避免远端失败而本地已删导致孤儿残留）。
     - **主进程防呆兜底**：`mods:delete` 与 `mods:trash`（`src/main/index.ts:1570-1593`）新增可选参数 `options?: { cloudDeleteMode?: 'local_only' | 'local_and_remote' }`。若检测到目标 `mod.json` 含 `cloudArchive` 且调用方未传入合法 `cloudDeleteMode`，主进程直接拦截返回 `{ success: false, errorCode: 'MOD_CLOUD_DELETE_CONFIRM_REQUIRED', needsCloudConfirm: true, error: '该 Mod 已关联云端归档，请确认是否同步删除云端数据' }`。

---

### 4.5 后台调度与游戏运行态监测（`src/main/cloud-game-watcher.ts`）

- **严禁复用 `GameFocusService` 做运行态判定**：`GameFocusService` 仅监听前台窗口焦点且缺失 Helper 时会回退 `isGame: true`，不能代表进程是否存活。但**必须复用 `gameFocusService.getCandidateProcessNames(g)` 获取候选进程列表**。
- **实现规则（B3）**：
  - 严格使用 `GameConfig` 真实进程探测链路，不引入未定义的进程名配置字段。
  - 仅当云任务队列非空且 `config.cloudArchive.pauseWhenGameRunning === true` 时，启动 5 秒轮询定时器：
    1. 收集待监测的游戏配置集合：`targetGames = unique([activeGame, ...queuedOrRunningTaskGames])`（由 `configStore.getGameById()` 读取，确保用户游玩 A 游戏时能暂停 B 游戏的后台大任务）。
    2. 对每个 `g` 收集真实候选进程名：
       ```ts
       const candidates = gameFocusService.getCandidateProcessNames(g)
       const fallbackExe = g.gamePath ? path.basename(g.gamePath) : ''
       const names = candidates.length > 0 ? candidates : (fallbackExe ? [fallbackExe] : [])
       ```
       合并去重后单次调用 `await gameLauncher.isGameRunning(allCandidates)`（`src/core/game-launcher.ts:720` 已支持 `string[]` 单次 `tasklist` 匹配）。
    3. 检测到 `true`：立即将队列置为 `pausedByGame = true`，中止当前活跃上传/下载流（已上传部分不提交清单，恢复后重传）。
    4. 检测到 `false`：计数器 `consecutiveNotRunning++`，仅当连续 2 次（累计 10 秒）均为 `false` 时才重置 `pausedByGame = false` 并恢复队列调度，防止启动器切进程抖动。
    5. 队列清空后自动 `clearInterval` 释放定时器。

---

## 5. 现有 7 大子系统的精确代码级改造清单

| # | 文件路径与精确符号锚点 | 现状问题 | 精确改造方案 |
| :--- | :--- | :--- | :--- |
| **1** | `src/core/mod-storage-inspector.ts`<br>· `inspectAll()` (L189, L207)<br>· `readModMeta()` (L316)<br>· `ModStorageEntry` / `ModStorageReport` (`types.ts`:L558, L585) | ① L207 `emptyShell: stats.iniCount === 0 && !isBaseMod` 会误判已归档骨架为“空壳垃圾”；<br>② L189 `isBaseMod = meta.explicitBaseMod \|\| this.hasShaderCacheIni(modDir)` 在瘦身移出 `.ini` 后若无 `baseMod=true` 会丢失基底标记 | (a) `readModMeta()` (L316) 额外读取 `cloudArchived: parsed?.cloudArchive?.status === 'archived'` 与 `cloudArchivedSize`；<br>(b) L207 改为 `emptyShell: stats.iniCount === 0 && !isBaseMod && !meta.cloudArchived`；<br>(c) L189 配合 B5 归档前固化的 `mod.json.baseMod = true` 保持 `isBaseMod` 准确；<br>(d) `ModStorageEntry` 新增 `cloudArchived?: boolean` / `cloudArchivedSize?: number`，`ModStorageReport` 新增 `cloudArchivedCount` / `cloudSavedBytes` |
| **2** | `src/core/mod-engine.ts`<br>· `scanMods()` (L300)<br>· `toggleMod()` (L565)<br>· `renameMod()` (L723) / `restoreOriginalModName()` (L814) / `moveModToCharacter()` (L838)<br>· 元数据/标签/封面/INI 写方法 (L1197, L1232, L1492, L1553, L1572, L1643, L1666, L1702)<br>· `ToggleModResult` (`types.ts`:L408) | ① 扫描可能受命名干扰；<br>② 允许直接启用已归档 Mod（游戏加载空目录）；<br>③ `setModBrokenStatus` (L1251) 未走 `writeCompatTagMetadata` 双写 `qaqm`/`lz`；<br>④ 元数据/封面写入未统一标 `metaDirty`；<br>⑤ 改名/移动未感知云归档契约 | (a) `scanMods()` (L300) 与目录扫描确认忽略 `.lz_cloud_tmp` 及所有 `.` 开头临时目录（含 `.__lzt_stage_*`、`.__lzt_bak_*`）；<br>(b) 读取 `mod.json.cloudArchive` 投影到 `ModItem.cloudStatus` / `cloudArchivedSize` / `cloudArchiveId`；<br>(c) `toggleMod()` (L565) 启用分支拦截 `cloudStatus === 'archived'`，返回 `{ success: false, errorCode: 'MOD_CLOUD_ARCHIVED', error: '该 Mod 已云端归档，请先从云端恢复' }`（`ToggleModResult` 同步补 `errorCode`）；<br>(d) 统一 `setModBrokenStatus`、`setModAppearanceSection` 使用 `writeCompatTagMetadata()` 双写 `qaqm`/`lz`，并在全部元数据/封面写方法末调用 `markCloudMetaDirtyIfTracked()` 置 `metaDirty = true` 与更新 `metaUpdatedAt`；<br>(e) `renameMod` / `restoreOriginalModName` / `moveModToCharacter` 按 §4.4.6（待 §8.3 拍板）拦截 `archived` 或联动迁移 `local_synced` 的 `modKey` |
| **3** | `src/core/preset-plan.ts`<br>· `PresetPlanAction` / `PresetPlan` / `planPresetApply()`<br>`src/core/preset-engine.ts`<br>· `PresetEngine` / `applyPreset()` / `pruneMissingRefs()` | 预设包含已归档 Mod 时直接生成 `enable` 任务导致失败；`PresetEngine` 无云恢复注入接口与汇总字段 | (a) `PresetPlanAction` 新增 `'archived-needs-restore'`，`PresetPlan` 新增 `archivedToRestore: PresetModRef[]`；`planPresetApply()` 识别 `cloudStatus === 'archived'` 收归 `archivedToRestore` 且 `match` 要求 `archivedToRestore.length === 0`；<br>(b) `PresetEngine` 构造/注入可选 `RestoreModHandler` 解耦调用（等待任务终态，处理超时/取消/`paused_by_game`）；<br>(c) `applyPreset()` 支持 `archivedStrategy?: 'restore-first' | 'skip'`；`PresetApplyResult` 扩展 `restored`/`restoreFailed`/`skippedArchived`；`fullyApplied` 严格要求 `restoreFailed.length === 0 && skippedArchived.length === 0`（不达标绝不写 `activePresetId`/`lastAppliedAt`）；`pruneMissingRefs()` 保留已归档骨架 |
| **4** | `src/core/gamebanana-service.ts` → `src/core/archive-security.ts` | `resolve7zaPath()` (L98)、`resolveUnrarPath()` (L119)、`assertNoLinksInDir()` (L917)、`inspectArchiveSecurity()` (L963) 耦合在 GameBanana 服务内，签名缺少密码/深度/条数/簇对齐/关 stdin | 抽离至 `src/core/archive-security.ts` 并导出扩展签名（`InspectArchiveSecurityOptions`）；`gamebanana-service.ts` 与 `cloud-archive-7z.ts` 共同引用（向后兼容位置参数重载，旧调用零破坏） |
| **5** | `src/main/index.ts`<br>· `APP_CONFIG_KEYS` (L634)<br>· `isFixRunning` (L200, L1005-1215)<br>· `mods:*` 写 IPC (L1503-1617)<br>· `presets:apply` (L1790)<br>· `overlayManager.getWindow()` | 白名单未放行 `cloudArchive`；缺少双向互斥；`mods:delete`/`trash` 直删本地不感知云端；未触发启动 WAL 自愈；未注入代理隧道 | (a) 将 `'cloudArchive'` 加入 `APP_CONFIG_KEYS` 并清洗；<br>(b) 封装双向互斥守卫：`isFixRunning` 与 `cloudArchiveService.isModLocked`/`hasRunningDiskTaskForGame` 相互检查阻塞全部 Mod 写 IPC、修复与回滚 IPC；<br>(c) `mods:delete` / `mods:trash` 检测 `cloudArchive` 缺省确认时返回 `MOD_CLOUD_DELETE_CONFIRM_REQUIRED`；<br>(d) 向 `cloud-webdav.ts` 注入 `session.defaultSession.resolveProxy`（不影响 `http-client.ts` 的 `setHttpFetch`），向 `PresetEngine` 注入 `RestoreModHandler`；<br>(e) 主窗口就绪后调用 `recoverPendingTransactions()`，注册第 6 节全部 12 个 `cloud:*` IPC 并同步广播至主窗口与 `overlayManager.getWindow()` |
| **6** | `src/preload/index.ts` (L31-365)<br>`src/renderer/types.d.ts` (L1-21) | `flairxApi` 尚未暴露 `cloud` 子命名空间 | 在 `src/preload/index.ts` 的 `flairxApi` 内新增 `cloud: { ... }`（暴露第 6 节 12 个 `invoke` 方法与 2 个事件订阅，返回卸载函数），经现有 `contextBridge.exposeInMainWorld('lz', flairxApi)` 与 `'flairx'` 同时挂为 **`window.lz.cloud`** 与 **`window.flairx.cloud`**；`LZApi` / `FlairXApi` 自动继承类型；`src/renderer/types.d.ts` **严格维持无顶层 `import/export` 环境声明文件形态** |
| **7** | `src/renderer/`（主界面 + Overlay 悬浮窗） | 缺少云归档设置、卡片角标/进度、删档弹窗、孤儿清理、人工恢复横幅 | (a) 设置页新增“云端冷归档”面板（后端模式、WebDAV URL/目录/用户名、密码状态独立框、限速、压缩等级、6 步连通测试、换机拉取清单、**远端孤儿包扫描清理入口**）；<br>(b) Mod 卡片新增云端角标（已归档/云端已备份）、菜单“云端归档”/“从云端恢复”/“删除云端归档”、卡片进度条；删除含云归档 Mod 弹二选一确认框；启用态 BaseMod 归档遇依赖弹二次确认；<br>(c) 预设应用弹窗展示 `archivedToRestore`，支持“先恢复并应用”与“跳过已归档项”；<br>(d) 悬浮窗识别 `cloudStatus === 'archived'` 禁用直接切换并提示前往主界面恢复；<br>(e) 顶部新增 `needs_manual_recovery` 异常恢复横幅（调用 `cloud:retryManualRecovery` 与打开目录） |

---

## 6. IPC 通信契约与 Preload 接口映射

所有 `invoke` 通道统一返回 `{ ok: true, data: T } | { ok: false, code: CloudErrorCode, message: string, data?: any }`，严禁透传密码明文或内部堆栈。前端统一经 **`window.lz.cloud.*`** 或 **`window.flairx.cloud.*`** 调用：

| 通道名 | Preload 方法 (`flairxApi.cloud.*`) | 入参 | 返回值 `data` / 事件载荷 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `cloud:getSecretStatus` | `getSecretStatus()` | 无 | `CloudSecretStatus` | 查询 WebDAV/7z 密码是否已保存及 `safeStorage` 可用性 |
| `cloud:setSecrets` | `setSecrets(payload)` | `{ webdavPassword?: string; archivePassword?: string }` | `{ updated: boolean }` | 写入/更新加密凭据；传空串清除对应凭据 |
| `cloud:testConnection` | `testConnection(payload)` | `{ configOverride?: Partial<CloudArchiveConfig>; tempWebdavPassword?: string }` | `{ ok, latencyMs, supportsMove, supportsRange, steps: { name, ok, detail? }[] }` | 6 步连通性与能力探针（支持保存前测试） |
| `cloud:archiveMod` | `archiveMod(payload)` | `{ gameId: string; modId: string; forceReupload?: boolean; confirmDisableBaseMod?: boolean }` | `{ taskId: string }`（或需确认时返回 `CLOUD_BASE_MOD_CONFIRM_REQUIRED` 附带依赖） | 入队归档（自动判定秒归档或完整归档） |
| `cloud:restoreMod` | `restoreMod(payload)` | `{ gameId: string; modId: string }` | `{ taskId: string }` | 入队恢复 |
| `cloud:deleteRemoteArchive` | `deleteRemoteArchive(payload)` | `{ gameId: string; modId: string; deleteLocalSkeleton?: boolean }` | `{ deleted: boolean }` | 写远端软删除墓碑并删 `blobs/<archiveId>.7z`；可选同步删本地目录 |
| `cloud:pullManifest` | `pullManifest(payload)` | `{ gameId: string; createSkeletons: boolean }` | `{ added: number; linked: number; conflicts: { modKey: string; reason: string }[]; revision: number }` | 拉取清单并执行换机重建与冲突报告 |
| `cloud:syncDirtyMeta` | `syncDirtyMeta(payload)` | `{ gameId: string }` | `{ syncedCount: number }` | 批量同步本地 `metaDirty === true` 的元数据（含离线键迁移） |
| `cloud:cleanupOrphanBlobs` | `cleanupOrphanBlobs(payload)` | `{ gameId: string; dryRun?: boolean; ignoreGraceWindow?: boolean }` | `{ scannedCount: number; orphanCount: number; deletedCount: number; skippedRecentCount: number; freedBytes: number; errors: string[] }` | 按 `manifest.json` 差集扫描并清理远端孤儿 `.7z` |
| `cloud:retryManualRecovery` | `retryManualRecovery(payload)` | `{ txId: string }` | `{ recovered: boolean }` | 对 `needs_manual_recovery` 的 WAL 事务重试自动恢复 |
| `cloud:getQueueState` | `getQueueState(payload?)` | `{ gameId?: string }` | `{ pausedByGame: boolean; tasks: CloudTaskState[]; manualRecoveries: WalRecoveryItem[] }` | 查询队列、游戏暂停态与待人工恢复项 |
| `cloud:cancelTask` | `cancelTask(payload)` | `{ taskId: string }` | `{ cancelled: boolean }` | 取消排队/进行中任务（已进入 `swapping` 不可中止） |
| `cloud:progress` | `onProgress(cb)` | 订阅回调 | `CloudTaskState` | Main → Renderer，200ms 节流推送至主窗口与悬浮窗 |
| `cloud:stateChanged` | `onStateChanged(cb)` | 订阅回调 | `{ gameId: string; reason: 'archived' \| 'restored' \| 'manifest_pulled' \| 'wal_recovered' \| 'manual_recovery_needed' \| 'remote_deleted'; affectedModIds: string[] }` | Main → Renderer，通知前端按 `gameId` 刷新列表/预设/体检 |

---

## 7. 分阶段里程碑（M1–M5）、SemVer 评估与 Vitest 强制验收矩阵

### 7.1 分阶段实施计划与工程纪律

**实施纪律（全程强制执行）**：
- **按子步骤独立提交**：每个独立子功能完成即立即提交（Conventional Commits + 中文描述），不攒大提交，防止同一文件 hunk 混杂。
- **开发期间严禁改版本号**：`package.json` / `package-lock.json` 与 `UPDATE_NOTES` 在全部验收通过并确认发版前保持 `1.5.0` 不变。
- **每提交前独立四项全检**：每次提交前必须独立跑通 `npm test`、`npm run typecheck`、`npm run lint`、`npm run build`。

| 阶段 | 前置依赖 / 门禁 | 核心交付物 | 阶段验收命令 |
| :--- | :--- | :--- | :--- |
| **M1（基础设施与协议层）** | 无 | `types.ts`、`user-paths.ts`（含 `resolvePathInsideRoot`、`toWinLongPath`，无 `queue.json`）、`cloud-secret-store.ts`、`cloud-webdav.ts`（统一 `node:http`/`node:https`、显式 `Content-Length`、双阶段超时、Proxy 隧道、手动重定向、6 步探针、`manifest` 404/损坏区分与三路合并、孤儿 `blobs/` 差集清理）、核查 `vite.config.main.ts` `external` | `npm test` / `typecheck` / `lint` / `build` + T1–T7, T23 |
| **M2（安全打包与崩溃自愈层）** | 依赖 M1 | 抽离扩展 `src/core/archive-security.ts`（改签名为 `InspectArchiveSecurityOptions`、关 stdin、密码脱敏）、`cloud-archive-7z.ts`（完整目录打包、空重资产 `CLOUD_NOTHING_TO_ARCHIVE`、退出码 2 映射 `CLOUD_WRONG_PASSWORD`、TOCTOU、`-sccUTF-8`）、`cloud-wal.ts`（`.__lzt_stage_<shortId>`、全路径 `toWinLongPath`、5 次重试、4 崩溃态自愈） | `npm test` / `typecheck` / `lint` / `build` + T8–T14, T21, T22 |
| **M3（业务编排与子系统耦合）** | 依赖 M1+M2；**开工前门禁：须完成 §8.3（待确认-3）三项产品策略拍板** | `cloud-archive-service.ts`（跨游戏隔离、双向锁、规范停用+BaseMod 固化）、`cloud-game-watcher.ts`（真实进程名 API）、`mod-storage-inspector.ts`、`mod-engine.ts`（`tags.json` 统一双写+标脏+已归档改名/移动契约）、`preset-plan.ts`、`preset-engine.ts`（`RestoreModHandler` 注入、`fullyApplied`）、`src/main/index.ts`（`APP_CONFIG_KEYS`、双向互斥、删档二选一拦截、12 个 IPC） | `npm test` / `typecheck` / `lint` / `build` + T15–T20, T24 |
| **M4（Preload 与前端交互）** | 依赖 M3 | `preload/index.ts`（`flairxApi.cloud` ↔ `window.lz.cloud` / `window.flairx.cloud`）、`renderer/types.d.ts`（无顶层 import/export）、设置页（含孤儿清理）、Mod 卡片角标/菜单/进度/删档二选一弹窗/BaseMod 依赖确认弹窗、预设恢复确认弹窗、悬浮窗拦截提示、人工恢复横幅 | `npm test` / `typecheck` / `lint` / `build` + 渲染层手工链路核验 |
| **M5（自动化验收与真机压测）** | 依赖 M4；**实机门禁：完成 §8.1（待确认-1）与 §8.2（待确认-2）** | 跑通全部 T1–T24 Vitest 用例；在 Windows 实机验证随包 `7za.exe` 参数与长路径、标准 WebDAV 与 OpenList+115 大包（`>500MB`）断网/强杀进程/换机重建 | `npm test` / `typecheck` / `lint` / `build` + M5 实机测试报告 |

### 7.2 SemVer 版本号影响评估（仅评估不修改）

- **当前版本**：`1.5.0`。
- **破坏性判定**：**非破坏性变更**。`AppConfig.cloudArchive`、`mod.json.cloudArchive`、`ModItem`/`ModDetailedInfo`/`PresetApplyResult`/`ToggleModResult`/`ModStorageEntry`/`ModStorageReport` 均采用向后兼容的可选/增量字段扩展；本地 `%APPDATA%\LZ Manager` 目录布局与既有 `config.json`/`presets.json` 完全兼容。
- **建议进位位**：**次位（Minor，`1.5.0` → 预计 `1.6.0`）**（依据 `AGENTS.md`：新增冷归档完整功能、新增设置/卡片/预设弹窗交互）。本阶段仅作评估，开发与测试期**严禁改动版本号**，待全量验收通过准备发版时再统一执行 bump 与更新 `UPDATE_NOTES`。

### 7.3 回滚与幂等策略

- **单事务回滚**：打包/上传/下载/安全预检任何一步失败，原 `modDir` 未动，直接清理临时 `.7z` 与 `.__lzt_stage_<shortId>` 并删除 WAL；目录原子交换若第二重 `rename` 失败自动回滚 `backupDir → modDir`，双失败进入 `needs_manual_recovery` 并锁死保护 `backupDir` 不被清理。
- **幂等重试**：远端 blob 按 UUID 不可变，重启在 `swapped` 态若检测到 `manifestCommitted === false`，先 `HEAD` 验真再走 `commitManifestAtomic`（三路合并基于 `modKey` 与单调时间戳），重复执行不产生重复条目也不丢失并发设备修改。
- **特性开关降级**：将 `config.cloudArchive.enabled` 置 `false` 即关闭归档入口；已恢复为 `local_synced` 或从未归档的 Mod 与常规本地 Mod 无任何行为差异。

### 7.4 Vitest 强制验收矩阵（T1–T24）

| 编号 | 测试用例 | 验证目标与断言标准 |
| :--- | :--- | :--- |
| **T1** | `APP_CONFIG_KEYS` 白名单持久化 | 调用 `config:updateApp` 更新 `cloudArchive` 全字段并混入非法密码键，重载 `ConfigStore` 后合法字段完整保留且密码键被清洗丢弃 |
| **T2** | 凭据隔离与日志脱敏 | `cloud-secrets.bin` 加密落盘；`config.json`、`mod.json`、`manifest.json`、WAL 与所有日志/错误对象中均不含密码明文、`passwordKeyHint` 或未脱敏 `-p` 参数 |
| **T3** | RFC 3986 分段编码与 XML 归一化 | 含空格、中文、`#`、`%`、`()` 的角色名与 Mod 名正确分段编码上传，且 `PROPFIND` `<href>` 解析精确匹配 |
| **T4** | 异源 302 重定向策略 | `standard_webdav` 跨 Origin 重定向时剥离 `Authorization`/`Cookie`；`openlist_115` 跨 Origin 302 直接返回 `CLOUD_CROSS_ORIGIN_REDIRECT` |
| **T5** | `node:http/https` 显式长度、代理隧道、回环直连与双阶段超时 | 上传携带显式 `Content-Length` 非 chunked；`127.0.0.1`/`localhost`/`::1` 跳过 `resolveProxy`；`openlist_115` 对 `100MB`/`2GB`/`10GB` 计算的 `finalizeTimeoutMs` 严格落在 `[600_000, 3_600_000]`；发送期停滞与收尾期分离互不误杀 |
| **T6** | `manifest.json` 并发三路合并、404 与损坏分离 | 首次 HTTP 404 返回空清单不报错；HTTP 200 坏 JSON 回退 `manifest.prev.json` 或抛 `CLOUD_MANIFEST_CORRUPTED`；设备 A/B 并发合并双方条目保留且 `revision` 单调递增 |
| **T7** | 不支持 `MOVE` 后端的安全降级 | `supportsMove === false` 时严格按先 `PUT manifest.prev.json`（确认 2xx）再 `PUT manifest.json` 顺序执行 |
| **T8** | 7za 退出码、关 stdin 与密码错误码 | `exitCode === 1` 判 `CLOUD_7ZA_FAILED`；`exitCode === 2` 含密码错误特征判 `CLOUD_WRONG_PASSWORD` 且子进程不卡死；`-sccUTF-8` 下中文/日文/符号路径无乱码 |
| **T9** | 完整目录打包、本地骨架与空重资产拦截 | `.7z` 完整包含重资产、持久化备份与 `mod.json`/`tags.json`/`.lz_images/`/封面/`preview.png.lz_bak`；瘦身本地仅留轻骨架；纯改标签不改 `contentFingerprint`；无重资产目录前置拦截返回 `CLOUD_NOTHING_TO_ARCHIVE` |
| **T10** | TOCTOU 二次快照防撕裂 | 打包过程中修改源文件，完成后快照比对不一致，立即删临时包并返回 `CLOUD_TOCTOU_MODIFIED` |
| **T11** | 解压三道防线拦截 | 分别构造路径穿越、`entryCount > 15000`、`maxDepth > 12`、4KB 簇对齐超限与符号链接归档包，全部在原子交换前被 `CLOUD_ARCHIVE_SECURITY_REJECTED` / `CLOUD_DISK_SPACE_INSUFFICIENT` 拦截 |
| **T12** | SHA-256 校验失败保护 | 篡改远端 `.7z` 任意 1 字节，恢复流校验失败返回 `CLOUD_SHA256_MISMATCH` 并删除临时包，本地骨架原封不动 |
| **T13** | WAL 4 种崩溃态启动自愈 | 分别注入 `staging`、`swapping`、`swapped`、`needs_manual_recovery` 断点，重启调用 `recoverPendingTransactions()` 严格按 §4.3.3 恢复，且 `needs_manual_recovery` 绝不删 `backupDir` |
| **T14** | NTFS 锁重试与 `toWinLongPath` 全链路 | 模拟前 3 次 `EBUSY` 第 4 次成功，指数退避重试通过；路径 `>= 240` 字符时指纹扫描、复制、WAL 交换与 7za 调用统一经过 `toWinLongPath` 处理 |
| **T15** | 秒归档与二次归档不可变对象 | 指纹未变且远端 `HEAD` 匹配时跳过打包上传；修改业务文件后二次归档签发全新 `archiveId`，不覆写旧 `.7z` |
| **T16** | 恢复时本地最新元数据优先合并 | 归档后在本地修改标签（`qaqm`/`lz` 双写）、备注、封面与失效状态，恢复解压完整 `.7z` 至 `stageDir` 后本地骨架优先覆盖 `stageDir`，旧包体元数据绝不覆写本地最新修改 |
| **T17** | 换机重建、`coverFileName` 防穿越与冲突保护 | 新设备拉取清单生成 `DISABLED_<folderName>` 骨架（还原 `originalName`/`baseMod`/`modBroken` 等完整快照）；非法 `../` `coverFileName` 被拒；本地存在同名差异 Mod 时绝不覆盖并上报 `conflicts[]` |
| **T18** | `ModStorageInspector` 空壳豁免与 BaseMod 保持 | 已归档 Mod 目录 `iniCount === 0` 时，`entry.flags.emptyShell` 为 `false` 且不在 `report.emptyShells`；归档前固化的 `baseMod=true` 在瘦身后仍保持 `isBaseMod === true` |
| **T19** | `ModEngine`、`PresetEngine` 解耦与 `fullyApplied` | 扫描器忽略 `.lz_cloud_tmp` 与 `.__lzt_*`；启用已归档 Mod 返回 `MOD_CLOUD_ARCHIVED`；注入 `RestoreModHandler` 等待恢复终态；恢复失败/`paused_by_game`/`skip` 时汇总 `restoreFailed`/`skippedArchived` 且 `fullyApplied = false` 不写 `activePresetId`/`lastAppliedAt` |
| **T20** | 游戏运行态监测（真实进程 API + 防抖） | 用 `getCandidateProcessNames(g)` + `path.basename(g.gamePath)`；`isGameRunning()` 返回 `true` 立即置 `pausedByGame = true`；连续 2 次（10s）返回 `false` 后恢复队列调度 |
| **T21** | 跨游戏切游隔离（独立 `modRoot` 守卫） | 任务 A（游戏 `zzz`）后台执行期间切换激活游戏至 `wuwa`（`modEngine` 已改向），任务 A 仍严格使用 `zzz` 的显式 `modRoot` 与 `envRoot` 完成交换，不触发 `wuwa` 的 F10 |
| **T22** | 双向互斥与启用态规范停用 | 云占用期间阻塞 Mod 写 IPC 与 `fix:*`/`iniBackup:restore`；`isFixRunning` 期间拒绝云归档；启用态 Mod 归档前先走 `syncModPersistOnToggle` 快照与 BaseMod 依赖守卫 |
| **T23** | 远端孤儿 `blobs/` 差集清理 | 构造未引用的超时孤儿 blob、24h 内新 blob 与 WAL 在途 blob，清理逻辑仅删除超时孤儿，绝不误删 `manifest` 引用、在途及保护期内对象 |
| **T24** | 已归档 Mod 改名/移动/删除契约 | 验证按 §8.3 拍板落地的拦截/键迁移（旧 key 墓碑 + 新 key 继承 `archiveId`）与删档防呆确认逻辑 |

---

## 8. 未决事项（待实机验证 / 待维护者拍板）

> **重要声明**：本节所有条款均**未完成实机验证或尚未取得维护者最终批准**。禁止任何后续文档或实施前提假装以下事项已解决；§8.3 为 **M3 开工前强制门禁**，§8.1 与 §8.2 为 **M5 上线验收强制门禁**。

### 8.1 待确认-1：随包 `7za.exe` 参数与 Windows 长路径实机兼容性（状态：未验证）

| 验证项 | 当前设计假设 | M5 Windows 实机测试步骤 | 通过判据与失败降级预案 |
| :--- | :--- | :--- | :--- |
| **`-sccUTF-8` / `-scsUTF-8` / `-mhe=on`** | 随包 `resources/binaries/7za.exe` 版本支持上述全部开关与 `@listfile` UTF-8 无 BOM | 在目标 Windows 环境对含中文/日文/emoji/空格/括号文件名执行 `7za a -t7z -mx=0 -mhe=on -sccUTF-8 -scsUTF-8 -y -p...` 与 `7za l -slt -sccUTF-8` | **判据**：退出码 `0` 且 `l -slt` 输出 `Path = ...` 与原始 UTF-8 字符逐字节一致。<br>**降级**：若旧版 7za 不支持 `-sccUTF-8`，在构建期升级官方新版 `7za.exe`（首选）或改用 OEM 代码页转换。 |
| **`l -slt` 密码错误退出码与关闭 stdin** | 错密码下传 `-pwrong` + `stdio: ['ignore', ...]` 会立即退出码 `2` 而非挂起 | 用错误密码对加密 `.7z` 分别执行 `l -slt` 与 `x` | **判据**：`< 2s` 内退出，退出码为 `2`，stderr 包含可识别密码错误字样且进程不阻塞。<br>**降级**：加 15 秒子进程看门狗超强杀并结合已知特征字样映射 `CLOUD_WRONG_PASSWORD`。 |
| **`\\?\` 长路径入参与深层路径解压** | `7za.exe` 命令行接受 `\\?\` 且可解压内部 `>= 260` 字符条目 | 构造 `> 270` 字符源目录、目标压缩路径与内部嵌套路径执行打包、预检、解压 | **判据**：`a`/`l`/`x` 全程退出码 `0` 且文件内容完整。<br>**降级**：若 `7za.exe` `cwd` 或 `-o` 拒绝 `\\?\`，7za 仅在短工作根 `LocalAppData\...\cloud_tmp` 内完成打包/解压，再由走 `toWinLongPath()` 的 Node 逻辑搬入 `stageDir`。 |

### 8.2 待确认-2：标准 WebDAV 与 OpenList+115 真实服务端协议矩阵（状态：未验证）

| 服务端组合 | 待实机验证协议项 | M5 实机压测场景 | 通过判据与失败降级策略 |
| :--- | :--- | :--- | :--- |
| **标准 WebDAV**（Nginx / Nextcloud / 坚果云） | ① 显式 `Content-Length` 流式 `PUT`（无 chunked）；<br>② 坚果云/Nextcloud 并发与速率限制（`429`/`503` `Retry-After`）；<br>③ `MOVE` `Overwrite: T` 原子覆写 `manifest.json`；<br>④ 代理隧道 `CONNECT` 兼容性 | 上传/下载 `> 500MB` 加密 `.7z`；开启代理与限速 2MB/s；连续多次提交 `manifest.json` | **判据**：无 `411 Length Required`、SHA-256 100% 匹配、探针 `MOVE`/`Range` 与实际表现一致。<br>**降级**：遇到 `429`/`503` 增加指数退避重试（遵循 `Retry-After`）；不支持 `MOVE` 后端自动走先备后写降级流。 |
| **OpenList / AList + 115 网盘** | ① `> 500MB` 与 `> 2GB` 大包请求体发完后的 115 后台转存收尾响应时长（10~60 分钟）；<br>② 客户端与 OpenList/反代之间连接保活（是否被 Nginx/OpenList 自身空闲超时切断返回 504）；<br>③ 下载阶段 115 直链是否返回异源 302 或需开中转代理 | 本地 `127.0.0.1` 与内网 LAN OpenList+115 上传 `> 500MB` 单包；强制断开再触发恢复下载 | **判据**：发送完毕至收齐 `201`/`204` 全程不触发客户端误超时，下载校验 SHA-256 一致；若遇直链异源 302 精确拦停在 `CLOUD_CROSS_ORIGIN_REDIRECT`。<br>**降级**：若收尾期仍偶发远端 504，允许上传出错后通过“带条件检查 `HEAD` 确认是否实际转存成功”辅助诊断提示用户。 |

### 8.3 待确认-3：三项产品策略拍板（M3 开工前维护者门禁）

> 以下「推荐默认」**仅为技术建议，尚未获得维护者批准**，须在 M3 启动前由维护者逐项拍板确认：

| 决策项 | 推荐默认（建议） | 备选方案 | 取舍理由说明 |
| :--- | :--- | :--- | :--- |
| **① 已归档 Mod 改名 / 跨角色移动** | **方案 A**：`archived` 态禁止直接改名/移动（返回 `MOD_CLOUD_ARCHIVED` 引导先恢复）；`local_synced` 态允许本地改名/移动，联网时同步迁移 `manifest` 键（旧 `modKey` 写软删除墓碑 + 新 `modKey` 复用原 `archiveId`），离线时记 `pendingKeyMigrationFrom` 并标 `metaDirty` | **方案 B**：`archived` 与 `local_synced` 均允许本地改名/移动并强依赖联网同步迁移（无网则拒绝）；<br>**方案 C**：全部入云 Mod（含 `local_synced`）一律禁止改名/移动 | **推荐理由**：`archived` 本地只有空骨架，若允许离线改名会立刻造成本地与远端 `modKey` 永久分裂且重拉清单后复活旧项；`local_synced` 本地完整且已有新 `modKey` 映射能力，复用 UUID blob 不需重传大包，兼顾灵活性与零数据分裂风险 |
| **② 删除含 `cloudArchive` 的本地目录（`mods:delete` / `mods:trash`）** | **方案 A**：前端检测存在云归档状态时弹出**二选一弹窗**（「仅删本地保留云端」vs「同时删本地与云端」），且主进程 `mods:delete`/`trash` 缺省未传确认参数时返回 `MOD_CLOUD_DELETE_CONFIRM_REQUIRED` 防呆拦截 | **方案 B**：保持删除只删本地不弹窗，删除远端归档仅作为独立菜单项提供 | **推荐理由**：若静默只删本地，用户以为彻底删除后一旦换机或点“拉取清单”会意外复活该 Mod 且持续占用网盘空间；二选一弹窗配主进程兜底拦截可一次把用户真实意图落干净 |
| **③ 启用态含 BaseMod 归档前停用与依赖确认** | **方案 A**：归档前自动走规范停用并复用 `getBaseModDisableGuard()`；若存在启用中的依赖 Mod，拦截并返回 `CLOUD_BASE_MOD_CONFIRM_REQUIRED` 附带依赖清单，由前端弹窗经用户确认（`confirmDisableBaseMod: true`）后再停用并归档 | **方案 B**：自动静默停用 BaseMod（不弹依赖确认）；<br>**方案 C**：只要存在活跃依赖 Mod 就彻底禁止归档该 BaseMod | **推荐理由**：直接静默停用 BaseMod 会连坐所有依赖它的角色 Mod 在下次进游戏时贴图失效，完全复用现有 `getBaseModDisableGuard` 二次确认交互，既保护依赖链又保留用户自主决定权 |

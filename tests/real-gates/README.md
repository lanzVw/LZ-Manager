# M5 云归档真机 / 本地等价门禁

本目录是云端冷归档 M5 的 Windows 手动门禁脚本，已从早期聊天临时目录迁回项目内。
它们**不是**常规 `npm test` 的一部分：会启动真实 Electron、临时改动真实 `%APPDATA%\LZ Manager` 的非敏感配置、在真实 Mods 目录创建 `M5GUI_*` 合成 Mod，并向专用远端测试根写入/清理合成归档。运行前先读 [`docs/云端冷归档 M5 验收报告.md`](../../docs/云端冷归档%20M5%20验收报告.md) 与 [`docs/云端冷归档 M5 实机问题与遗留工作项.md`](../../docs/云端冷归档%20M5%20实机问题与遗留工作项.md)。

## 目录

- `playwright-smoke/`：独立 Playwright 工程（`@playwright/test` 1.66.0 已装在本目录 `node_modules/`，被 Git 忽略）。
  - `tests/electron-m5gui2.spec.ts`：G6/G9/G10/G11 主界面真机门禁（当前最终证据为 run10）。
  - `tests/electron-m5retry.spec.ts`：§6.2 本地故障注入代理等价门禁（真实 Electron + 真实上游）。
  - `tests/electron-m5g3.spec.ts`：G3 归档进度与取消门禁。
  - `tests/electron-m5overlay.spec.ts`：G7/G8 Overlay 隔离 profile 门禁（自有临时 APPDATA/LOCALAPPDATA/TEMP、合成 config/Mod 根/预设，不读写真实配置与 Mod；归档/恢复状态变化用主进程→渲染进程合成 `cloud:stateChanged` 事件，不访问真实远端）。
  - `package.json` / `package-lock.json` / `playwright.config.ts` / `fixtures/`。
- `m5-retry-gate/`：门禁依赖的纯 Node 代理与一次性运维脚本。
  - `retry-proxy.js`、`retry-proxy.d.ts`：`electron-m5retry.spec.ts` 通过 `../m5-retry-gate/retry-proxy` 相对导入。
  - `proxy-selftest.js`：代理自身纯 loopback 自测，不启动 Electron、不访问真实上游。
  - `probe-original-manifest-electron.cjs`：只读 GET 原始远端清单的独立 Electron 探针；使用应用自己的 `userData` 读取 safeStorage，只在内存使用凭据，不输出。
  - `cleanup-m5gui2-leaks.cjs`：仅按命令行显式传入的 `M5GUI_*` 合成名清理专用测试根；不要无参数或传真实 Mod 名运行。
  - `restore-pause-config.cjs`：一次性状态回位脚本（`setActiveGame('zzz')` + `pauseWhenGameRunning=true`）。
- `evidence/m5/`：本机证据日志、截图、测试自签证书与测试运行备份（345 MB 左右）。**不随 Git 提交**，可能包含真实 Mod 名称/截图或本机路径；不要公开转储或提交。`.gitignore` 已忽略。
- `playwright-smoke/legacy/`：迁移时保留的旧诊断 spec、旧截图与 Playwright 模板 README，仅供本机查阅，被 Git 忽略，不参与活动门禁。

## 路径约定

活动 spec 不再硬编码聊天目录或临时证据目录：

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `LZ_REPO_ROOT` | spec 位置推导到仓库根（`path.resolve(__dirname, '..','..','..','..')`） | 被测 worktree；需先 `npm run build`，且 `dist/main/index.cjs` 与当前源码匹配 |
| `LZ_EVIDENCE_DIR` | `tests/real-gates/evidence/m5`（spec 位置推导） | 日志/截图/备份输出目录 |
| `LZ_MODS_ROOT` | `F:\XXMI\ZZMI\Mods` | 真实 Mods 根；门禁只创建/清理 `M5GUI_<runTag>_*` 合成项与自身临时 WAL/备份 |
| `LZ_EXPECTED_HEAD` | 空（不强制校验） | 建议显式设当前短/长 commit，运行前核对 worktree HEAD 与干净状态 |

一次性 `.cjs` 脚本从 `__dirname` 推导仓库根并 require 同级的 `playwright-smoke/node_modules/playwright`，不依赖项目目录之外的路径。不要同时运行多个真机 spec；`Endfield.exe` 等用户进程不属于测试，脚本只终止自己启动的 Electron PID 树。

## 常用命令（Git Bash，仓库根）

```bash
# 代理纯 Node 自测（安全，不启动 Electron）
node tests/real-gates/m5-retry-gate/proxy-selftest.js

cd tests/real-gates/playwright-smoke

# 真实 Electron 门禁：先确认 worktree 干净、dist 已构建、没有其它 Electron 在跑
LZ_EXPECTED_HEAD=$(git -C ../../.. rev-parse --short HEAD) \
  ./node_modules/.bin/playwright test tests/electron-m5gui2.spec.ts --workers=1 --reporter=list

# 或包脚本（同样显式单 worker；运行前自行 export LZ_EXPECTED_HEAD）
npm run test:m5gui2
npm run test:m5retry
npm run test:m5g3
npm run test:m5overlay
```

`electron-m5overlay.spec.ts` 额外约定：

- 启动前检查无其它 `electron.exe`；发现即失败且不终止。只关闭/终止本次启动的 Electron PID 树与测试自行拉起的占目录子进程。
- 使用独立的 `LZ_REPO_ROOT` 构建产物（启动 `dist/main/index.cjs`），将 `APPDATA` / `LOCALAPPDATA` / `TEMP` / `TMP` 指向 `LZ_EVIDENCE_DIR` 下本次 run 独有目录（默认 `tests/real-gates/evidence/m5-overlay/p-<runTag>`）；预置的合成 `config.json` 关闭 Persist Bridge 与云归档、URL/用户名为空且无凭据，Mod 根与预设夹具全部位于该临时目录，finally 删除。
- Windows 上 Electron 的 `app.getPath('appData')` 来自系统 Known Folder，不受进程 `APPDATA` 环境变量重定向；门禁只断言实际会写入的 `userData` / `sessionData` / `logs` / `crashDumps` / `temp` 与进程环境变量位于隔离目录、配置与本地状态由隔离 `userData` 读取，不访问或要求重定向真实 `appData`。
- 覆盖边界：验证的是真实 Electron 渲染层 Overlay bundle（经 `window.lz.showOverlay()` 显示，关闭「仅游戏内显示」）的用户路径；**不是真实游戏前台/游戏内 Overlay**，键盘 Enter 路径是 Playwright CDP 渲染层合成 `keydown`（非 OS 全局热键、非物理键盘/手柄），手柄轮询与真实远端归档/恢复未覆盖。
- 仅读取 `cloud:getSecretStatus` / `cloud:getQueueState` 等本地非敏感状态并核对无 `cloud-secrets.bin`、无 `cloud-wal` / `cloud-cache` 残留；不发起任何远端请求。运行日志与截图写入 `LZ_EVIDENCE_DIR`（Git 忽略），不提交证据。

常规单元测试、类型检查、lint、构建仍在仓库根 `npm test` / `npm run typecheck` / `npm run lint` / `npm run build`；本目录的 `.spec.ts` 不被 Vitest、tsc、ESLint 或 electron-builder 纳入，也不应把 `node_modules/`、`evidence/`、`legacy/` 或生成报告提交进 Git。

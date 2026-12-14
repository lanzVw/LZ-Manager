# 运行时二进制

`LzKeyHelper.exe` 是首选按键辅助程序；为兼容旧安装，管理器仍会在 `LzKeyHelper.exe` 不存在时回退到 `QaqmKeyHelper.exe`。两者都体积较大，仓库内也没有对应源码，因此都不纳入 Git。两者都缺失时，热键派发会自动降级到同目录的 `press_hotkey.ps1` / `press_f10.ps1`；需要系统级 `keybd_event` 行为时，把任一 exe 放回本目录即可。

`7za.exe`、`UnRAR.exe`、`elevate.exe`、`GameFocusHelper.exe` 和 `ReloadHelper.exe` 仍由 Git 管理。

## 7za.exe（26.06 x64）

- 版本：7-Zip (a) 26.06 (x64)，官方发布日期 2026-11-06
- 来源：https://github.com/ip7z/7zip/releases/download/26.06/7z2606-extra.7z （官方 `ip7z/7zip` 发布资产，包内路径 `x64/7za.exe`）
- `7za.exe` SHA-256：`DD3757F31C97E33776F2590317D4FB12F2DA075DB3DBB1E3F94D0F2A01D84FFA`
- 发布包 `7z2606-extra.7z` SHA-256：`396C180F12D2247C24B0B1FCD482C6FC2A2700F61211FFEDE1061DD971F5E104`
- `License.txt`：上述 extra 包内官方 `License.txt` 的原样副本，即该 `7za.exe` 的官方许可文本

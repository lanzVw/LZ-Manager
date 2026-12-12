# 运行时二进制

`LzKeyHelper.exe` 是首选按键辅助程序；为兼容旧安装，管理器仍会在 `LzKeyHelper.exe` 不存在时回退到 `QaqmKeyHelper.exe`。两者都体积较大，仓库内也没有对应源码，因此都不纳入 Git。两者都缺失时，热键派发会自动降级到同目录的 `press_hotkey.ps1` / `press_f10.ps1`；需要系统级 `keybd_event` 行为时，把任一 exe 放回本目录即可。

`7za.exe`、`UnRAR.exe`、`elevate.exe`、`GameFocusHelper.exe` 和 `ReloadHelper.exe` 仍由 Git 管理。

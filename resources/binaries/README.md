# 运行时二进制

`QaqmKeyHelper.exe` 体积较大，仓库内也没有对应源码，因此不纳入 Git。缺少它时热键派发会自动降级到同目录的 `press_hotkey.ps1` / `press_f10.ps1`；需要保持与原版 QAQ 管理器一致的系统级 `keybd_event` 行为时，再把 exe 放回本目录。

`7za.exe`、`UnRAR.exe`、`elevate.exe`、`GameFocusHelper.exe` 和 `ReloadHelper.exe` 仍由 Git 管理。

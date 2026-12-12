$ErrorActionPreference = 'Stop'

if (-not ('LzKeySender' -as [type])) {
Add-Type @"
using System;
using System.Runtime.InteropServices;

public static class LzKeySender {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}
"@
}

$VK_F10 = 0x79
$KEYEVENTF_KEYUP = 0x0002

[LzKeySender]::keybd_event([byte]$VK_F10, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 50
[LzKeySender]::keybd_event([byte]$VK_F10, 0, [uint32]$KEYEVENTF_KEYUP, [UIntPtr]::Zero)

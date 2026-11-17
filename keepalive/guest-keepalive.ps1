<#
  TeleAgent 云电脑保活 - 在【云电脑内部】以交互用户身份运行
  作用：每 N 秒注入一次真实输入（1px 鼠标往返 + F15），并阻止显示器/系统休眠
  说明：必须在交互式会话（session 1）里跑，SYSTEM/服务会话注入的输入不会传到桌面
  用法：powershell -NoProfile -ExecutionPolicy Bypass -File .\guest-keepalive.ps1 -IntervalSeconds 300
#>
param(
    [int]$IntervalSeconds = 300,
    [string]$LogPath = "$env:ProgramData\TeleAgentKeepAlive\keepalive.log"
)

$ErrorActionPreference = "Stop"
$null = New-Item -ItemType Directory -Force -Path (Split-Path $LogPath)

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class TaKeepAlive {
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
    [DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);
    public const uint MOUSEEVENTF_MOVE = 0x0001;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint ES_CONTINUOUS = 0x80000000;
    public const uint ES_SYSTEM_REQUIRED = 0x00000001;
    public const uint ES_DISPLAY_REQUIRED = 0x00000002;
    public static void Jiggle() {
        mouse_event(MOUSEEVENTF_MOVE, 1, 0, 0, UIntPtr.Zero);
        System.Threading.Thread.Sleep(120);
        mouse_event(MOUSEEVENTF_MOVE, -1, 0, 0, UIntPtr.Zero);
    }
    public static void TapKey(byte vk) {
        keybd_event(vk, 0, 0, UIntPtr.Zero);
        System.Threading.Thread.Sleep(50);
        keybd_event(vk, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
    }
    public static void HoldAwake() {
        SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED);
    }
}
'@

$rand = New-Object System.Random
while ($true) {
    $stamp = (Get-Date).ToString("s")
    try {
        [TaKeepAlive]::HoldAwake()
        [TaKeepAlive]::Jiggle()
        [TaKeepAlive]::TapKey(0x7E)   # F15：几乎不被任何程序占用
        "$stamp ok" | Add-Content -Path $LogPath -Encoding UTF8
    } catch {
        "$stamp fail: $($_.Exception.Message)" | Add-Content -Path $LogPath -Encoding UTF8
    }
    $sleep = $IntervalSeconds + $rand.Next(0, 30)
    Start-Sleep -Seconds $sleep
}

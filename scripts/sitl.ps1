# SITL 联调：把一个 MAVLink 入口转发成两个 TCP 端点。
#
# ⚠ 先看 docs/PITFALLS.md E1：**SITL 其实不需要这个脚本**。
#   ArduPilot SITL 默认就开 5760 / 5762 / 5763 三路 TCP，各自可接一个客户端。
#   实测（2026-12-06）：两个 gcsd 分别连 5760 与 5762，各自 20 fps、字段齐全、零畸形帧。
#   最简单的对照联调是：
#       MP      → tcp:127.0.0.1:5760
#       新系统   → tcp:127.0.0.1:5762
#
# 这个脚本留给两种情况：
#   1. **真机**：只有一个 USB 串口，确实要被多个程序共享
#   2. 需要 mavproxy 自身的日志/广播能力
#
#   SITL/飞控 ──► MAVProxy ──┬── tcp:5770  MP
#                            └── tcp:5771  gcsd
#
# 用法：
#   .\scripts\sitl.ps1                        # 默认连 SITL 的 tcp:127.0.0.1:5760
#   .\scripts\sitl.ps1 -Master tcp:127.0.0.1:5760
#   .\scripts\sitl.ps1 -Master COM5:57600     # 真机串口

param(
    [string]$Master = "tcp:127.0.0.1:5760",
    [int]$MpPort = 5770,
    [int]$GcsPort = 5771
)

$ErrorActionPreference = "Stop"

# mavproxy 可能叫 mavproxy.exe 或 mavproxy.py；也可能只有 python -m MAVProxy
$cmd = Get-Command mavproxy, mavproxy.exe, mavproxy.py -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $cmd) {
    Write-Host "没有找到 mavproxy。" -ForegroundColor Yellow
    Write-Host "安装：pip install MAVProxy"
    Write-Host "或者在没有 mavproxy 时退一步："
    Write-Host "  · 只给新系统用：gcsd --source $Master"
    Write-Host "  · 想让 MP 和新系统同时看：必须装 mavproxy（或改 SITL 启多个 out 端点）"
    exit 1
}

$args = @(
    "--master=$Master",
    "--out=tcpin:127.0.0.1:$MpPort",
    "--out=tcpin:127.0.0.1:$GcsPort"
)

Write-Host "MAVProxy 转发：$Master" -ForegroundColor Cyan
Write-Host "  MP  连 -> tcp:127.0.0.1:$MpPort"
Write-Host "  gcsd 连 -> tcp:127.0.0.1:$GcsPort" -ForegroundColor Green
Write-Host ""

& $cmd.Source @args
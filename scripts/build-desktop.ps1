# 构建原生 app 安装包（Windows msi / nsis）。
#
# 三件事按顺序做，少一步就打出个跑不起来的包：
#   1. release 构建 gcsd（后端子进程，随包分发）
#   2. 按 Tauri 的 sidecar 命名规则复制成 binaries/gcsd-<target-triple>.exe
#   3. tauri build 打包
#
# 注意：sidecar 的**文件名必须带 target triple 后缀**，否则 Tauri 找不到；
# 而 tauri.conf.json 里写的是不带后缀的逻辑名。这是最容易错的一步。

#
# ---- MSI（-Targets msi）的 WiX 依赖 ----
#
# Tauri 2 打 MSI 需要 WiX 3.14，它从 %LOCALAPPDATA%\tauri\WixTools-3.14.1 找
# candle.exe / light.exe；目录不在或文件不全就联网下 wix314-binaries.zip（41 MB），
# 国内经常卡在这一步、看起来像"打包卡死"（其实只是下载慢）。
#
# 离线准备（一次即可）：
#   1. 下载 https://github.com/wixtoolset/wix3/releases/download/wix3141rtm/wix314-binaries.zip
#   2. 完整解压到 %LOCALAPPDATA%\tauri\WixTools-3.14.1\（注意目录名带版本号，
#      不是 Tauri 1 时代的 WixTools314 —— 名字不对它会认为"没装"，重新下载）
#   3. npx @tauri-apps/cli@^2 build --bundles msi
#
# 只想发安装包（不折腾 WiX）就用默认的 nsis：功能一样，支持 /S /D= 静默安装。
param(
  [switch]$SkipBackend,
  [string]$Targets = 'nsis'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$triple = 'x86_64-pc-windows-msvc'

if (-not $SkipBackend) {
  Write-Host '[1/3] 构建 gcsd (release)'
  Push-Location $root
  # cargo 把进度写到 stderr，PowerShell 会当成 ErrorRecord 并因 Stop 策略中断。
  # 这一段临时放宽策略。
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  cargo build -p gcsd --release 2>&1 | Where-Object { $_ -match 'Finished|^error' } | ForEach-Object { $_.ToString() }
  $ErrorActionPreference = $prev
  Pop-Location
}

Write-Host '[2/3] 复制 sidecar'
$binDir = Join-Path $root 'desktop/binaries'
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
$src = Join-Path $root 'target/release/gcsd.exe'
$dst = Join-Path $binDir "gcsd-$triple.exe"
if (-not (Test-Path $src)) { throw "没有 $src，先构建" }
Copy-Item $src $dst -Force
Write-Host "      $dst  ($([math]::Round((Get-Item $dst).Length / 1MB, 1)) MB)"

Write-Host '[3/3] tauri build'
Push-Location (Join-Path $root 'desktop')
# 同理：npx/tauri 把进度写到 stderr
$prev = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
npx --yes @tauri-apps/cli@^2 build --bundles $Targets 2>&1 | Select-Object -Last 12 | ForEach-Object { $_.ToString() }
$ErrorActionPreference = $prev
Pop-Location

Write-Host '--- 产物 ---'
Get-ChildItem (Join-Path $root 'desktop/target/release/bundle') -Recurse -Include *.msi,*.exe -ErrorAction SilentlyContinue |
  Select-Object FullName, @{n='MB';e={[math]::Round($_.Length/1MB,1)}} | Format-Table -AutoSize | Out-String
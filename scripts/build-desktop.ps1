# 构建原生 app 安装包（Windows msi / nsis）。
#
# 三档发行版（-Edition core|standard|extended，默认 extended）：
#   1. 前端：在 web/ 下以 VITE_EDITION=<edition> 构建（产出 web/dist，Tauri 会打进安装包）
#   2. release 构建 gcsd（后端子进程，随包分发）：--no-default-features --features edition-<edition>
#   3. 按 Tauri 的 sidecar 命名规则复制成 binaries/gcsd-<target-triple>.exe
#   4. tauri build 打包：desktop 壳同样 --no-default-features --features edition-<edition>，与 sidecar 同档
#   最后把安装包按档名归档到 dist/desktop/<Core|Standard|Extended>/，不覆盖其它档产物。
#
# 注意：sidecar 的**文件名必须带 target triple 后缀**，否则 Tauri 找不到；
# 而 tauri.conf.json 里写的是不带后缀的逻辑名。这是最容易错的一步。
#
# Tauri CLI 2.13 自己的参数表里没有 --no-default-features，必须放在 `--` 之后作为 cargo 参数转发
# （desktop/Cargo.toml 的 default 是 edition-extended，不关默认 features 就无法裁到 core/standard）。
# 因此这里直接调用 desktop 本地安装的 tauri CLI（desktop/package.json 已声明），不经 npx 中转，
# 以免 `--` 被 npx 吃掉。首次使用先在 desktop 目录执行 pnpm install。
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
  [ValidateSet('core', 'standard', 'extended')]
  [string]$Edition = 'extended',
  [switch]$SkipFrontend,
  [switch]$SkipBackend,
  [string]$Targets = 'nsis'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$webDir = Join-Path $root 'web'
$desktopDir = Join-Path $root 'desktop'
$triple = 'x86_64-pc-windows-msvc'
$feature = "edition-$Edition"
$editionTitle = switch ($Edition) {
  'core' { 'Core' }
  'standard' { 'Standard' }
  'extended' { 'Extended' }
}
# 版本号取 tauri.conf.json（决定安装包文件名；与 workspace 版本约定同步，见 docs/DEVELOPMENT.md）。
$version = (Get-Content (Join-Path $desktopDir 'tauri.conf.json') -Raw | ConvertFrom-Json).version
if (-not $version) { throw '读不到 desktop/tauri.conf.json 的 version' }

$targetList = @($Targets -split '[,\s]+' | Where-Object { $_ })
if ($targetList.Count -eq 0) { throw '没有指定 -Targets（可选 nsis / msi，或 nsis,msi）' }
$subdirs = @()
foreach ($t in $targetList) {
  switch ($t.ToLowerInvariant()) {
    'nsis' { $subdirs += 'nsis' }
    'msi' { $subdirs += 'msi' }
    default { throw "未知的安装包类型 '$t'（可选 nsis / msi）" }
  }
}
$subdirs = @($subdirs | Select-Object -Unique)

# ---- 1. 前端（按发行版） ----
if (-not $SkipFrontend) {
  Write-Host "[1/4] 前端 build（VITE_EDITION=$Edition）"
  Push-Location $webDir
  $prevEdition = $env:VITE_EDITION
  $prevErr = $ErrorActionPreference
  $frontCode = 1
  try {
    $env:VITE_EDITION = $Edition
    # pnpm/vite 把进度写到 stderr，在 Stop 策略下会被当成 ErrorRecord 直接中断脚本。
    $ErrorActionPreference = 'Continue'
    pnpm build 2>&1 | Select-Object -Last 4 | ForEach-Object { $_.ToString() }
    $frontCode = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevErr
    if ($null -eq $prevEdition) { Remove-Item Env:\VITE_EDITION -ErrorAction SilentlyContinue } else { $env:VITE_EDITION = $prevEdition }
    Pop-Location
  }
  if ($frontCode -ne 0) { throw "前端 build 失败（exit $frontCode）" }
} else {
  Write-Host "[1/4] 跳过前端（-SkipFrontend：沿用现有 web/dist，请确认它来自 $Edition 档）"
}

# ---- 2. gcsd sidecar（按发行版裁剪 gcsd） ----
if (-not $SkipBackend) {
  Write-Host "[2/4] 构建 gcsd (release, --no-default-features --features $feature)"
  Push-Location $root
  # cargo 把进度写到 stderr，PowerShell 会当成 ErrorRecord 并因 Stop 策略中断。
  # 这一段临时放宽策略。
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $rustCode = 1
  try {
    cargo build -p gcsd --release --no-default-features --features $feature 2>&1 | Where-Object { $_ -match 'Finished|^error' } | ForEach-Object { $_.ToString() }
    $rustCode = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prev
    Pop-Location
  }
  if ($rustCode -ne 0) { throw "gcsd 构建失败（exit $rustCode）" }
} else {
  Write-Host "[2/4] 跳过 gcsd 构建（-SkipBackend：复用现有 target/release/gcsd.exe，请确认它来自 $feature）"
}

Write-Host '[3/4] 复制 sidecar'
$binDir = Join-Path $desktopDir 'binaries'
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
$src = Join-Path $root 'target/release/gcsd.exe'
$dst = Join-Path $binDir "gcsd-$triple.exe"
if (-not (Test-Path $src)) { throw "没有 $src，先构建" }
Copy-Item $src $dst -Force
Write-Host "      $dst  ($([math]::Round((Get-Item $dst).Length / 1MB, 1)) MB，$feature)"

# ---- 4. tauri build：desktop 壳的发行版 feature 必须与 sidecar / 前端 同档 ----
Write-Host "[4/4] tauri build（desktop: --no-default-features --features $feature）"
$tauriCmd = Join-Path $desktopDir 'node_modules/.bin/tauri.cmd'
if (-not (Test-Path $tauriCmd)) { throw "找不到 $tauriCmd：先在 desktop 目录执行 pnpm install" }
# `--` 之后是 cargo 原生参数（不是 Tauri CLI 的选项）；`--features` 由 Tauri 合并进 cargo 的 features 列表。
$tauriArgs = @('build', '--bundles', $Targets, '--features', $feature, '--', '--no-default-features')
$invoke = @($tauriCmd) + $tauriArgs
Write-Host ('      ' + ($invoke -join ' '))
Push-Location $desktopDir
# 同理：tauri/cargo 把进度写到 stderr。
$prev = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
$tauriCode = 1
try {
  & $invoke[0] $invoke[1..($invoke.Length - 1)] 2>&1 | Select-Object -Last 12 | ForEach-Object { $_.ToString() }
  $tauriCode = $LASTEXITCODE
} finally {
  $ErrorActionPreference = $prev
  Pop-Location
}
if ($tauriCode -ne 0) { throw "tauri build 失败（exit $tauriCode）" }

# ---- 归档：按发行版重命名并放到独立目录，三档互不覆盖 ----
# Tauri 原始输出名由 productName 决定（RGCS_<ver>_x64-setup.exe / RGCS_<ver>_x64_en-US.msi），
# 三档同名；这里复制为 RGCS-<English>_<ver>_x64-*.exe|msi 并归档到 dist/desktop/<English>/。
$bundleDir = Join-Path $desktopDir 'target/release/bundle'
$distDir = Join-Path $root "dist/desktop/$editionTitle"
$built = @()
foreach ($sub in $subdirs) {
  $dir = Join-Path $bundleDir $sub
  if (-not (Test-Path $dir)) { continue }
  $built += @(Get-ChildItem -LiteralPath $dir -File -ErrorAction SilentlyContinue |
    Where-Object { ($_.Extension -eq '.exe' -or $_.Extension -eq '.msi') -and $_.Name -like "RGCS_${version}_*" })
}
if ($built.Count -eq 0) { throw "没在 $bundleDir 找到 RGCS_${version}_* 安装包（-Targets $Targets）" }
New-Item -ItemType Directory -Force -Path $distDir | Out-Null
$archived = @()
foreach ($f in $built) {
  $newName = $f.Name -replace '^RGCS_', "RGCS-${editionTitle}_"
  $target = Join-Path $distDir $newName
  Copy-Item -LiteralPath $f.FullName -Destination $target -Force
  $archived += [pscustomobject]@{
    FullName = $target
    MB = [math]::Round((Get-Item -LiteralPath $target).Length / 1MB, 1)
  }
}
Write-Host "--- 产物（$Edition / $feature，已按档归档）---"
$archived | Format-Table -AutoSize | Out-String
Write-Host '--- Tauri 原始 bundle（三档共用路径；请以 dist/desktop/<English>/ 下的归档为准）---'
Get-ChildItem $bundleDir -Recurse -File -Include *.msi,*.exe -ErrorAction SilentlyContinue |
  Select-Object FullName, @{n='MB';e={[math]::Round($_.Length/1MB,1)}} | Format-Table -AutoSize | Out-String

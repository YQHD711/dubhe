# 构建 / 安装 Android APK（Tauri 2 + 内嵌 Rust 后端）。
#
# 用法：
#   powershell -File scripts/build-android.ps1              # 出 debug apk（arm64）
#   powershell -File scripts/build-android.ps1 -Install     # 出包并装到已连接的手机
#   powershell -File scripts/build-android.ps1 -Release -Install
#
# 这条链路上有四个坑，脚本里都固化了，别把它们改回去：
#   1. Gradle 发行包从 services.gradle.org 下载在国内基本卡死 → 用本地/镜像的 zip 预热
#      ~/.gradle/wrapper/dists（脚本只检测，不代下）。
#   2. gradle 里 rust 任务执行的是 `npm run -- tauri android android-studio-script`，
#      所以 desktop/ 必须是 npm 工程（package.json + node_modules/.bin/tauri）。
#   3. 前端必须带 RGCS_NO_SOURCEMAP=1 重建：dist 会被 include_dir 整块编进 .so。
#   4. WebView 里不能靠脚本 location.replace 跳 http（会被拦成白屏），
#      必须用 Rust 侧 WebviewWindow::navigate —— 见 desktop/src/lib.rs。

param(
  [switch]$Install,
  [switch]$Release,
  [switch]$SkipFrontend
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$web = Join-Path $root 'web'
$desktop = Join-Path $root 'desktop'

# ---- 环境：SDK / NDK / JDK17 ----
if (-not $env:ANDROID_HOME) { $env:ANDROID_HOME = 'D:\Android\android-sdk' }
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$ndk = Get-ChildItem (Join-Path $env:ANDROID_HOME 'ndk') -Directory -ErrorAction SilentlyContinue |
  Sort-Object Name -Descending | Select-Object -First 1
if ($null -eq $ndk) { throw "没找到 NDK：$env:ANDROID_HOME\ndk" }
$env:NDK_HOME = $ndk.FullName
$env:ANDROID_NDK_HOME = $ndk.FullName

if (-not (Test-Path (Join-Path $env:ANDROID_HOME 'platforms/android-36'))) {
  throw '缺 platforms;android-36（Tauri 的 tauri-android 模块要它）：sdkmanager "platforms;android-36"'
}
Write-Host "[env] SDK=$env:ANDROID_HOME"
Write-Host "[env] NDK=$env:NDK_HOME"
Write-Host ('[env] JAVA_HOME=' + $env:JAVA_HOME + '（必须 17，Gradle 9 + AGP 9 不认 21+）')

# ---- 1. 前端：无 sourcemap 重建 ----
if (-not $SkipFrontend) {
  Write-Host '[1/3] 前端 build（RGCS_NO_SOURCEMAP=1）'
  Push-Location $web
  $env:RGCS_NO_SOURCEMAP = '1'
  # pnpm/vite 把进度写到 stderr，在 Stop 策略下会被当成 ErrorRecord 直接中断脚本
  # （第一次跑就是这么静默失败的：脚本停在 [1/3] 后面什么都不干）。
  $prevF = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  pnpm build 2>&1 | Select-Object -Last 4 | ForEach-Object { $_.ToString() }
  $frontCode = $LASTEXITCODE
  $ErrorActionPreference = $prevF
  Remove-Item Env:\RGCS_NO_SOURCEMAP
  Pop-Location
  if ($frontCode -ne 0) { throw "前端 build 失败（exit $frontCode）" }
}

# ---- 2. local.properties ----
$genAndroid = Join-Path $desktop 'gen/android'
if (-not (Test-Path $genAndroid)) { throw '没有 gen/android：先跑 npx @tauri-apps/cli android init' }
Set-Content -Path (Join-Path $genAndroid 'local.properties') -Value ('sdk.dir=' + ($env:ANDROID_HOME -replace '\\','/')) -Encoding utf8

# ---- 3. tauri android build ----
# 两条 Windows PowerShell 5.1 的坑，都在这段里：
#   a) 对**原生命令**不支持 `@array` splatting（那会变成一个字面量参数），得手工拼参数数组再切片展开；
#   b) npx 是 npx.cmd，用 & 直接调要拿到完整路径。
$cliArgs = @('--yes', '@tauri-apps/cli@^2', 'android', 'build', '--apk')
if (-not $Release) { $cliArgs += '--debug' }
# --target 是**多值**参数（[<TARGETS>...]），--debug 必须写在它前面，否则会被当成第二个 target 值
$cliArgs += @('--target', 'aarch64')

$npxCmd = Get-Command npx.cmd -ErrorAction SilentlyContinue
if ($null -eq $npxCmd) { $npxCmd = Get-Command npx -ErrorAction SilentlyContinue }
if ($null -eq $npxCmd) { throw '找不到 npx（Node.js 没装或不在 PATH）' }
$invoke = @($npxCmd.Source) + $cliArgs
Write-Host ('[2/3] ' + ($invoke -join ' '))

Push-Location $desktop
$prev = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
& $invoke[0] $invoke[1..($invoke.Length - 1)] 2>&1 |
  Select-Object -Last 12 | ForEach-Object { $_.ToString() }
$code = $LASTEXITCODE
$ErrorActionPreference = $prev
Pop-Location
if ($code -ne 0) { throw "tauri android build 失败（exit $code），看上面的 gradle 输出" }

$cfg = if ($Release) { 'release' } else { 'debug' }
$outDir = Join-Path $genAndroid "app/build/outputs/apk/universal/$cfg"
$apk = Join-Path $outDir "app-universal-$cfg.apk"

if ($Release) {
  # gradle 出的是 **unsigned** 包（模板没有 signingConfig）：不签名装不上。
  # 这里用 ~/.android/debug.keystore 签——只用于自测，正式分发要换成自己的 keystore。
  $unsigned = Join-Path $outDir 'app-universal-release-unsigned.apk'
  if (-not (Test-Path $unsigned)) { throw "没找到 $unsigned" }
  $ks = Join-Path $env:USERPROFILE '.android\debug.keystore'
  if (-not (Test-Path $ks)) { throw "没有 debug.keystore：$ks" }
  $bt = Get-ChildItem (Join-Path $env:ANDROID_HOME 'build-tools') -Directory | Sort-Object Name -Descending | Select-Object -First 1
  $aligned = Join-Path $outDir 'app-universal-release-aligned.apk'
  Write-Host '[3/4] zipalign + apksigner'
  & (Join-Path $bt.FullName 'zipalign.exe') -f -p 4 $unsigned $aligned
  if ($LASTEXITCODE -ne 0) { throw 'zipalign 失败' }
  & (Join-Path $bt.FullName 'apksigner.bat') sign --ks $ks --ks-pass pass:android --ks-pass pass:android --key-pass pass:android --ks-key-alias androiddebugkey --out $apk $aligned
  if ($LASTEXITCODE -ne 0) { throw 'apksigner 失败' }
}

if (-not (Test-Path $apk)) { throw "没找到 $apk" }
Write-Host ('[3/4] APK: ' + $apk + '  ' + [math]::Round((Get-Item $apk).Length / 1MB, 1) + ' MB')

# ---- 4. 可选安装 ----
if ($Install) {
  $adb = Join-Path $env:ANDROID_HOME 'platform-tools/adb.exe'
  Write-Host '[4/4] adb install -r -t'
  & $adb install -r -t $apk
  & $adb shell am force-stop com.rgcs.gcs | Out-Null
  & $adb shell am start -n com.rgcs.gcs/.MainActivity | Out-Null
  Write-Host '   已启动 com.rgcs.gcs'
}
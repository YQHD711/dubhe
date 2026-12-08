# 链路断开/重连的韧性测试。
#
# 真实场景：飞机关机重开、USB 线被拔、WiFi 数传掉线。
# 我们从没测过「gcsd 在链路断掉后能不能自己恢复」——而这恰恰是野外部署最常见的事故。
#
# 验三件事：
#   1. SITL 消失后，gcsd 不能崩、要持续重试
#   2. SITL 回来后，gcsd 要自己重连（不需要重启 gcsd）
#   3. 重连后要**重新拉参数**（否则界面上的值是旧的）
#
# 用法：powershell -File scripts/reconnect-test.ps1
#
# 注意：本脚本只清理它自己在上一轮启动的进程（不碰你手边的 gcsd / SITL），
# 并用 18080 端口，避免与开发实例抢 8080。

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$sitlDir = "$env:USERPROFILE\Documents\Mission Planner\sitl"
$parm = "G:\RGCS\.tmp\copter-log.parm"

function Start-Sitl {
  if (-not (Test-Path $parm)) {
    Copy-Item "$sitlDir\default_params\copter.parm" $parm -Force
    Add-Content $parm "LOG_DISARMED 1"
  }
  $env:HOME = "$sitlDir\copter"
  Push-Location $sitlDir
  $p = Start-Process -FilePath ".\ArduCopter.exe" -PassThru `
    -ArgumentList @("--model","+","--home","47.3977419,8.5455939,488,270","--defaults",$parm,"--serial0","tcp:0") `
    -RedirectStandardOutput "G:\RGCS\.tmp\sitl-rc.out" -RedirectStandardError "G:\RGCS\.tmp\sitl-rc.err"
  Pop-Location
  return $p
}

Write-Host '=== 链路重连韧性测试 ==='
//
// 这里**不能**无差别 Kill 所有 ArduCopter / gcsd：
// 开发者机器上通常同时开着自己的地面站实例、或用别的脚本起着 SITL，
// 一行 Get-Process gcsd | Kill 会把它们全干掉，表现为「地面站莫名消失」。
// 只清理**本脚本自己**上一轮留下的进程（按 PID 记，见文件末尾），
# 并且用自己的端口（18080），不占用常用的 8080。
$port = 18080
foreach ($old in @($script:prevGcsd, $script:prevSitl)) {
  if ($null -ne $old) { Get-Process -Id $old.Id -ErrorAction SilentlyContinue | ForEach-Object { $_.Kill() } }
}
Start-Sleep -Seconds 2

$sitl = Start-Sitl
Start-Sleep -Seconds 5

$logOut = 'G:\RGCS\.tmp\gcsd-rc.out'
$gcsd = Start-Process -FilePath "$root\target\debug\gcsd.exe" -PassThru `
  -ArgumentList @("--source","tcp:127.0.0.1:5760","--listen","127.0.0.1:$port","--web","$root\web\dist") `
  -RedirectStandardOutput $logOut
$script:prevGcsd = $gcsd
Start-Sleep -Seconds 10

$pass = 0; $fail = 0
function Check($name, $cond, $detail) {
  if ($cond) { Write-Host "[ok]   $name  — $detail"; $script:pass++ }
  else { Write-Host "[FAIL] $name  — $detail"; $script:fail++ }
}

$log = Get-Content $logOut -Raw
Check '初次连接成功' ($log -match '参数拉取结束') '参数拉取结束'

Write-Host '--- 杀掉 SITL（模拟飞机关机/拔线）---'
$sitl.Kill()
Start-Sleep -Seconds 12

$log = Get-Content $logOut -Raw
Check 'gcsd 没有退出' ([bool](Get-Process -Id $gcsd.Id -ErrorAction SilentlyContinue)) '进程仍在'
Check 'gcsd 在重试' ($log -match '连接失败|重试') '日志出现重试'

Write-Host '--- 重新启动 SITL ---'
$sitl2 = Start-Sitl
Start-Sleep -Seconds 18

$log = Get-Content $logOut -Raw
$reconnects = ([regex]::Matches($log, '链路已建立')).Count
$paramFetches = ([regex]::Matches($log, '参数拉取结束')).Count
Check '自动重连成功' ($reconnects -ge 2) "链路已建立出现 $reconnects 次"
Check '重连后重新拉参数' ($paramFetches -ge 2) "参数拉取结束出现 $paramFetches 次"

Get-Process -Id $gcsd.Id -ErrorAction SilentlyContinue | ForEach-Object { $_.Kill() }
$sitl2.Kill()

Write-Host '---'
Write-Host "$pass passed, $fail failed"
if ($fail -eq 0) { Write-Host 'RESULT: PASS'; exit 0 } else { Write-Host 'RESULT: FAIL'; exit 1 }

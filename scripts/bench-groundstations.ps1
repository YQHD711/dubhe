<#
.SYNOPSIS
    三个地面站的资源占用测量（同一台机器、同一套采样方法、逐个测）。

.DESCRIPTION
    逐个启动、等冷启动稳定、按固定间隔采样进程树，然后关掉。三个不许同时开：
    地图渲染互相抢 CPU/GPU，同时开测出来的数字谁都不准。

    CPU% 的口径与任务管理器一致：整机百分比 = 进程树 CPU 时间增量 / 采样时长 / 逻辑核数。
    内存给两个数：工作集（与任务管理器"内存"列一致）与私有字节（更接近真实占用）。

    被测量的是**空载**状态：不连飞控、不载入日志、不下载瓦片。地图像素与飞控数据都会
    显著抬高两端数字，那种对比得另做：给 -SitlPort 传一个正在跑的 SITL 端口。

.EXAMPLE
    powershell -File scripts/bench-groundstations.ps1 -App gcs
    powershell -File scripts/bench-groundstations.ps1 -App mp -WarmupSec 50
#>
param(
    [Parameter(Mandatory = $true)]
    # edge = 浏览器打开空白页，作为「WebView 进程模型的固定成本」基线：
    # 我方页面自己的开销 = gcs 的数字 − edge 的数字。
    [ValidateSet('gcs', 'mp', 'qgc', 'edge')]
    [string]$App,
    [int]$WarmupSec = 40,
    [int]$SampleSec = 45,
    [int]$IntervalMs = 2000,
    [string]$OutDir = 'data/bench',
    [string]$GcsUrl = 'http://127.0.0.1:8080',
    # 只测后端、不拉浏览器：用来把 "gcsd 本体" 与 "浏览器 UI" 分开报数。
    # 端到端对比时会带上浏览器（因为用户看到的是那一整个窗口）。
    [switch]$BackendOnly,
    # 合成源（--synth）已删除：要测「活数据渲染成本」必须连真实 SITL。
    # 0 = 不连链路（后端只起 HTTP/WS，页面收不到数据）—— 这也是空载基线。
    # >0 = 连本机 SITL 的 SERIAL0 端口（例如 5760），用来把
    # 「UI 静态渲染成本」与「活数据渲染成本」分开。
    [int]$SitlPort = 0,
    [string]$Tag,
    # 覆盖可执行文件（例如 Tauri 原生壳 desktop/target/release/rgcs-desktop.exe）
    [string]$ExePath
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$cores = [Environment]::ProcessorCount

$exe = @{
    gcs  = Join-Path $root 'target\release\gcsd.exe'
    mp   = 'D:\Program Files (x86)\Mission Planner\MissionPlanner.exe'
    qgc  = 'D:\Program Files\QGroundControl\bin\QGroundControl.exe'
    edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
}[$App]
if ($ExePath) { $exe = (Resolve-Path -LiteralPath $ExePath).Path }
$isEdge = ($App -eq 'edge')
if (-not (Test-Path $exe)) { throw "找不到可执行文件：$exe" }

# ---- 进程树（递归；Edge 的 renderer/gpu 是 browser 的后代）----
function Get-Tree {
    param([int[]]$Roots)
    $all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId)
    $seen = [System.Collections.Generic.HashSet[int]]::new()
    foreach ($r in $Roots) { [void]$seen.Add($r) }
    $changed = $true
    while ($changed) {
        $changed = $false
        foreach ($p in $all) {
            if ($seen.Contains([int]$p.ParentProcessId) -and -not $seen.Contains([int]$p.ProcessId)) {
                [void]$seen.Add([int]$p.ProcessId)
                $changed = $true
            }
        }
    }
    return @($seen)
}

function Measure-Tree {
    param([int[]]$Ids)
    $proc = @()
    foreach ($id in $Ids) {
        $x = Get-Process -Id $id -ErrorAction SilentlyContinue
        if ($null -ne $x) { $proc += $x }
    }
    if ($proc.Count -eq 0) { return $null }
    [pscustomobject]@{
        Procs      = $proc.Count
        Threads    = ($proc | ForEach-Object { $_.Threads.Count } | Measure-Object -Sum).Sum
        WorkingSet = ($proc | Measure-Object -Property WorkingSet64 -Sum).Sum
        Private    = ($proc | Measure-Object -Property PrivateMemorySize64 -Sum).Sum
        CpuSec     = ($proc | ForEach-Object { $_.TotalProcessorTime.TotalSeconds } | Measure-Object -Sum).Sum
    }
}

# ---- 启动 ----
Write-Host "[$App] 启动 $exe"
$start = [System.Diagnostics.ProcessStartInfo]::new($exe)
$start.WorkingDirectory = if ($App -eq 'gcs') { $root } else { Split-Path $exe }
if ($App -eq 'gcs' -and -not $ExePath) {
    # 0 端口 → 指向一个必然连不上的端点：确定性地处于「无链路」状态，
    # 不依赖本机是否恰好有 SITL 在跑。
    $src = if ($SitlPort -gt 0) { "--source tcp:127.0.0.1:$SitlPort" } else { '--source tcp:127.0.0.1:1' }
    $start.Arguments = "$src --listen 127.0.0.1:8080 --web web/dist"
    $start.CreateNoWindow = $false
}
if ($isEdge) {
    # 空壳基线：同一个 Edge，只换页面内容
    $start.Arguments = '--app=about:blank --user-data-dir=' + (Join-Path $env:TEMP 'edge-bench-blank') + ' --no-first-run --no-default-browser-check'
}
$main = [System.Diagnostics.Process]::Start($start)
Start-Sleep -Seconds 3
$rootIds = @($main.Id)

# gcs 还要看浏览器：独立 profile 的 Edge 应用窗口，资源才归得到这一栏
$edgeProfile = if ($isEdge) { Join-Path $env:TEMP 'edge-bench-blank' } else { Join-Path $env:TEMP 'gcs-bench-profile' }
if ($App -eq 'gcs' -and -not $BackendOnly -and -not $ExePath) {
    $edge = (Get-Command msedge.exe -ErrorAction SilentlyContinue).Source
    if ($null -eq $edge) {
        $edge = @(
            'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
            'C:\Program Files\Microsoft\Edge\Application\msedge.exe'
        ) | Where-Object { Test-Path $_ } | Select-Object -First 1
    }
    if ($null -ne $edge) {
        Write-Host "[$App] 启动浏览器（独立 profile）：$edge"
        $bp = Start-Process -FilePath $edge -PassThru -ArgumentList @(
            "--app=$GcsUrl", "--user-data-dir=$edgeProfile",
            '--no-first-run', '--no-default-browser-check', '--disable-features=Translate'
        )
        $rootIds += $bp.Id
    } else {
        Write-Warning "没找到 msedge.exe，只测后端"
    }
}

Write-Host "[$App] 冷启动稳定中，等 $WarmupSec 秒…"
Start-Sleep -Seconds $WarmupSec

# ---- 采样 ----
$runs = @()
$ids = Get-Tree -Roots $rootIds
$first = Measure-Tree -Ids $ids
if ($null -eq $first) { throw "进程已退出（$App），无法测量" }
$t0 = Get-Date
$samples = [System.Collections.Generic.List[object]]::new()
$deadline = (Get-Date).AddSeconds($SampleSec)
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds $IntervalMs
    $m = Measure-Tree -Ids $ids
    if ($null -ne $m) { $samples.Add($m) }
}
$t1 = Get-Date
$last = $samples[$samples.Count - 1]
$elapsed = ($t1 - $t0).TotalSeconds
$cpuPct = if ($elapsed -gt 0) { ($last.CpuSec - $first.CpuSec) / $elapsed / $cores * 100 } else { 0 }

$result = [pscustomobject]@{
    App             = if ($Tag) { $Tag } else { $App }
    Exe             = $exe
    WarmupSec       = $WarmupSec
    SampleSec       = [math]::Round($elapsed, 1)
    Cores           = $cores
    Processes       = $last.Procs
    Threads         = $last.Threads
    WorkingSetMB    = [math]::Round($last.WorkingSet / 1MB, 1)
    WorkingSetPeakMB = [math]::Round((($samples | Measure-Object WorkingSet -Maximum).Maximum) / 1MB, 1)
    PrivateMB       = [math]::Round($last.Private / 1MB, 1)
    CpuPercentWholePc = [math]::Round($cpuPct, 2)
    CpuSecPerMin    = [math]::Round(($last.CpuSec - $first.CpuSec) / $elapsed * 60, 2)
    SampledAt       = (Get-Date).ToString('s')
}

# ---- 关掉 ----
foreach ($id in $ids) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
if ($App -eq 'gcs') {
    # 该 profile 的 Edge 进程可能树不全，按 profile 路径兜底清理
    Get-CimInstance Win32_Process -Filter "Name = 'msedge.exe'" |
        Where-Object { $_.CommandLine -like "*gcs-bench-profile*" } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 2
    Remove-Item $edgeProfile -Recurse -Force -ErrorAction SilentlyContinue
}

New-Item -ItemType Directory -Force -Path (Join-Path $root $OutDir) | Out-Null
$file = Join-Path $root (Join-Path $OutDir ("bench-" + $(if ($Tag) { $Tag } else { $App }) + ".json"))
$result | ConvertTo-Json | Set-Content -Encoding utf8 $file

$result | Format-List
Write-Host "已写入 $file"

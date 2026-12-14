# 逐面板测前端 CPU：定位「46% 是哪个面板造成的」。
#
# 背景：headless Edge + --disable-gpu 打开默认布局（6 个面板）合计占用 46% 单核，
# 超过 PLAN 的「前端 CPU < 20%」。但 headless 是软件光栅化，数字不能直接用。
# 这个脚本的作用是**相对比较**：哪个面板在烧 CPU，哪个不烧。
#
# ⚠ 合成源（?mock=1）已删除。没有遥测时面板全是空态，测出来的 CPU 数字
# 不代表真实渲染成本 —— 所以脚本开头会先确认 gcsd 真的在收数据，收不到就直接报错，
# 不让一份「空载 CPU」冒充成渲染成本。

$edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
$BASE = 'http://127.0.0.1:8080'

# ---- 前置：链路必须在收数据（读 WS 的 stats.rx_msgs）----
$rx = node -e @"
const ws = new WebSocket('ws://127.0.0.1:8080/ws');
const t = setTimeout(() => { console.log('0'); ws.close(); process.exit(0); }, 8000);
ws.addEventListener('message', (ev) => {
  if (typeof ev.data !== 'string') return;
  try { const m = JSON.parse(ev.data); if (m.type === 'stats' && Number(m.rx_msgs) > 0) { clearTimeout(t); console.log(String(m.rx_msgs)); ws.close(); process.exit(0); } } catch {}
});
ws.addEventListener('error', () => { console.log('0'); process.exit(0); });
"@
if ([int]$rx -le 0) {
  throw "gcsd 没有收到遥测（rx_msgs=0）。先让 gcsd 连上 SITL：gcsd --source tcp:127.0.0.1:5760 --listen 127.0.0.1:8080 --web web/dist"
}
Write-Host "链路正常（rx_msgs=$rx）"

function LayoutB64([string]$type) {
  $layout = @{ version = 1; name = "cpu-$type"; root = @{ kind = 'panel'; id = 'p1'; type = $type } } | ConvertTo-Json -Depth 6 -Compress
  return [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($layout))
}

function CpuOf([string]$url, [int]$secs = 15) {
  Get-Process msedge -ErrorAction SilentlyContinue | ForEach-Object { $_.Kill() }
  Start-Sleep -Milliseconds 1200
  $argList = @('--headless=new','--disable-gpu','--window-size=1400,900',
               "--user-data-dir=G:\RGCS\.tmp\edge-cpu-$([guid]::NewGuid().ToString('N').Substring(0,8))",
               $url)
  Start-Process -FilePath $edge -ArgumentList $argList | Out-Null
  Start-Sleep -Seconds 8
  $c0 = 0.0; Get-Process msedge -ErrorAction SilentlyContinue | ForEach-Object { $c0 += $_.TotalProcessorTime.TotalSeconds }
  Start-Sleep -Seconds $secs
  $c1 = 0.0; Get-Process msedge -ErrorAction SilentlyContinue | ForEach-Object { $c1 += $_.TotalProcessorTime.TotalSeconds }
  Get-Process msedge -ErrorAction SilentlyContinue | ForEach-Object { $_.Kill() }
  return [math]::Round((($c1 - $c0) / $secs) * 100, 1)
}

Write-Host '=== 逐面板前端 CPU（单核 %，headless+无GPU）==='
foreach ($t in @('hud','map','plot','scene3d','table','params','raw','log')) {
  $url = "$BASE/?layout=$([uri]::EscapeDataString((LayoutB64 $t)))"
  $pct = CpuOf $url
  Write-Host ("{0,-9} {1,6} %" -f $t, $pct)
}

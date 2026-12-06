param([int]$TargetPid, [int]$Count = 10, [int]$IntervalSec = 12)
# 采样某个进程的内存，用于判断长时间运行后是否还在增长。
# 用法：powershell -File scripts/mem-sample.ps1 -TargetPid 1234 -Count 10
$rows = @()
for ($i = 0; $i -lt $Count; $i++) {
  $p = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
  if (-not $p) { Write-Host 'process gone'; break }
  $row = '{0},{1},{2}' -f ((Get-Date).ToString('HH:mm:ss')), [math]::Round($p.WorkingSet64 / 1MB, 2), $p.Threads.Count
  Write-Host $row
  $rows += $row
  Start-Sleep -Seconds $IntervalSec
}
$rows | Set-Content 'G:\RGCS\.tmp\mem.csv'

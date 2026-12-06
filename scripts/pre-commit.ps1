# 提交前的完整门禁。**一次跑完 CI 会跑的每一项**。
#
# 为什么需要：我在同一个坑里踩了三次——
#   1. mav-core 的 let_and_return（clippy -D warnings，本地没加 flag）
#   2. perf_guard 的 unused import（clippy 失败但 git commit 照样执行）
#   3. cargo fmt / pnpm format:check（CI 红了两平台）
#
# 三次的共同点：**本地门禁比 CI 少做了一步**。所以把它写成一个脚本，
# 提交前跑这一条命令，就没有'本地绿 CI 红'的空间了。
#
# 注意：cargo / pnpm 把进度写到 stderr，PowerShell 会当成 ErrorRecord。
# 所以每次调用都临时放宽策略，只认退出码。
#
# 用法：powershell -File scripts/pre-commit.ps1

$root = Split-Path -Parent $PSScriptRoot
$fail = @()

function Step([string]$name, [string]$workdir, [scriptblock]$run, [int]$tail = 3) {
  Write-Host "[$name]" -NoNewline
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  Push-Location $workdir
  & $run 2>&1 | Select-Object -Last $tail | ForEach-Object { $_.ToString() }
  $code = $LASTEXITCODE
  Pop-Location
  $ErrorActionPreference = $prev
  if ($code -eq 0) { Write-Host '  ok' -ForegroundColor Green }
  else { Write-Host "  FAILED (exit $code)" -ForegroundColor Red; $script:fail += $name }
}

Step '1/6 cargo fmt --check' $root { cargo fmt --all -- --check } 2
# 必须带 -D warnings：CI 的 RUSTFLAGS 会把 warning 升成 error
Step '2/6 cargo clippy -D warnings' $root { cargo clippy --workspace --all-targets -- -D warnings } 2
Step '3/6 cargo test' $root { cargo test --workspace } 3

$web = Join-Path $root 'web'
Step '4/6 pnpm format:check' $web { pnpm format:check } 2
Step '5/6 pnpm lint' $web { pnpm lint } 2
Step '6/6 pnpm check + build' $web { pnpm check; if ($LASTEXITCODE -eq 0) { pnpm build } } 2

Write-Host ''
if ($fail.Count -eq 0) {
  Write-Host 'RESULT: 全部通过，可以提交' -ForegroundColor Green
  exit 0
}
Write-Host ('RESULT: 失败 - ' + ($fail -join ', ')) -ForegroundColor Red
exit 1

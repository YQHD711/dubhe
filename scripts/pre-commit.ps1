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
# 用法：powershell -File scripts/pre-commit.ps1

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  $fail = @()

  Write-Host '[1/6] cargo fmt --check'
  cargo fmt --all -- --check
  if ($LASTEXITCODE -ne 0) { $fail += 'cargo fmt' }

  Write-Host '[2/6] cargo clippy -D warnings'
  # 必须带 -D warnings：CI 的 RUSTFLAGS 会把 warning 升成 error
  cargo clippy --workspace --all-targets -- -D warnings
  if ($LASTEXITCODE -ne 0) { $fail += 'clippy' }

  Write-Host '[3/6] cargo test'
  cargo test --workspace 2>&1 | Select-Object -Last 3 | ForEach-Object { $_.ToString() }
  if ($LASTEXITCODE -ne 0) { $fail += 'cargo test' }

  Push-Location (Join-Path $root 'web')
  Write-Host '[4/6] pnpm format:check'
  pnpm format:check 2>&1 | Select-Object -Last 2 | ForEach-Object { $_.ToString() }
  if ($LASTEXITCODE -ne 0) { $fail += 'format:check' }

  Write-Host '[5/6] pnpm lint'
  pnpm lint 2>&1 | Select-Object -Last 2 | ForEach-Object { $_.ToString() }
  if ($LASTEXITCODE -ne 0) { $fail += 'lint' }

  Write-Host '[6/6] pnpm check + build'
  pnpm check 2>&1 | Select-Object -Last 2 | ForEach-Object { $_.ToString() }
  if ($LASTEXITCODE -ne 0) { $fail += 'check' }
  pnpm build 2>&1 | Select-Object -Last 2 | ForEach-Object { $_.ToString() }
  if ($LASTEXITCODE -ne 0) { $fail += 'build' }
  Pop-Location

  Write-Host ''
  if ($fail.Count -eq 0) {
    Write-Host 'RESULT: 全部通过，可以提交' -ForegroundColor Green
    exit 0
  } else {
    Write-Host ('RESULT: 失败 - ' + ($fail -join ', ')) -ForegroundColor Red
    exit 1
  }
} finally {
  Pop-Location
}

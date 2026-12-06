# 交叉编译全部三个目标平台：win-x64 / linux-x64 / linux-arm64。
#
# 没有 macOS —— 目标平台只有 Windows 与 Linux（含 Jetson 的 aarch64）。
# 这也顺手消掉了"从 Windows 交叉编译 macOS 不可行"这个矛盾，见 docs/DECISIONS.md D-003。
#
# 前置：
#   cargo install cargo-zigbuild      # 用 zig 自带的 libc，不需要 Docker
#   pip install ziglang              # 或者从 ziglang.org 装 zig
#   rustup target add x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu
#
# 用法： .\scripts\cross-build.ps1 [-Release]

param(
    [switch]$Release
)

$ErrorActionPreference = "Stop"
$profileName = if ($Release) { "release" } else { "debug" }

# zig 常常不在 PATH 里（pip install ziglang 会把它放进 site-packages）。
# 找不到时自动从 python 包里定位，避免"明明装了却检出不到"。
if (-not (Get-Command zig -ErrorAction SilentlyContinue)) {
    try {
        $zdir = python -c "import ziglang,os;print(os.path.dirname(ziglang.__file__))" 2>$null
        if ($zdir -and (Test-Path (Join-Path $zdir "zig.exe"))) {
            $env:PATH = "$zdir;$env:PATH"
            Write-Host "zig 来自 python ziglang 包: $zdir" -ForegroundColor DarkGray
        }
    } catch { }
}
$targets = @(
    "x86_64-pc-windows-msvc",
    "x86_64-unknown-linux-gnu",
    "aarch64-unknown-linux-gnu"
)

foreach ($t in $targets) {
    Write-Host "=== $t ===" -ForegroundColor Cyan
    if ($t -eq "x86_64-pc-windows-msvc") {
        cargo build -p gcsd --$profileName --target $t
    } else {
        # Linux 目标走 zigbuild；zig 找不到就明确报错，不要静默降级成"只编译了 native"
        $hasZig = Get-Command zig -ErrorAction SilentlyContinue
        $hasZigbuild = (cargo --list | Select-String -Pattern "^\s*zigbuild\b")
        if ($hasZig -and $hasZigbuild) {
            cargo zigbuild -p gcsd --$profileName --target $t
        } else {
            Write-Host "缺少 zig / cargo-zigbuild，跳过 $t" -ForegroundColor Yellow
            Write-Host "  安装： cargo install cargo-zigbuild ; pip install ziglang"
            continue
        }
    }
}

$out = "dist"
New-Item -ItemType Directory -Force -Path $out | Out-Null
foreach ($t in $targets) {
    $exe = if ($t -like "*windows*") { "gcsd.exe" } else { "gcsd" }
    $src = "target/$t/$profileName/$exe"
    if (Test-Path $src) {
        $dst = "$out/gcsd-$t$([System.IO.Path]::GetExtension($exe))"
        Copy-Item $src $dst -Force
        Write-Host "产物： $dst" -ForegroundColor Green
    }
}
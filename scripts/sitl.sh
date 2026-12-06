#!/usr/bin/env bash
# SITL 联调（Linux / Jetson 版），与 sitl.ps1 行为一致。
#
# 见 docs/PITFALLS.md E1：MP 与新系统不能同时连同一个入口，必须由 mavproxy 复制。
set -euo pipefail

MASTER="${1:-tcp:127.0.0.1:5760}"
MP_PORT="${2:-5770}"
GCS_PORT="${3:-5771}"

if command -v mavproxy.py >/dev/null 2>&1; then
  MAVPROXY=mavproxy.py
elif command -v mavproxy >/dev/null 2>&1; then
  MAVPROXY=mavproxy
elif python3 -c 'import MAVProxy' >/dev/null 2>&1; then
  MAVPROXY="python3 -m MAVProxy"
else
  echo "没有找到 mavproxy。安装：pip install MAVProxy" >&2
  echo "临时替代：gcsd --source $MASTER （此时 MP 不能用）" >&2
  exit 1
fi

echo "MAVProxy 转发：$MASTER"
echo "  MP   连 -> tcp:127.0.0.1:$MP_PORT"
echo "  gcsd 连 -> tcp:127.0.0.1:$GCS_PORT"

exec $MAVPROXY --master="$MASTER" --out="tcpin:127.0.0.1:$MP_PORT" --out="tcpin:127.0.0.1:$GCS_PORT"

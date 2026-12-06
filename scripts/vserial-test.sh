#!/bin/bash
# 串口路径端到端测试（Linux / WSL）。用 pty 造虚拟串口，把 tlog 灌进去，
# 验证 gcsd 能通过 serial: 端点读通链路。
#
# 用法：bash scripts/vserial-test.sh [tlog] [次数]
#
# 为什么必须「等链路已建立再投喂」：
#   serialport 在 open 时会 tcflush(TCIOFLUSH) 清空输入缓冲
#   （serialport-4.10.1/src/posix/tty.rs:173）。抢跑的数据会被直接丢掉，
#   表现为「打开串口成功、链路已建立，但 5 秒收不到心跳」。
#   真实串口同样如此：设备要等主机打开端口后才开始发才不丢。
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
TLOG=${1:-$ROOT/data/logs/live.tlog}
TIMES=${2:-3}
BIN=${GCSD_BIN:-$ROOT/target/x86_64-unknown-linux-gnu/release/gcsd}

if [ ! -f "$TLOG" ]; then echo "没有 tlog：$TLOG"; exit 2; fi
if [ ! -x "$BIN" ]; then echo "没有二进制：$BIN"; exit 2; fi

PASS=0
for n in $(seq 1 "$TIMES"); do
  rm -f /tmp/rgcs_pty.txt /tmp/rgcs_go
  python3 "$HERE/vserial_feed.py" "$TLOG" --loop > /tmp/feed.out 2> /tmp/feed.log &
  FEED=$!
  for _ in $(seq 1 20); do [ -s /tmp/rgcs_pty.txt ] && break; sleep 0.3; done
  PTY=$(cat /tmp/rgcs_pty.txt 2>/dev/null)
  if [ -z "$PTY" ]; then echo "run $n: 拿不到 pty"; kill $FEED 2>/dev/null; continue; fi

  "$BIN" --source "serial:$PTY:115200" --listen 127.0.0.1:18097 --web "$ROOT/web/dist" --no-params > /tmp/ser.log 2>&1 &
  G=$!
  # 等 open 完成（= tcflush 已发生），再开始投喂
  for _ in $(seq 1 40); do grep -q "链路已建立" /tmp/ser.log 2>/dev/null && break; sleep 0.2; done
  sleep 0.5
  touch /tmp/rgcs_go
  sleep 8

  HB=$(grep -c "链路失效" /tmp/ser.log 2>/dev/null || true)
  HB=${HB:-0}
  if [ "$HB" -eq 0 ]; then
    echo "run $n: PASS（读到心跳，链路未失效）"
    PASS=$((PASS + 1))
  else
    echo "run $n: FAIL（链路被判失效）"
    grep -E "打开串口|链路" /tmp/ser.log | head -3
  fi
  kill $G $FEED 2>/dev/null
  sleep 1
done
echo "---"
echo "$PASS/$TIMES 通过"
[ "$PASS" -eq "$TIMES" ] && echo "RESULT: PASS" || echo "RESULT: FAIL"

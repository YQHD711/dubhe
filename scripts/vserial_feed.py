#!/usr/bin/env python3
"""把一个 .tlog 灌进虚拟串口（pty），用来验证 transport 的**串口路径**。

为什么要这个：`crates/transport` 的串口实现此前只有代码、从没被真正跑过
（TASKS 里 T0-004 一直标着"代码已写未测"）。没有真机也能测——用 pty 造一个
串口，把录好的 MAVLink 流灌进去，gcsd 从另一端连 `serial:<pty>:115200`。

用法：
    python3 vserial_feed.py <file.tlog>
它会打印 pty 的从设备路径到 stdout 第一行，之后保持运行并持续投喂。

退出：Ctrl-C 或杀进程。
"""

import os
import pty
import sys
import time


def frames(path):
    """从 tlog 里切出 MAVLink 帧（跳过 8 字节大端时间戳）。"""
    data = open(path, 'rb').read()
    pos = 0
    out = []
    base = None
    while pos + 8 <= len(data):
        ts = int.from_bytes(data[pos:pos + 8], 'big')
        pos += 8
        if pos >= len(data):
            break
        stx = data[pos]
        if stx == 0xFE:
            ln = data[pos + 1]
            total = 1 + 5 + ln + 2
        elif stx == 0xFD:
            ln = data[pos + 1]
            incompat = data[pos + 2]
            sig = 13 if (incompat & 0x01) else 0
            total = 1 + 9 + ln + 2 + sig
        else:
            # 失步：往后挪一字节重试
            pos -= 7
            continue
        if pos + total > len(data):
            break
        if base is None:
            base = ts
        out.append((ts - base, data[pos:pos + total]))
        pos += total
    return out


def main():
    if len(sys.argv) < 2:
        print('用法: vserial_feed.py <file.tlog>', file=sys.stderr)
        return 2
    path = sys.argv[1]
    fr = frames(path)
    if not fr:
        print('tlog 里没有可用帧', file=sys.stderr)
        return 1

    master, slave = pty.openpty()
    name = os.ttyname(slave)
    # 同时写到文件与 stdout：shell 里重定向 stdout 有时会被缓冲/时序坑到，
    # 写文件是最可靠的取路径方式。
    try:
        with open('/tmp/rgcs_pty.txt', 'w') as f:
            f.write(name + '\n')
    except OSError:
        pass
    print(name, flush=True)
    print(f'[feed] {len(fr)} 帧，{(fr[-1][0] / 1e6):.2f} 秒', file=sys.stderr, flush=True)

    # 需要把 pty 设成 raw：否则默认的行规程会把 0x0D 之类的字节改写掉，
    # MAVLink 帧就废了。这是虚拟串口最容易踩的一脚。
    import tty
    tty.setraw(slave)
    tty.setraw(master)

    # **必须等消费者就位再开始投喂**。
    # pty 的缓冲区只有几 KB，而 10 秒的 MAVLink 流远大于它：如果 gcsd 还没打开
    # 从设备就开始写，master 端会阻塞甚至丢数据，最后表现为"链路建立了但收不到心跳"。
    # 现实里串口也是这样：先设备上电、链路起来，再开始灌数据。
    go = '/tmp/rgcs_go'
    waited = 0.0
    while not os.path.exists(go):
        time.sleep(0.1)
        waited += 0.1
        if waited > 30:
            print('[feed] 等不到 go 信号，超时', file=sys.stderr, flush=True)
            break
    # 消费者（gcsd）打开从设备时可能重置 termios：如果它没把终端设成 raw，
    # 默认的**行规程（cooked）会按行缓冲**——MAVLink 帧里几乎没有换行，
    # 于是 read() 一直等不到数据，表现为"链路建立了但收不到任何帧"。
    # 这里在消费者就位后**重新设一次 raw**，用来判定问题到底在哪一侧。
    tty.setraw(slave)
    print(f'[feed] 消费者就位（等了 {waited:.1f}s），已重设 raw，开始投喂', file=sys.stderr, flush=True)

    # 循环投喂：串口在 open 时可能 tcflush 输入队列，加上 pty 缓冲有限，
    # 一次性重放很容易"数据在 open 之前就到了、被 flush 掉"。
    # 循环重放让连接在任何时刻都能收到完整流。
    loop_forever = '--loop' in sys.argv

    t0 = time.monotonic()
    written = 0
    nbytes = 0
    errs = 0
    for offset_ns, frame in (fr if not loop_forever else (fr * 1000)):
        target = offset_ns / 1e9
        now = time.monotonic() - t0
        if target > now:
            time.sleep(target - now)
        try:
            n = os.write(master, frame)
            nbytes += n
            written += 1
        except OSError as e:
            errs += 1
            if errs <= 3:
                print(f'[feed] 写失败: {e}', file=sys.stderr, flush=True)
            time.sleep(0.01)
    print(
        f'[feed] 投喂结束：帧 {written}/{len(fr)}，字节 {nbytes}，写失败 {errs}',
        file=sys.stderr,
        flush=True,
    )

    # 保持 pty 活着，让 gcsd 继续读（否则 EOF 会让链路判定断开）
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == '__main__':
    sys.exit(main())

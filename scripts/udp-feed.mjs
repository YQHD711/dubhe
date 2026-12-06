// 把 .tlog 里的 MAVLink 帧按 UDP 发出去，用来验证 transport 的 udpin/udpout 端点。
//
// 为什么需要：PLAN 里"WiFi 数传"就是 UDP，这在本项目里**从来没被测过**——
// 回归套件走的全是 TCP。而 udp 与 tcp 的差异恰好是容易出错的地方：
//   - udpin 是先 bind 再 recvfrom，"对端地址"只有在收到第一个包后才知道
//   - udpout 反过来，要先知道对端才能发
// 这两条路径的代码是不同的。
//
// 用法：node scripts/udp-feed.mjs <file.tlog> [host:port] [repeat]

import { readFileSync } from 'node:fs';
import dgram from 'node:dgram';

const file = process.argv[2];
const target = process.argv[3] || '127.0.0.1:14551';
const repeat = Number(process.argv[4] || 3);
if (!file) {
  console.error('用法: node scripts/udp-feed.mjs <file.tlog> [host:port] [repeat]');
  process.exit(2);
}

// ---- 从 tlog 切出帧（跳过 8 字节大端时间戳）----
function frames(path) {
  const data = readFileSync(path);
  const out = [];
  let pos = 0;
  while (pos + 8 <= data.length) {
    const ts = Number(data.readBigUInt64BE(pos));
    pos += 8;
    if (pos >= data.length) break;
    const stx = data[pos];
    let total;
    if (stx === 0xfe) {
      total = 1 + 5 + data[pos + 1] + 2;
    } else if (stx === 0xfd) {
      const ln = data[pos + 1];
      const sig = data[pos + 2] & 0x01 ? 13 : 0;
      total = 1 + 9 + ln + 2 + sig;
    } else {
      pos -= 7;
      continue;
    }
    if (pos + total > data.length) break;
    out.push({ ts, buf: data.subarray(pos, pos + total) });
    pos += total;
  }
  return out;
}

const fr = frames(file);
if (fr.length === 0) {
  console.error('tlog 里没有可用帧');
  process.exit(1);
}
console.log(`${fr.length} 帧 -> udp ${target}（重复 ${repeat} 轮）`);

const [host, portStr] = target.split(':');
const sock = dgram.createSocket('udp4');
let sent = 0;

// 一次性全发（UDP 无连接，不需要按时间间隔；但要避开接收端缓冲溢出，
// 所以每轮之间稍作停顿）
for (let r = 0; r < repeat; r++) {
  for (const f of fr) {
    sock.send(f.buf, Number(portStr), host);
    sent++;
  }
  await new Promise((res) => setTimeout(res, 200));
}
console.log(`已发送 ${sent} 个 UDP 包`);
sock.close();

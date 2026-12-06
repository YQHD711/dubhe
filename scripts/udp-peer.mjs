// 扮演"飞控端"的 UDP 对端：验证 udpout 端点（gcsd 主动连我们）。
//
// udpout 与 udpin 的差别就在"谁先知道谁"：
//   udpin  = 我 bind，等你发第一包，我记住你
//   udpout = 我 connect 到你，双向都走这条已连接的 socket
//
// 用法：node scripts/udp-peer.mjs <listen-port> <file.tlog> [seconds]

import { readFileSync } from 'node:fs';
import dgram from 'node:dgram';

const port = Number(process.argv[2] || 14553);
const tlog = process.argv[3];
const secs = Number(process.argv[4] || 6);

function frames(path) {
  const data = readFileSync(path);
  const out = [];
  let pos = 0;
  while (pos + 8 <= data.length) {
    pos += 8;
    if (pos >= data.length) break;
    const stx = data[pos];
    let total;
    if (stx === 0xfe) total = 1 + 5 + data[pos + 1] + 2;
    else if (stx === 0xfd) total = 1 + 9 + data[pos + 1] + 2 + (data[pos + 2] & 0x01 ? 13 : 0);
    else { pos -= 7; continue; }
    if (pos + total > data.length) break;
    out.push(data.subarray(pos, pos + total));
    pos += total;
  }
  return out;
}

const fr = tlog ? frames(tlog) : [];
const sock = dgram.createSocket('udp4');
let peer = null;
let got = 0;

sock.on('message', (msg, rinfo) => {
  got++;
  if (!peer) {
    peer = rinfo;
    console.log(`gcsd 发来第一包（${msg.length} 字节）来自 ${rinfo.address}:${rinfo.port}`);
    // 开始回放 tlog 当作"飞控数据"
    if (fr.length > 0) {
      let i = 0;
      const timer = setInterval(() => {
        if (i >= fr.length) { clearInterval(timer); return; }
        sock.send(fr[i++], rinfo.port, rinfo.address);
      }, 5);
    }
  }
});

sock.bind(port, '127.0.0.1', () => console.log(`监听 ${port}`));

setTimeout(() => {
  console.log(`---`);
  console.log(`收到 gcsd 的包: ${got}`);
  console.log(`回放帧数: ${fr.length}`);
  console.log(got > 0 ? 'RESULT: PASS（udpout 发送方向通）' : 'RESULT: FAIL（没收到 gcsd 的包）');
  sock.close();
  process.exit(got > 0 ? 0 : 1);
}, secs * 1000);

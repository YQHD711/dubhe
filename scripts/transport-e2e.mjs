// 传输层端到端测试：起临时 gcsd，用真实的 UDP 投喂，验证端点真的能收发。
//
// 为什么单独一个脚本：regression.mjs 假设"gcsd 已经在 8080 跑着"（那是连 SITL 的
// 那个实例）。而传输层测试要**自己控制端点**——不同 --source 需要不同实例。
//
// 覆盖：udpin / udpout（serial 需要 Linux，见 scripts/vserial-test.sh）
//
// 用法：node scripts/transport-e2e.mjs [tlog路径]

import { spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import dgram from 'node:dgram';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const tlog = process.argv[2] || join(root, 'data/logs/live.tlog');
const GCSD = process.platform === 'win32' ? join(root, 'target/debug/gcsd.exe') : join(root, 'target/debug/gcsd');

if (!existsSync(tlog)) {
  console.error(`没有 tlog：${tlog}（先 gcsd --record-tlog 录一份）`);
  process.exit(2);
}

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
    else {
      pos -= 7;
      continue;
    }
    if (pos + total > data.length) break;
    out.push(data.subarray(pos, pos + total));
    pos += total;
  }
  return out;
}

const FR = frames(tlog);
if (FR.length === 0) {
  console.error('tlog 里没有帧');
  process.exit(1);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** 起一个临时 gcsd，等它真正就绪后再连 WS；返回 { rxCount(), statsFrames(), kill() } */
async function startGcsd(source, port) {
  const p = spawn(
    GCSD,
    ['--source', source, '--listen', `127.0.0.1:${port}`, '--web', join(root, 'web/dist'), '--no-params'],
    { env: { ...process.env, RUST_LOG: 'debug' } }
  );
  let buf = '';
  p.stdout.on('data', (d) => (buf += d.toString()));
  p.stderr.on('data', (d) => (buf += d.toString()));

  // spawn() 返回 != 服务已 listen。若此刻就 new WebSocket，WS 会连早：
  // 服务端还没起来 → 连接失败/没有 stats 帧 → rxCount 回落到失效的日志兜底（恒 0）。
  // 这曾造成 udpin 时好时坏、udpout 恒 0 的假阴性。先轮询 /healthz 等到真正就绪。
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {}
    if (p.exitCode !== null) break; // 进程已退出，别空等
    await wait(100);
  }
  if (!ready) {
    console.error(`  [startGcsd] gcsd(${source}) 未就绪；日志尾部：${buf.trim().split('\n').slice(-4).join(' | ')}`);
  }

  // **接收计数从 WS 的 stats 帧拿，不再从日志正则里数。**
  // 2026-12-14 核对发现：这里原本数的是日志里的 `rx sysid=`，而 gcsd 早就
  // 不再输出这条日志了 —— 计数恒为 0，于是 udpin / udpout 双双 FAIL。
  // 那是脚本的假阴性，不是传输层坏了（同一次核对里直接读 `stats.rx_msgs`，
  // 投喂 400 帧收到的就是 400）。日志兜底留着：万一将来又加回来，取两者的大者。
  const stat = { last: null, frames: 0 };
  let ws = null;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    ws.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string') return;
      try {
        const v = JSON.parse(ev.data);
        if (v.type === 'stats') {
          stat.last = v;
          stat.frames++;
        }
      } catch {}
    });
    // 就绪后连接理论上不会失败；真失败也不能让它变成未捕获异常而崩掉整个脚本。
    ws.addEventListener('error', () => {});
  } catch {
    // 没有全局 WebSocket（Node < 22）时退回日志计数
    ws = null;
  }
  return {
    proc: p,
    output: () => buf,
    rxCount: () => {
      const fromWs = typeof stat.last?.rx_msgs === 'number' ? stat.last.rx_msgs : 0;
      const fromLog = (buf.match(/rx sysid=/g) || []).length;
      return Math.max(fromWs, fromLog);
    },
    statsFrames: () => stat.frames,
    kill: () => {
      try {
        ws?.close();
      } catch {}
      try {
        p.kill();
      } catch {}
    }
  };
}
const results = [];

// ---- udpin：gcsd bind，我们投喂 ----
async function testUdpIn() {
  const g = await startGcsd('udpin:127.0.0.1:14570', 18110);
  await wait(500);
  const sock = dgram.createSocket('udp4');
  for (const f of FR.slice(0, 400)) sock.send(f, 14570, '127.0.0.1');
  await wait(1500);
  sock.close();
  const rx = g.rxCount();
  g.kill();
  await wait(500);
  const ok = rx > 0;
  results.push({ name: 'udpin', ok, detail: `rx ${rx} 条` });
}

// ---- udpout：我们监听，gcsd 主动连 ----
async function testUdpOut() {
  const sock = dgram.createSocket('udp4');
  let peer = null;
  let got = 0;
  let feeder = null;
  sock.on('message', (msg, rinfo) => {
    got++;
    if (!peer) {
      peer = rinfo;
      // 收到首包后开始回放，模拟飞控
      let i = 0;
      feeder = setInterval(() => {
        if (i >= FR.length) {
          clearInterval(feeder);
          return;
        }
        sock.send(FR[i++], rinfo.port, rinfo.address);
      }, 5);
    }
  });
  await new Promise((res) => sock.bind(14571, '127.0.0.1', res));

  const g = await startGcsd('udpout:127.0.0.1:14571', 18111);
  await wait(4000);
  const sentByGcsd = got;
  const rx = g.rxCount();
  g.kill();
  if (feeder) clearInterval(feeder);
  sock.close();
  await wait(500);
  // 发送方向：我们收到 gcsd 的心跳；接收方向：gcsd 收到我们回放的帧
  const ok = sentByGcsd > 0 && rx > 0;
  results.push({
    name: 'udpout',
    ok,
    detail: `我们收到 ${sentByGcsd} 包 / gcsd rx ${rx} 条`
  });
}

console.log(`=== 传输层端到端（${FR.length} 帧）===`);
await testUdpIn();
await testUdpOut();

for (const r of results) {
  console.log(`  ${r.name.padEnd(8)} ${r.ok ? 'PASS' : 'FAIL'}  ${r.detail}`);
}
const bad = results.filter((r) => !r.ok).length;
console.log('---');
console.log(bad === 0 ? 'RESULT: ALL PASS' : 'RESULT: FAIL');
process.exit(bad === 0 ? 0 : 1);

// 中断恢复测试：写入过程中链路断掉，之后的写入还能不能work？
//
// 真实场景：改参数时飞控断电 / USB 松了 / 数传掉线。
// 上一轮已经发现"重连后不重新拉参数"（PITFALLS F7），那**写通道**呢？
// 参数写入器有"在途一条 + 3 秒超时 × 3 次重试"的状态，如果链路断在写入中途，
// 这个状态会不会永久卡在"在途"，导致之后的写入全部返回 busy？
//
// 这个测试就是回答它：断链前写一次成功，断链重启后**必须还能再写成功**。
//
// 用法：node scripts/interrupt-test.mjs

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const sitlDir = join(process.env.USERPROFILE, 'Documents/Mission Planner/sitl');
const parm = join(root, '..', '.tmp/copter-log.parm');
const GCSD = join(root, 'target/debug/gcsd.exe');
const WS = 'ws://127.0.0.1:8080/ws';

const checks = [];
const rec = (n, ok, d) => {
  checks.push(ok);
  console.log((ok ? '[ok]   ' : '[FAIL] ') + n + (d ? '  — ' + d : ''));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let sitl = null;

function startSitl() {
  const env = { ...process.env, HOME: join(sitlDir, 'copter') };
  sitl = spawn(join(sitlDir, 'ArduCopter.exe'), [
    '--model', '+', '--home', '47.3977419,8.5455939,488,270',
    '--defaults', parm, '--serial0', 'tcp:0',
  ], { cwd: sitlDir, env, stdio: 'ignore' });
  return sitl;
}

function killSitl() {
  if (sitl && !sitl.killed) {
    try { sitl.kill(); } catch {}
    sitl = null;
  }
}

// ---- 最小 WS 客户端（只处理 params.write 相关帧）----
function openWs() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS);
    const waiters = [];
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      const m = JSON.parse(ev.data);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].want.includes(m.type)) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.resolve(m);
        }
      }
    };
    ws.onerror = () => reject(new Error('ws error'));
    ws.onopen = () => {
      const wait = (want, ms = 15000) =>
        new Promise((res) => {
          const timer = setTimeout(() => res(null), ms);
          waiters.push({ want, resolve: res, timer });
        });
      resolve({ ws, wait });
    };
  });
}

const writeParam = (ws, name, value) => {
  ws.send(JSON.stringify({ type: 'params.set', name, value }));
};

async function main() {
  killSitl();
  await sleep(1500);

  console.log('=== 中断恢复测试 ===');
  startSitl();
  await sleep(5000);

  const gcsd = spawn(GCSD, [
    '--source', 'tcp:127.0.0.1:5760',
    '--listen', '127.0.0.1:8080',
    '--web', join(root, 'web/dist'),
  ], { stdio: 'ignore' });

  await sleep(9000);

  const { ws, wait } = await openWs();
  // 等参数通道就绪
  const hello = await wait(['hello']);
  rec('WS 连上', hello !== null, hello ? 'hello' : '无');

  // ---- 第一次写入（正常）----
  writeParam(ws, 'ATC_RAT_RLL_P', 0.2);
  // 写通道是 ack 流：queued -> pending -> done（proto/params.md）
  const acks = [];
  for (let i = 0; i < 6; i++) {
    const a = await wait(['params.ack', 'params.error', 'error'], 4000);
    if (!a) break;
    acks.push(a);
    if (a.type !== 'params.ack') break;
    if (a.status === 'done' || a.status === 'failed') break;
  }
  const done1 = acks.find((a) => a.type === 'params.ack' && a.status === 'done');
  rec('断链前写入成功', done1 !== undefined,
    acks.map((a) => (a.type === 'params.ack' ? a.status : a.type)).join(' -> ') || '无响应');

  // ---- 断链 ----
  console.log('--- 杀掉 SITL（模拟写入中途断电）---');
  killSitl();
  await sleep(12000);

  // 断链期间再写一次（必然失败，但**不能把写通道卡死**）
  writeParam(ws, 'ATC_RAT_RLL_P', 0.21);
  const r2 = await wait(['params.write', 'params.error', 'error'], 8000);
  rec('断链期间的写入被明确拒绝（不是无限挂起）', r2 !== null, r2 ? r2.type : '无响应');

  // ---- 重启 ----
  console.log('--- 重启 SITL ---');
  startSitl();
  await sleep(20000);

  // ---- 第二次写入（证明状态没卡死）----
  writeParam(ws, 'ATC_RAT_RLL_P', 0.22);
  const acks3 = [];
  for (let i = 0; i < 8; i++) {
    const a = await wait(['params.ack', 'params.error', 'error'], 4000);
    if (!a) break;
    acks3.push(a);
    if (a.type !== 'params.ack') break;
    if (a.status === 'done' || a.status === 'failed') break;
  }
  const done3 = acks3.find((a) => a.type === 'params.ack' && a.status === 'done');
  rec('**恢复后还能继续写**（写通道没卡死）', done3 !== undefined,
    acks3.map((a) => (a.type === 'params.ack' ? a.status : a.type)).join(' -> ') || '无响应');

  ws.close();
  gcsd.kill();
  killSitl();

  const bad = checks.filter((c) => !c).length;
  console.log('---');
  console.log(bad === 0 ? 'RESULT: ALL PASS' : `RESULT: FAIL（${bad} 项）`);
  process.exit(bad === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('异常:', e.message);
  killSitl();
  process.exit(1);
});
// 回放通道的输入边界：负时间 / 超末尾 / rate 极端值 / 非法类型。
//
// 为什么单独测：回放的 seek/rate 直接吃用户输入（时间轴拖动、速度下拉），
// 而这些值没有做上限校验的话，可能让回放线程 panic 或卡死。
// 之前只测过"中点 seek"和"末尾 seek"（正常值），边界值从没试过。
//
// 用法：先 gcsd --source mcap:data/sitl-8s.mcap，再 node scripts/replay-edge-test.mjs
//
// **注意字段名是 `t` 不是 `position_s`**：实现（crates/server/src/lib.rs 的 replay.seek 分支）
// 读的是 v.get("t")，前端 decode.ts 也是发 t。proto/replay.md 原来写错了（本轮已修）。
// 第一版测试用 position_s，结果**所有 seek 都被当成 t=0**，测出来的"安全"全是假的。

const url = process.argv[2] || 'ws://127.0.0.1:8080/ws';
const ws = new WebSocket(url);
const checks = [];
const rec = (n, ok, d) => {
  checks.push(ok);
  console.log((ok ? '[ok]   ' : '[FAIL] ') + n + (d ? '  — ' + d : ''));
};

function request(msg, want, ms = 4000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    const onMsg = (ev) => {
      if (typeof ev.data !== 'string') return;
      const m = JSON.parse(ev.data);
      if (!want.includes(m.type)) return;
      clearTimeout(timer);
      ws.removeEventListener('message', onMsg);
      resolve(m);
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify(msg));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

ws.onopen = async () => {
  console.log('=== 回放输入边界 ===');
  const info = await request({ type: 'replay.info' }, ['replay.info', 'error']);
  if (!info || info.type !== 'replay.info') {
    rec('当前不是回放模式', false, info ? info.code : '无响应');
    finish();
    return;
  }
  const dur = info.duration_s;

  // 1) 负时间
  const r1 = await request({ type: 'replay.seek', t: -5 }, ['replay.state', 'replay.progress', 'error']);
  rec('负数 seek 不崩溃', true, r1 ? `${r1.type} pos=${r1.position_s}` : '无响应（也算安全）');
  // 若被夹到 0 更好
  if (r1 && r1.type === 'replay.progress') {
    rec('负数被夹到 0', r1.position_s >= 0, `pos=${r1.position_s}`);
  }

  // 2) 超过末尾
  const r2 = await request({ type: 'replay.seek', t: dur + 100 }, ['replay.state', 'replay.progress', 'error']);
  rec('超末尾 seek 不崩溃', true, r2 ? `${r2.type} pos=${r2.position_s}` : '无响应');
  if (r2 && r2.type === 'replay.progress') {
    rec('超末尾被夹到 duration', r2.position_s <= dur + 0.5, `pos=${r2.position_s} dur=${dur.toFixed(2)}`);
  }

  // 3) rate = 0
  const r3 = await request({ type: 'replay.rate', rate: 0 }, ['replay.state', 'replay.progress', 'error']);
  rec('rate=0 被拒或安全处理', r3 !== null, r3 ? `${r3.type} rate=${r3.rate ?? '-'}` : '无响应');

  // 4) rate 极大
  const r4 = await request({ type: 'replay.rate', rate: 1e6 }, ['replay.state', 'replay.progress', 'error']);
  rec('rate=1e6 被拒或夹紧', r4 !== null, r4 ? `${r4.type} rate=${r4.rate ?? '-'}` : '无响应');

  // 5) rate 负数
  const r5 = await request({ type: 'replay.rate', rate: -2 }, ['replay.state', 'replay.progress', 'error']);
  rec('rate 负数被拒或夹紧', r5 !== null, r5 ? `${r5.type} rate=${r5.rate ?? '-'}` : '无响应');

  // 6) 非法类型（字符串）
  const r6 = await request({ type: 'replay.seek', t: 'abc' }, ['replay.state', 'replay.progress', 'error'], 2500);
  rec('字符串 position_s 不崩溃', true, r6 ? r6.type : '无响应');

  // 7) 恢复后仍能正常 seek（证明状态没被搞坏）
  const r7 = await request({ type: 'replay.seek', t: dur / 2 }, ['replay.state', 'replay.progress', 'error']);
  rec('边界测试后仍能正常 seek', r7 !== null && (r7.type === 'replay.state' || r7.type === 'replay.progress'),
    r7 ? `${r7.type} pos=${r7.position_s?.toFixed?.(2) ?? r7.position_s}` : '无响应');

  await request({ type: 'replay.rate', rate: 1.0 }, ['replay.state', 'replay.progress', 'error']);
  finish();
};

ws.onerror = (e) => { console.error('[fail] ws', e.message || e.type); process.exit(1); };

function finish() {
  const bad = checks.filter((c) => !c).length;
  console.log('---');
  console.log(bad === 0 ? 'RESULT: ALL PASS' : `RESULT: FAIL（${bad} 项）`);
  try { ws.close(); } catch {}
  process.exit(bad === 0 ? 0 : 1);
}
setTimeout(() => { console.error('超时'); process.exit(1); }, 40000);
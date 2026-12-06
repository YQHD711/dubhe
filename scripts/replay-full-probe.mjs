// 回放通道完整验证（proto/replay.md）。
//
// 之前只测过 replay.info —— 那是"能不能读到大盘信息"，不是"回放能不能用"。
// 这里把 play / pause / seek / rate 全跑一遍，并验证两个容易出错的地方：
//
//   1. **seek 之后必须重推全部脏字段**（之前有 bug：seek 只推 9-11 个字段，
//      前端画面停在旧值上，看起来像"seek 没生效"）
//   2. **play 期间帧必须连续推进**，pause 后必须停住
//
// 用法：先 gcsd --source mcap:data/sitl-8s.mcap --listen 127.0.0.1:8080 ...
//       node scripts/replay-full-probe.mjs [ws://127.0.0.1:8080/ws]

const url = process.argv[2] || 'ws://127.0.0.1:8080/ws';
const ws = new WebSocket(url);
ws.binaryType = 'arraybuffer';
const checks = [];
const rec = (name, ok, detail) => {
  checks.push(ok);
  console.log((ok ? '[ok]   ' : '[FAIL] ') + name + (detail ? '  — ' + detail : ''));
};

let frames = 0;
let lastDirty = 0;
const progress = [];

function request(msg, wantTypes, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    const onMsg = (ev) => {
      if (typeof ev.data !== 'string') return;
      const m = JSON.parse(ev.data);
      if (!wantTypes.includes(m.type)) return;
      clearTimeout(timer);
      ws.removeEventListener('message', onMsg);
      resolve(m);
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify(msg));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

ws.onmessage = (ev) => {
  if (typeof ev.data === 'string') {
    const m = JSON.parse(ev.data);
    if (m.type === 'replay.progress') progress.push(m);
    return;
  }
  // 二进制 = 遥测帧；头 2 字节是 dirty 字段数
  frames++;
  const v = new DataView(ev.data);
  lastDirty = v.getUint16(0, true);
};

ws.onopen = async () => {
  console.log('>> 回放通道完整验证');

  // ---- 1. info ----
  const info = await request({ type: 'replay.info' }, ['replay.info', 'error']);
  if (!info || info.type !== 'replay.info') {
    rec('当前不是回放模式', false, info ? info.code : '无响应');
    finish();
    return;
  }
  rec('info', info.duration_s > 0 && info.frames > 0, `${info.frames} 帧 / ${info.duration_s.toFixed(2)} s`);

  // ---- 2. play ----
  const f0 = frames;
  await request({ type: 'replay.play' }, ['replay.progress']);
  await sleep(1500);
  const played = frames - f0;
  rec('play 期间帧在推进', played > 3, `${played} 帧 / 1.5 s`);

  // ---- 3. pause ----
  await request({ type: 'replay.pause' }, ['replay.progress']);
  await sleep(300);
  const p0 = frames;
  await sleep(700);
  const during = frames - p0;
  rec('pause 后帧停住', during === 0, `暂停 0.7 s 收到 ${during} 帧`);

  // ---- 4. seek 到中点：必须重推全部字段 ----
  const mid = info.duration_s / 2;
  await request({ type: 'replay.seek', position_s: mid }, ['replay.progress']);
  await sleep(600);
  rec(
    'seek 后重推了全部脏字段',
    lastDirty >= 40,
    `dirty=${lastDirty}（seek 后应是"全字段重推"，不是增量）`
  );

  // ---- 5. seek 到末尾附近再回开头 ----
  await request({ type: 'replay.seek', position_s: info.duration_s - 0.2 }, ['replay.progress']);
  await sleep(300);
  const endDirty = lastDirty;
  await request({ type: 'replay.seek', position_s: 0 }, ['replay.progress']);
  await sleep(300);
  rec('末尾 seek 也重推（边界不越界）', endDirty >= 40 && lastDirty >= 40, `end=${endDirty} start=${lastDirty}`);

  // ---- 6. rate ----
  const r = await request({ type: 'replay.rate', rate: 2.0 }, ['replay.progress', 'error']);
  rec('rate 接受 2.0', r !== null && r.type === 'replay.progress', r ? `rate=${r.rate}` : '无响应');

  // rate 恢复，避免影响后续
  await request({ type: 'replay.rate', rate: 1.0 }, ['replay.progress', 'error']);
  await request({ type: 'replay.pause' }, ['replay.progress']);

  finish();
};

ws.onerror = (e) => { console.error('[fail] ws', e.message || e.type); process.exit(1); };

function finish() {
  const bad = checks.filter((c) => !c).length;
  console.log('---');
  console.log(`共收到 ${frames} 帧，progress 事件 ${progress.length} 个`);
  console.log(bad === 0 ? 'RESULT: ALL PASS' : `RESULT: FAIL（${bad} 项）`);
  try { ws.close(); } catch {}
  process.exit(bad === 0 ? 0 : 1);
}

setTimeout(() => { console.error('超时'); process.exit(1); }, 45000);

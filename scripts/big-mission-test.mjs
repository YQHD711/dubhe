// 大任务上传：N 个航点走完整的上传状态机，测耗时与正确性。
//
// 为什么需要：地图编辑可能产生几十上百个航点，而任务上传是
// **飞控逐条请求**（MISSION_REQUEST_INT{seq}），每次一个往返。
// 所以耗时随航点数线性增长，用户点"上传"要等多久是必须知道的。
//
// 用法：node scripts/big-mission-test.mjs [ws-url] [航点数]

const URL = process.argv[2] || 'ws://127.0.0.1:8080/ws';
const N = Number(process.argv[3] || 100);

const ws = new WebSocket(URL);
let t0 = 0;

// 造 N 个航点：沿一条直线排开，坐标在 1e-7 度量级，便于验证 int32 精确相等
const items = Array.from({ length: N }, (_, i) => ({
  lat: 47.3977419 + i * 0.0001,
  lon: 8.5455939 + i * 0.0001,
  alt: 50 + (i % 10) * 5,
  command: 16,
  frame: 6,
}));

ws.onopen = () => {};
ws.onerror = (e) => { console.error('[fail]', e.message || e.type); process.exit(1); };

ws.onmessage = (ev) => {
  if (typeof ev.data !== 'string') return;
  const m = JSON.parse(ev.data);

  if (m.type === 'hello' && t0 === 0) {
    t0 = Date.now();
    console.log(`上传 ${N} 个航点…`);
    ws.send(JSON.stringify({ type: 'mission.upload', items }));
    return;
  }

  if (m.type === 'mission.progress') {
    // 诊断：把每一条 progress 打出来，看清到底收到几条 done
    console.log(`  [progress] dir=${m.dir} stage=${m.stage} ${m.received}/${m.total}`);
  }
  if (m.type === 'mission.progress' && m.dir === 'upload') {
    if (m.stage === 'done') {
      const ms = Date.now() - t0;
      console.log(`上传完成：${m.received} 条 / ${ms} ms（${(ms / N).toFixed(1)} ms/条）`);
      // 立刻下载回来比对
      t0 = Date.now();
      if (!globalThis.__dlSent) {
        globalThis.__dlSent = true;
        ws.send(JSON.stringify({ type: 'mission.download' }));
      }
      return;
    }
  }

  if (m.type === 'mission.items') {
    const ms = Date.now() - t0;
    const got = m.items.length;
    // seq=0 是 home 占位，真实航点从 1 开始
    let bad = 0;
    for (let i = 0; i < Math.min(N, got - 1); i++) {
      const d = m.items[i + 1];
      const want = [Math.trunc(items[i].lat * 1e7), Math.trunc(items[i].lon * 1e7)];
      const have = [Math.trunc(d.lat * 1e7), Math.trunc(d.lon * 1e7)];
      if (want[0] !== have[0] || want[1] !== have[1]) bad++;
    }
    console.log(`下载回 ${got} 条 / ${ms} ms，不一致 ${bad} 条（期望 ${N + 1} 条含 home）`);
    const ok = got === N + 1 && bad === 0;
    console.log(ok ? 'RESULT: ALL PASS' : 'RESULT: FAIL');
    try { ws.close(); } catch {}
    process.exit(ok ? 0 : 1);
  }

  if (m.type === 'mission.error') {
    console.log('错误: ' + m.code + ' ' + m.message);
    try { ws.close(); } catch {}
    process.exit(1);
  }
};

setTimeout(() => { console.error('超时'); process.exit(1); }, N * 500 + 60000);
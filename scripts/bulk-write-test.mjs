// 批量参数写入：连续写 50 条，验证串行队列不丢、不卡、不超时。
//
// 真实场景就是参数备份/恢复面板——导入一份 1300 条的备份时，
// 会连续发起大量写入。之前只测过 5 条（round 8），50 条才会暴露累积问题：
//   * 队列满（容量 4）时的 busy 处理对不对
//   * ack 匹配会不会串号
//   * 时间线性增长还是有二次项
//
// 用法：node scripts/bulk-write-test.mjs [ws-url] [条数]

const URL = process.argv[2] || 'ws://127.0.0.1:8080/ws';
const N = Number(process.argv[3] || 50);
// 在途窗口：1 = 完全串行（前端现在的做法）；3 = 流水线（后端队列容量 4）
const WINDOW = Number(process.argv[4] || 1);

const ws = new WebSocket(URL);
const acks = new Map();   // id -> status
const results = [];
let sent = 0;
let rejected = 0;
let t0 = 0;

ws.onopen = () => console.log(`连续写 ${N} 条参数（在途窗口 ${WINDOW}）…`);
ws.onerror = (e) => { console.error('[fail]', e.message || e.type); process.exit(1); };

ws.onmessage = (ev) => {
  if (typeof ev.data !== 'string') return;
  const m = JSON.parse(ev.data);

  if (m.type === 'hello' && t0 === 0) {
    t0 = Date.now();
    // **必须串行**（PITFALLS A3 / proto/params.md §6）：
    // 后端队列容量只有 4，一口气发 50 条会有 46 条回 busy。
    // 前端 paramBackup.ts 也是这么做的——每落定一条才推下一条。
    // 第一版这里一口气全发，得到 "done=1 failed=7 busy=42"，那是**测试写法错**，
    // 不是实现错。
    sendNext();
    setTimeout(finish, N * 3000 + 20000);
    return;
  }

  if (m.type === 'params.ack') {
    acks.set(m.id, m.status);
    if (m.status === 'done' || m.status === 'failed') {
      results.push(m);
      if (results.length >= N) { setTimeout(finish, 200); return; }
      sendNext();   // 落定一条 -> 推下一条
    }
    return;
  }
  if (m.type === 'params.error') {
    rejected++;
    return;
  }
};

function sendNext() {
  // 维持 WINDOW 条在途：inFlight = sent - results.length
  while (sent < N && sent - results.length < WINDOW) {
    const i = sent++;
    ws.send(JSON.stringify({ type: 'params.set', name: 'ATC_RAT_RLL_P', value: 0.135 + i * 0.0001 }));
  }
}

let doneOnce = false;
function finish() {
  if (doneOnce) return;
  doneOnce = true;
  const ms = Date.now() - t0;
  const done = results.filter((r) => r.status === 'done').length;
  const failed = results.filter((r) => r.status === 'failed').length;

  console.log('---');
  console.log(`发起 ${sent} 条，收到 ${results.length} 条终态`);
  console.log(`done=${done}  failed=${failed}  busy/拒绝=${rejected}`);
  console.log(`总耗时 ${ms} ms（${(ms / Math.max(1, done)).toFixed(0)} ms/条，在途窗口 ${WINDOW}）`);
  const ok = done === N && failed === 0;
  console.log(ok ? 'RESULT: ALL PASS' : 'RESULT: FAIL');
  try { ws.close(); } catch {}
  process.exit(ok ? 0 : 1);
}

setTimeout(() => { console.error('超时'); process.exit(1); }, N * 1000 + 30000);
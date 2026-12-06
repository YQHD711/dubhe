// 批量参数写入：连续写 50 条，验证串行队列不丢、不卡、不超时。
//
// 真实场景就是参数备份/恢复面板——导入一份 1300 条的备份时，
// 会连续发起大量写入。之前只测过 5 条（round 8），50 条才会暴露累积问题：
//   * 上一条还没回执时，新的请求是否**立刻被拒**（并发是协议层禁止的，不是队列满）
//   * ack 匹配会不会串号
//   * 时间线性增长还是有二次项
//
// 用法：node scripts/bulk-write-test.mjs [ws-url] [条数]

const URL = process.argv[2] || 'ws://127.0.0.1:8080/ws';
const N = Number(process.argv[3] || 50);
// 在途窗口：**只有 1 有意义**。
//
// 后端 param_write.rs 的判据是「`inner` 里有没有 Pending」，也就是
// **同时只允许一条参数写入在途**。不是队列容量 4，是 1。
//
// 原因（PITFALLS A9 / proto/params.md §6）：`PARAM_VALUE` 没有请求序号，
// 飞控回的确认分不清是哪一条的。所以**任何并发都会串号**——不只是同名。
//
// 因此 `WINDOW > 1` **必然得到大量 failed**，这是设计约束不是 bug。
// 保留这个参数只为能把这件事演示出来；想看「预期失败」就传 3。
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
    // **必须串行**（PITFALLS A3 / A9 / proto/params.md §6）：
    // 后端 `param_write.rs` 的 `inner` 是 `Option<Pending>` ——
    // **同时只允许一条在途**，后到的会立刻被拒。
    // 前端 paramBackup.ts 也是这么做的——每落定一条才推下一条。
    //
    // 早先这里写的是"队列容量只有 4"，**那是错的**（实测与查码都是 1）。
    // 这个错误说法后来还让我以为"用不同参数名就能并发"，多绕了一轮。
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

// 一批**互不相同**的参数名，用于在途窗口 > 1 的场景。
//
// 为什么需要：同名参数**不能并发**（PITFALLS A9 —— PARAM_VALUE 没有请求序号，
// 同名并发会互相覆盖）。所以窗口 > 1 时如果用同一个名字，
// 后端拒绝是**正确行为**，但测试会报 FAIL，看起来像实现坏了。
const NAMES = [
  'ATC_RAT_RLL_P', 'ATC_RAT_RLL_I', 'ATC_RAT_RLL_D',
  'ATC_RAT_PIT_P', 'ATC_RAT_PIT_I', 'ATC_RAT_PIT_D',
  'ATC_RAT_YAW_P', 'ATC_RAT_YAW_I', 'ATC_RAT_YAW_D',
  'ATC_ANG_RLL_P', 'ATC_ANG_PIT_P', 'ATC_ANG_YAW_P'
];

function sendNext() {
  // 维持 WINDOW 条在途：inFlight = sent - results.length
  while (sent < N && sent - results.length < WINDOW) {
    const i = sent++;
    // 窗口 1：固定用同一个参数（最贴近"恢复备份里的连续写入"）
    // 窗口 >1：轮换名字，否则同名并发会被后端正确拒绝
    const name = WINDOW === 1 ? 'ATC_RAT_RLL_P' : NAMES[i % NAMES.length];
    const value = WINDOW === 1 ? 0.135 + i * 0.0001 : 0.05 + (i % 20) * 0.005;
    ws.send(JSON.stringify({ type: 'params.set', name, value }));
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
  if (WINDOW > 1) {
    // 窗口 > 1 时**预期**大量失败：后端同时只允许一条在途。
    // 这里不报 FAIL，而是验证"确实被拒了"——那才是正确行为。
    const allRejected = done <= WINDOW + 2 && failed > 0;
    console.log('');
    console.log('注意：在途窗口 ' + WINDOW + ' 必然大量失败 —— 后端同时只允许一条参数写入在途');
    console.log('      （PARAM_VALUE 没有请求序号，任何并发都会串号，见 PITFALLS A9）');
    console.log(allRejected ? 'RESULT: PASS（正确拒绝，符合设计约束）' : 'RESULT: FAIL（本该被拒却成功了，有问题）');
    return;
  }
  const ok = done === N && failed === 0;
  console.log(ok ? 'RESULT: ALL PASS' : 'RESULT: FAIL');
  try { ws.close(); } catch {}
  process.exit(ok ? 0 : 1);
}

setTimeout(() => { console.error('超时'); process.exit(1); }, N * 1000 + 30000);
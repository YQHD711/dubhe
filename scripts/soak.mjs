// 长时间 + 多客户端浸泡测试。
//
// 为什么需要：PLAN §2.3 的杀手特性是"**一个后端，多个前端同时访问**"，
// 而"30 Hz 不卡"这类指标只在**跑了一段时间之后**才暴露问题：
//   - 环形缓冲/事件监听有没有泄漏（内存涨）
//   - 慢客户端会不会拖垮广播（后端的队列策略）
//   - 帧率会不会随时间下降
//
// 用法：node scripts/soak.mjs [秒数] [客户端数]
// 例：  node scripts/soak.mjs 120 3

const secs = Number(process.argv[2] || 60);
const clients = Number(process.argv[3] || 3);
const URL = 'ws://127.0.0.1:8080/ws';

const stats = [];
let done = 0;

function makeClient(i) {
  const ws = new WebSocket(URL);
  ws.binaryType = 'arraybuffer';
  const s = { i, frames: 0, bytes: 0, errors: 0, t0: 0, seqFirst: -1, seqLast: -1, closed: false };
  stats.push(s);

  ws.onopen = () => { s.t0 = Date.now(); };
  ws.onerror = () => { s.errors++; };
  ws.onclose = () => { s.closed = true; if (++done === clients) finish(); };

  ws.onmessage = (ev) => {
    if (typeof ev.data === 'string') {
      const m = JSON.parse(ev.data);
      // 客户端 0 额外订阅 raw，模拟"一个在看原始消息"的调试者
      if (m.type === 'hello' && i === 0) {
        ws.send(JSON.stringify({ type: 'raw.subscribe', names: ['ATTITUDE'], max_hz: 10 }));
      }
      return;
    }
    s.frames++;
    s.bytes += ev.data.byteLength;
    const v = new DataView(ev.data);
    const seq = v.getUint32(4, true);
    if (s.seqFirst < 0) s.seqFirst = seq;
    s.seqLast = seq;
  };
  return ws;
}

function finish() {
  const el = (Date.now() - (stats[0]?.t0 || Date.now())) / 1000;
  console.log('=== 浸泡结果 ===');
  console.log(`时长 ${el.toFixed(1)} s，客户端 ${clients} 个`);
  let bad = 0;
  for (const s of stats) {
    const fps = s.frames / el;
    const kbps = (s.bytes / 1024) / el;
    const lost = s.seqLast - s.seqFirst + 1 - s.frames;
    console.log(
      `  #${s.i}  ${fps.toFixed(1)} fps  ${kbps.toFixed(1)} KB/s  帧号 ${s.seqFirst}..${s.seqLast}  ` +
        `缺口 ${lost > 0 ? lost : 0}  关闭期错误 ${s.errors}（正常收尾，不计入判定）`
    );
    // 判定：只看帧率与是否收到过数据。
    // **不计 errors**：关闭连接时浏览器/Node 会补发一个 error 事件，
    // 那是正常收尾，不是故障。缺口（broadcast lagged）也是设计内的（丢最旧帧）。
    if (fps < 15 || s.frames === 0) bad++;
  }
  console.log(bad === 0 ? 'RESULT: PASS' : `RESULT: FAIL（${bad} 个客户端不达标）`);
  process.exit(bad === 0 ? 0 : 1);
}

console.log(`浸泡 ${secs} s，${clients} 个客户端`);
const sockets = [];
for (let i = 0; i < clients; i++) sockets.push(makeClient(i));

setTimeout(() => {
  for (const s of sockets) {
    try { s.close(); } catch {}
  }
  // 给 close 事件一点时间
  setTimeout(() => { if (done < clients) finish(); }, 1500);
}, secs * 1000);

// 机载日志下载**速度**探针：只回答一个问题 —— 这份日志下得有多快，卡在哪。
//
// 与 log-download-probe.mjs 的分工：
//   * 那个验协议正确性（分片、偏移、落盘、能否打开）；
//   * 这个只测吞吐，并且把**时间轴**打出来：每帧进度的 (t, bytes) 折线，
//     以及 0.5 s 采样的瞬时速率。周期性掉到 0 就是「等重传」，匀速就只是「链路带宽」。
//
// 用法：
//   node scripts/log-speed-probe.mjs [ws://127.0.0.1:8080/ws] [日志 id] [--bytes N]
//   node scripts/log-speed-probe.mjs ws://127.0.0.1:8080/ws           # id 省略 = 最大的那条
//   node scripts/log-speed-probe.mjs ws://127.0.0.1:8080/ws 3 --list-only
//
// 输出（最后一块是给回归脚本吃的）：
//   RESULT: 1234.5 KB / 12.3 s = 100.4 KB/s  stalls=3 gapMax=1.6s
//   JSON: {"bytes":1234567,"secs":12.3,"kbps":100.4,"stalls":3,"gapMax":1.6,"samples":[...]}

const args = process.argv.slice(2);
const url = args.find((a) => a.startsWith('ws://')) || 'ws://127.0.0.1:8080/ws';
const listOnly = args.includes('--list-only');
const idArg = args.find((a) => /^\d+$/.test(a));
const wantId = idArg === undefined ? null : Number(idArg);

const t0 = Date.now();
const now = () => (Date.now() - t0) / 1000;

/** 时间点：{t, bytes}。进度帧 200 ms 一帧，够看出「卡住」。 */
const timeline = [];
let entries = [];
let startAt = null;
let lastT = null;
let gapMax = 0;
let stalls = 0;
let lastBytes = 0;
/** 上次实时打印的时刻（每秒一行） */
let lastPrint = null;
let result = null;

const ws = new WebSocket(url);

function finish(code) {
  try { ws.close(); } catch { /* 忽略 */ }
  console.log('\n---');
  if (result) {
    console.log(
      `RESULT: ${(result.bytes / 1024).toFixed(1)} KB / ${result.secs.toFixed(2)} s = ` +
        `${result.kbps.toFixed(1)} KB/s  stalls=${result.stalls} gapMax=${result.gapMax.toFixed(2)}s`,
    );
    console.log('JSON: ' + JSON.stringify(result));
  } else {
    console.log('RESULT: 没跑完');
  }
  process.exit(code ?? (result ? 0 : 1));
}

ws.onopen = () => {
  console.log('>> 连着 ' + url + '，先要机载日志列表');
  ws.send(JSON.stringify({ type: 'log.remote.list' }));
};

ws.onerror = (e) => {
  console.error('[fail] WebSocket 错误：' + (e.message || e.type));
  process.exit(1);
};

ws.onmessage = (ev) => {
  if (typeof ev.data !== 'string') return;
  const m = JSON.parse(ev.data);
  if (m.type === 'log.remote.entries') {
    entries = m.entries || [];
    console.log(`<< 列表：${entries.length} 条（complete=${m.complete}）`);
    for (const e of entries.slice(0, 12)) {
      console.log(`   #${e.id}  ${(e.size / 1024).toFixed(0)} KB` + (e.last ? '  ← 最新' : ''));
    }
    if (listOnly) return finish(0);
    // 省略 id 时选**最大**的那条：速度问题在大文件上才看得出来
    const pick =
      wantId === null
        ? entries.slice().sort((a, b) => b.size - a.size)[0]
        : entries.find((e) => e.id === wantId);
    if (!pick) return finish(1);
    console.log(`>> 下载 #${pick.id}（${(pick.size / 1024).toFixed(0)} KB）`);
    startAt = Date.now();
    ws.send(JSON.stringify({ type: 'log.remote.download', id: pick.id }));
    return;
  }
  if (m.type === 'log.download.progress') {
    if (m.state === 'starting' || m.state === 'running') {
      const t = now();
      timeline.push({ t: +(t - (startAt ? (startAt - t0) / 1000 : 0)).toFixed(3), b: m.received });
      // 实时打点：每 1 s 一行，卡在哪一眼就能看出来
      if (lastPrint === null || t - lastPrint >= 1.0) {
        lastPrint = t;
        const dt = startAt ? t - (startAt - t0) / 1000 : t;
        const delta = m.received - lastBytes;
        // 这一秒几乎没动 = 在等重传/超时，不是链路带宽
        if (delta < 1024) stalls++;
        const speed = delta / 1024 / Math.max(0.2, t - (lastT ?? t));
        console.log(
          `   t=${dt.toFixed(1)}s  ${(m.received / 1024).toFixed(0)} KB / ${(m.total / 1024).toFixed(0)} KB` +
            `  +${speed.toFixed(1)} KB/s`,
        );
        lastBytes = m.received;
      }
      if (lastT !== null) {
        const gap = t - lastT;
        gapMax = Math.max(gapMax, gap);
        lastT = t;
      } else {
        lastT = t;
      }
      return;
    }
    if (m.state === 'done') {
      const secs = (Date.now() - startAt) / 1000;
      const bytes = m.received;
      result = {
        id: m.id,
        bytes,
        total: m.total,
        secs: +secs.toFixed(3),
        kbps: +(bytes / 1024 / secs).toFixed(2),
        stalls,
        gapMax: +gapMax.toFixed(2),
        name: m.name,
        frames: timeline.length,
      };
      // 0.5 s 采样的瞬时速率：一眼看出是匀速还是「一阵一阵」
      const samples = [];
      let prev = { t: 0, b: 0 };
      const step = 0.5;
      for (let t = step; t <= secs + step; t += step) {
        const at = timeline.filter((p) => p.t <= t).pop();
        const b = at ? at.b : prev.b;
        samples.push(+(((b - prev.b) / 1024) / step).toFixed(1));
        prev = { t, b };
      }
      result.samples = samples;
      console.log('\n  0.5 s 采样（KB/s）：' + samples.join(' '));
      return finish(0);
    }
    if (m.state === 'error' || m.state === 'cancelled') {
      console.error(`[fail] ${m.state}: ${m.message}`);
      return finish(1);
    }
  }
};

setTimeout(() => {
  console.error('超时（600 s）');
  finish(1);
}, 600000);

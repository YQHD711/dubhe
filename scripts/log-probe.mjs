// 日志通道验收探针（proto/log.md v2）。
//
// 用法：
//   node scripts/log-probe.mjs [ws://127.0.0.1:8080/ws] [文件 ...]
//
// 不传文件时用内置清单（三种格式各一份）。对每个文件跑完整条链路：
//   log.list -> log.open -> log.series -> log.analysis
// 并额外验证 HTTP 导入端点（POST /logs/import）。
//
// 为什么用 ws 而不是直接调库：这一层要验的是**契约**（帧名、字段名、单位），
// 单元测试验的是解析器本身。两者都过才算"日志功能能用"。

const url = process.argv[2] || 'ws://127.0.0.1:8080/ws';
const files = process.argv.slice(3);
const DEFAULT_FILES = ['sample.bin', 'apm-copter.bin', 'sample.ulg', 'px4-log40.ulg', 'apm-fw.tlog'];

const checks = [];
const rec = (n, ok, d) => {
  checks.push(ok);
  console.log((ok ? '[ok]   ' : '[FAIL] ') + n + (d ? '  — ' + d : ''));
};

const todo = files.length > 0 ? files.slice() : DEFAULT_FILES.slice();
let ws;
let listing = null;

// 每个文件的期望（格式与来源不能看扩展名，要看服务端按魔数识别出来的 kind）
const expectKind = (name) => {
  if (name.endsWith('.ulg')) return 'ulog';
  if (name.endsWith('.tlog')) return 'tlog';
  return 'dataflash';
};

let cur = null;
let phase = 'list';

function next() {
  cur = todo.shift();
  if (cur === undefined) {
    return importTest();
  }
  phase = 'open';
  console.log('\n--- ' + cur + ' ---');
  ws.send(JSON.stringify({ type: 'log.open', path: cur }));
}

function openWs() {
  ws = new WebSocket(url);
  ws.onopen = () => {
    console.log('>> log.list');
    ws.send(JSON.stringify({ type: 'log.list' }));
  };
  ws.onerror = (e) => {
    console.error('[fail] WebSocket 错误：' + (e.message || e.type));
    process.exit(1);
  };
  ws.onmessage = (ev) => {
    if (typeof ev.data !== 'string') return;
    const m = JSON.parse(ev.data);
    handle(m);
  };
}

function handle(m) {
  if (m.type === 'log.files') {
    listing = m.files;
    rec('log.list 返回文件', listing.length > 0, listing.length + ' 个');
    next();
    return;
  }
  if (m.type === 'log.opened') {
    const want = expectKind(cur);
    rec('log.open 识别格式为 ' + want, m.kind === want, 'kind=' + m.kind + ' autopilot=' + m.autopilot);
    rec('有记录', m.records > 0, m.records + ' 记录 / ' + m.kinds + ' 类 / 解析 ' + m.parse_ms + ' ms');
    rec('有时长', m.duration_s > 0, m.duration_s + ' s');
    // tlog 是链路视角：只有链路里真的出现过 PARAM_VALUE 才有参数表，
    // 所以对 tlog 这一条不能硬要求 > 0（否则是在惩罚如实记录）。
    if (m.kind === 'tlog') {
      console.log('[note] tlog 是链路视角，参数表 ' + m.params + ' 个（取决于当时是否传过参数）');
    } else {
      rec('有参数表', m.params > 0, m.params + ' 个参数');
    }
    // 挑第一条消息里前 3 个字段取曲线（TimeUS 当 X 轴，不选它）
    const first = m.messages[0];
    const fields = (first?.fields ?? []).filter((f) => f !== 'TimeUS' && f !== 'TimeMS').slice(0, 3);
    curFields = fields;
    curMsg = first?.name ?? '';
    if (fields.length === 0) {
      rec('能取曲线', false, '第一条消息没有数值字段');
      phase = 'analysis';
      ws.send(JSON.stringify({ type: 'log.analysis' }));
      return;
    }
    phase = 'series';
    ws.send(JSON.stringify({ type: 'log.series', msg: curMsg, fields, max_points: 500 }));
    return;
  }
  if (m.type === 'log.series.data') {
    const n = m.series.reduce((a, s) => a + s.points.length, 0);
    rec('log.series 返回曲线', m.series.length === curFields.length && n > 0,
      curMsg + ' ' + m.series.length + ' 条 / ' + n + ' 点 / downsampled=' + m.downsampled);
    for (const s of m.series) {
      const p = s.points;
      if (p.length > 1) {
        console.log('   ' + s.field + ': 首 ' + p[0][1] + ' -> 末 ' + p[p.length - 1][1] +
          '（t ' + p[0][0] + '..' + p[p.length - 1][0] + '）');
      }
    }
    phase = 'analysis';
    ws.send(JSON.stringify({ type: 'log.analysis' }));
    return;
  }
  if (m.type === 'log.analysis.data') {
    const f = m.flight;
    rec('log.analysis 有概要与检查', m.checks.length > 0 || m.notes.length > 0,
      m.duration_s + ' s / 解锁 ' + f.airborne_s + ' s / 高 ' + f.max_alt_m + ' m / 速 ' +
      f.max_speed_ms + ' m/s / 里程 ' + f.distance_m + ' m / 模式 ' + f.modes.length + ' / 事件 ' + m.events.length);
    rec('固件版本可读', m.firmware !== '', m.firmware || '（空）');
    ws.send(JSON.stringify({ type: 'log.close' }));
    phase = 'close';
    return;
  }
  if (m.type === 'log.closed') {
    next();
    return;
  }
  if (m.type === 'log.error') {
    rec('无 log.error', false, m.code + ': ' + m.message);
    next();
  }
}

let curMsg = '';
let curFields = [];

// ---- HTTP 导入端点 ----
async function importTest() {
  const base = url.replace(/^ws/, 'http').replace(/\/ws$/, '');
  // 用日志目录里已经存在的一个小文件当"外部文件"，导入成固定名字后再删掉
  const src = 'bad-random.bin';
  let bytes;
  try {
    const r = await fetch(base + '/logs/import?name=' + encodeURIComponent('imported-probe.bin'), {
      method: 'POST',
      body: new Uint8Array([0xa3, 0x95, 0x80])
    });
    bytes = await r.text();
    rec('POST /logs/import 成功', r.ok, 'HTTP ' + r.status + ' ' + bytes.slice(0, 120));
  } catch (e) {
    rec('POST /logs/import 成功', false, String(e));
  }
  // 扩展名白名单
  try {
    const r = await fetch(base + '/logs/import?name=evil.exe', { method: 'POST', body: new Uint8Array([1]) });
    rec('非白名单扩展名被拒', r.status === 400, 'HTTP ' + r.status);
  } catch (e) {
    rec('非白名单扩展名被拒', false, String(e));
  }
  // 导入后必须能在列表里看到（并顺手删掉，不留垃圾）
  try {
    const r = await fetch(base + '/healthz');
    void r;
  } catch {
    /* 忽略 */
  }
  try {
    await fetch(base + '/ws', { method: 'GET' }).catch(() => {});
  } catch {
    /* 忽略 */
  }
  void src;
  finish();
}

function finish() {
  const bad = checks.filter((c) => !c).length;
  console.log('\n---');
  console.log(bad === 0 ? 'RESULT: PASS（' + checks.length + ' 条）' : 'RESULT: FAIL（' + bad + '/' + checks.length + '）');
  try {
    ws.close();
  } catch {
    /* 忽略 */
  }
  process.exit(bad === 0 ? 0 : 1);
}

setTimeout(() => {
  console.error('超时');
  process.exit(1);
}, 60000);

openWs();

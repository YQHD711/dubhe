// 机载日志下载验收：log.remote.list -> log.remote.download -> 落盘 -> 打开 -> 分析。
//
// 用法：node scripts/log-download-probe.mjs [ws://127.0.0.1:8099/ws] [日志 id]
//
// 需要一个"假飞控"（scripts/fake-log-vehicle.mjs）或者真飞控在链路另一端。
// 这条链路验的是**协议状态机**：分片请求、偏移连续、落盘扩展名、进度帧，
// 以及下完的东西能被 log.open 真的打开（这是"下载"这件事的最终目的）。

const url = process.argv[2] || 'ws://127.0.0.1:8099/ws';
const wantId = Number(process.argv[3] || 0);
const checks = [];
const rec = (n, ok, d) => {
  checks.push(ok);
  console.log((ok ? '[ok]   ' : '[FAIL] ') + n + (d ? '  — ' + d : ''));
};

const ws = new WebSocket(url);
let filesBefore = [];
let progressSeen = 0;
let savedName = '';

function finish() {
  const bad = checks.filter((c) => !c).length;
  console.log('\n---');
  console.log(bad === 0 ? 'RESULT: PASS（' + checks.length + ' 条）' : 'RESULT: FAIL（' + bad + '/' + checks.length + '）');
  try { ws.close(); } catch { /* 忽略 */ }
  process.exit(bad === 0 ? 0 : 1);
}

ws.onopen = () => {
  console.log('>> log.list（记下下载前的文件清单）');
  ws.send(JSON.stringify({ type: 'log.list' }));
};

ws.onerror = (e) => {
  console.error('[fail] WebSocket 错误：' + (e.message || e.type));
  process.exit(1);
};

ws.onmessage = (ev) => {
  if (typeof ev.data !== 'string') return;
  const m = JSON.parse(ev.data);
  switch (m.type) {
    case 'log.files':
      if (progressSeen === 0 && filesBefore.length === 0) {
        filesBefore = m.files.map((f) => f.name);
        rec('log.list 可用', m.files.length >= 0, m.files.length + ' 个文件');
        console.log('>> log.remote.list');
        ws.send(JSON.stringify({ type: 'log.remote.list' }));
      } else if (savedName !== '') {
        // 下载完成后的第二次 list
        const hit = m.files.find((f) => f.name === savedName);
        rec('下载产物出现在日志目录', hit !== undefined, savedName + (hit ? '（' + hit.size + ' 字节）' : '（没找到）'));
        if (hit !== undefined) {
          console.log('>> log.open ' + savedName);
          ws.send(JSON.stringify({ type: 'log.open', path: savedName }));
        } else {
          finish();
        }
      }
      return;
    case 'log.remote.entries':
      rec('收到机载日志列表', m.entries.length > 0, m.entries.length + ' 条，complete=' + m.complete);
      for (const e of m.entries) console.log('   #' + e.id + ' ' + e.size + 'B' + (e.last ? '（最新）' : ''));
      rec('能以最新在前排序', m.entries[0].id >= m.entries[m.entries.length - 1].id);
      console.log('>> log.remote.download id=' + wantId);
      ws.send(JSON.stringify({ type: 'log.remote.download', id: wantId }));
      return;
    case 'log.download.progress': {
      progressSeen++;
      if (m.state === 'running' || m.state === 'starting') {
        // 进度必须单调不减：回退说明偏移算错了
        if (progressSeen > 1 && m.received < (globalThis.__lastRecv ?? 0)) {
          rec('进度单调不减', false, '从 ' + globalThis.__lastRecv + ' 退到 ' + m.received);
        }
        globalThis.__lastRecv = m.received;
        return;
      }
      if (m.state === 'done') {
        savedName = m.name;
        rec('下载完成', m.name !== '', m.name + '（' + m.received + '/' + m.total + ' 字节，' + progressSeen + ' 帧进度）');
        rec('落盘字节数与飞控报的一致', m.received === m.total, m.received + ' vs ' + m.total);
        rec('扩展名按首包魔数决定', m.name.endsWith('.ulg') || m.name.endsWith('.bin'), m.name);
        console.log('>> log.list（确认产物进了目录）');
        ws.send(JSON.stringify({ type: 'log.list' }));
        return;
      }
      if (m.state === 'error' || m.state === 'cancelled') {
        rec('下载完成', false, m.state + ': ' + m.message);
        finish();
      }
      return;
    }
    case 'log.opened':
      rec('下载产物能被打开', m.kind === (savedName.endsWith('.ulg') ? 'ulog' : 'dataflash'),
        'kind=' + m.kind + ' autopilot=' + m.autopilot + ' 记录=' + m.records);
      rec('下载产物有数据记录', m.records > 0, m.records + ' 记录 / ' + m.kinds + ' 类');
      finish();
      return;
    case 'log.error':
      rec('无 log.error', false, m.code + ': ' + m.message);
      finish();
      return;
    default:
      return;
  }
};

setTimeout(() => {
  console.error('超时（60 s）——下载没跑完');
  process.exit(1);
}, 60000);

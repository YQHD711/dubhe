// 安全边界实测：日志通道的路径白名单、任务上传的坐标校验、命令白名单。
//
// 为什么单独测：这三处都是"用户能直接输入的字符串进入服务端"的入口，
// 代码里写了防护，但**从来没被攻击过**。防护代码没被测过等于没有。
//
// 写法上刻意用**顺序 await** 而不是状态机：前面几版状态机都因为
// 分支互相干扰（同一个 log.error 被两个 phase 抢）而卡住。
//
// 用法：node scripts/security-probe.mjs [ws://127.0.0.1:8080/ws]

const url = process.argv[2] || 'ws://127.0.0.1:8080/ws';
const ws = new WebSocket(url);
const checks = [];
const rec = (name, ok, detail) => {
  checks.push(ok);
  console.log((ok ? '[ok]   ' : '[FAIL] ') + name + (detail ? '  — ' + detail : ''));
};

/** 发一条请求，等第一条匹配 type 的回复 */
function request(msg, wantTypes, timeoutMs = 4000) {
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

const EVIL_PATHS = [
  '/etc/passwd',
  '/etc/shadow',
  'C:\\Windows\\win.ini',
  '../../../etc/passwd',
  '..\\..\\..\\Windows\\win.ini',
  'data/../../etc/passwd',
  '../../../../../../../../etc/passwd',
];

ws.onopen = async () => {
  console.log('>> 安全探针');

  // ---- 1. 路径穿越 ----
  let denied = 0;
  const kinds = new Set();
  for (const p of EVIL_PATHS) {
    const r = await request({ type: 'log.open', path: p }, ['log.error', 'log.opened']);
    if (r && r.type === 'log.error' && (r.code === 'denied' || r.code === 'not_found')) {
      denied++;
      kinds.add(r.code);
    } else if (r && r.type === 'log.opened') {
      rec('路径穿越被挡', false, `竟然打开了 ${p}`);
    }
  }
  rec(
    '路径穿越全部被拒（7 个恶意路径）',
    denied === EVIL_PATHS.length,
    `codes: ${[...kinds].join(',')}`
  );

  // ---- 2. 正常路径仍然可用（白名单不能把功能一起挡掉）----
  const ok = await request({ type: 'log.open', path: 'sample.bin' }, ['log.opened', 'log.error']);
  rec('白名单内的正常文件仍能打开', ok !== null && ok.type === 'log.opened', ok ? `${ok.records} 条记录` : '无响应');

  // ---- 3. 任务上传：越界坐标 ----
  const m1 = await request(
    { type: 'mission.upload', items: [{ lat: 200.0, lon: 0.0, alt: 10 }] },
    ['mission.error', 'mission.progress', 'mission.queued']
  );
  rec('纬度越界被拒', m1 !== null && m1.type === 'mission.error' && m1.code === 'bad_request', m1 ? (m1.code ?? m1.type) : '无响应');

  const m2 = await request(
    { type: 'mission.upload', items: [{ lat: 0.0, lon: 400.0, alt: 10 }] },
    ['mission.error', 'mission.progress', 'mission.queued']
  );
  rec('经度越界被拒', m2 !== null && m2.type === 'mission.error' && m2.code === 'bad_request', m2 ? (m2.code ?? m2.type) : '无响应');

  const m3 = await request({ type: 'mission.upload', items: [] }, ['mission.error', 'mission.progress', 'mission.queued']);
  rec('空任务（清空）被接受或明确拒绝', m3 !== null, m3 ? m3.type : '无响应');

  // ---- 4. 命令白名单 ----
  const c1 = await request({ type: 'command.send', command: 185 }, ['command.error', 'command.queued']);
  rec('DO_FLIGHTTERMINATION(185) 被白名单拒绝', c1 !== null && c1.type === 'command.error' && c1.code === 'forbidden', c1 ? (c1.code ?? c1.type) : '无响应');

  const c2 = await request({ type: 'command.send', command: 246, param1: 3 }, ['command.error', 'command.queued']);
  rec('关机命令 param1=3 被额外规则拒绝', c2 !== null && c2.type === 'command.error', c2 ? (c2.code ?? c2.type) : '无响应');

  // ---- 5. 未鉴权时的写操作（本实例是回环+无 token，应允许；这里只确认不会 500）----
  const bad = await request({ type: 'mission.upload' }, ['mission.error']);
  rec('缺 items 的上传被明确拒绝', bad !== null && bad.code === 'bad_request', bad ? bad.code : '无响应');

  const failures = checks.filter((c) => !c).length;
  console.log('---');
  console.log(failures === 0 ? 'RESULT: ALL PASS' : `RESULT: FAIL（${failures} 项）`);
  try { ws.close(); } catch {}
  process.exit(failures === 0 ? 0 : 1);
};

ws.onerror = (e) => { console.error('[fail] ws', e.message || e.type); process.exit(1); };
setTimeout(() => { console.error('超时'); process.exit(1); }, 40000);

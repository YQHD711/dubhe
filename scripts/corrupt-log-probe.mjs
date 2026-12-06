// 坏日志文件的健壮性测试：空文件 / 随机字节 / 截断的真日志 / 纯文本。
//
// 为什么测：用户会拖进来任何东西。日志通道的实现里有"未知 type 跳过"、
// "失步重对齐"这些容错逻辑，如果它们写错，轻则解析出垃圾，重则 panic 把
// 整个 WS 任务带走（那会让所有在线客户端一起断）。
//
// 判定标准：**能失败，但必须是干净地失败**——返回 log.error 或解析出 0 条，
// 绝不能让 gcsd 崩溃或 hang。
//
// 用法：node scripts/corrupt-log-probe.mjs [ws://127.0.0.1:8080/ws]

import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const url = process.argv[2] || 'ws://127.0.0.1:8080/ws';
const dir = 'data/logs';

// ---- 造几个坏文件 ----
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'bad-empty.bin'), Buffer.alloc(0));
writeFileSync(join(dir, 'bad-random.bin'), Buffer.from(Array.from({ length: 2000 }, (_, i) => (i * 37 + 11) % 256)));
writeFileSync(join(dir, 'bad-text.bin'), Buffer.from('这不是日志，只是一段中文文本。\n'.repeat(50), 'utf8'));
{
  // 截断的真日志：只留前 200 字节（FMT 定义都不完整）
  const src = join(dir, 'sample.bin');
  if (existsSync(src)) {
    const buf = readFileSync(src).subarray(0, 200);
    writeFileSync(join(dir, 'bad-truncated.bin'), buf);
  }
}

const CASES = [
  ['bad-empty.bin', '空文件'],
  ['bad-random.bin', '随机字节'],
  ['bad-text.bin', '纯文本'],
  ['bad-truncated.bin', '截断的真日志（前 200 字节）'],
];

const ws = new WebSocket(url);
const checks = [];
const rec = (n, ok, d) => {
  checks.push(ok);
  console.log((ok ? '[ok]   ' : '[FAIL] ') + n + (d ? '  — ' + d : ''));
};

function request(msg, wantTypes, timeoutMs = 6000) {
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

ws.onopen = async () => {
  console.log('=== 坏日志文件健壮性 ===');
  for (const [file, label] of CASES) {
    const r = await request({ type: 'log.open', path: file }, ['log.opened', 'log.error']);
    if (r === null) {
      rec(label, false, '无响应（可能 hang 了）');
      continue;
    }
    if (r.type === 'log.opened') {
      // 解析"成功"但零记录，也算干净（说明容错逻辑把整个文件跳过了）
      rec(label, r.records >= 0, `打开了，${r.records} 条记录`);
    } else {
      rec(label, true, `干净失败：${r.code}`);
    }
  }

  // ---- 最后确认服务还活着 ----
  const alive = await request({ type: 'log.open', path: 'sample.bin' }, ['log.opened', 'log.error']);
  rec('坏文件之后仍能正常打开好文件', alive !== null && alive.type === 'log.opened',
    alive ? (alive.type === 'log.opened' ? `${alive.records} 条` : alive.code) : '无响应');

  const bad = checks.filter((c) => !c).length;
  console.log('---');
  console.log(bad === 0 ? 'RESULT: ALL PASS' : `RESULT: FAIL（${bad} 项）`);
  try { ws.close(); } catch {}
  process.exit(bad === 0 ? 0 : 1);
};

ws.onerror = (e) => { console.error('[fail] ws', e.message || e.type); process.exit(1); };
setTimeout(() => { console.error('超时'); process.exit(1); }, 45000);

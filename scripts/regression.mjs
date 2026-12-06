// 端到端回归：把散落的探针串起来跑一遍，一条命令回答"现在还是好的吗"。
//
// 为什么需要：PLAN 里那句话——**并发上限不是 agent 数，是验收带宽**。
// 每次改动后手工跑七八个脚本是不现实的，所以把它自动化。
//
// 前置：SITL 在 tcp:5760，gcsd 在 127.0.0.1:8080（带 --log-dir data/logs）。
// 用法：node scripts/regression.mjs [--only mission,command]
//
// 顺序是刻意的：先只读（不会改飞控状态），再写（会改），最后日志。
// 这样即使某一步失败，前面只读的结论仍然可信。

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const WS = 'ws://127.0.0.1:8080/ws';

/** 每一项：名字 + 脚本 + 参数 + 说明（跑它验证什么） */
const STEPS = [
  { name: 'telemetry', script: 'verify-e2e.mjs', args: [WS, '3'], what: '遥测帧格式与频率' },
  { name: 'raw', script: 'raw-probe.mjs', args: [WS, '4000'], what: 'Raw 通道限流与原始单位' },
  { name: 'raw-contract', script: 'check-raw-contract.mjs', args: [WS], what: 'Raw 前后端契约 4 条' },
  { name: 'params', script: 'log-probe.mjs', args: [WS, 'sample.bin'], what: '日志通道（顺带验 WS 可用）' },
  { name: 'param-write', script: 'param-write-probe.mjs', args: [WS, 'ATC_RAT_RLL_P', '0.2'], what: '参数写入 + 飞控回帧' },
  { name: 'dsl-write', script: 'dsl-write-e2e.mjs', args: [WS], what: 'DSL 四类参数真实写入' },
  { name: 'mission-download', script: 'mission-probe.mjs', args: [WS], what: '任务下载' },
  { name: 'mission-roundtrip', script: 'mission-upload-e2e.mjs', args: [WS], what: '任务上传 -> 下载 int32 相等' },
  { name: 'command', script: 'command-probe.mjs', args: [WS], what: '命令白名单 + ACK' },
  { name: 'security', script: 'security-probe.mjs', args: [WS], what: '安全边界（路径穿越/坐标越界/危险命令）' },
  { name: 'ui', script: 'ui-smoke.mjs', args: ['--', 'http://127.0.0.1:8080'], what: '10 种面板类型全部能渲染' },
  { name: 'replay', script: 'replay-probe.mjs', args: [WS], what: '回放时间轴（仅回放模式有意义）' },
];

const only = (() => {
  const i = process.argv.indexOf('--only');
  return i >= 0 && process.argv[i + 1] ? new Set(process.argv[i + 1].split(',')) : null;
})();

function run(step) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(process.execPath, [join(here, step.script), ...step.args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d.toString()));
    p.stderr.on('data', (d) => (out += d.toString()));
    // 单项硬超时：某个探针在"数据源不对"时会一直等自己的超时，
    // 累加起来能让整个回归跑上十几分钟。30 秒足够覆盖最慢的一项（command 约 9 秒）。
    const killer = setTimeout(() => {
      try { p.kill(); } catch {}
    }, 30000);
    p.on('close', (code) => {
      clearTimeout(killer);
      const ms = Date.now() - t0;
      const passed = code === 0;
      // 只留最后几行（每个探针都会打印 RESULT: PASS/FAIL）
      const tail = out.trim().split('\n').slice(-3).join(' | ');
      resolve({ ...step, passed, ms, tail });
    });
  });
}

const results = [];
console.log('=== rgcs 端到端回归 ===');
for (const s of STEPS) {
  if (only && !only.has(s.name)) continue;
  process.stdout.write(`${s.name.padEnd(18)} `);
  const r = await run(s);
  results.push(r);
  console.log(`${r.passed ? 'PASS' : 'FAIL'}  ${String(r.ms).padStart(5)} ms  ${s.what}`);
  if (!r.passed) {
    for (const line of r.tail.split(' | ')) console.log('    ' + line);
  }
}

const bad = results.filter((r) => !r.passed);
console.log('---');
console.log(`${results.length - bad.length}/${results.length} 通过`);
if (bad.length > 0) {
  console.log('失败项：' + bad.map((r) => r.name).join(', '));
}
console.log(bad.length === 0 ? 'RESULT: ALL PASS' : 'RESULT: FAIL');
process.exit(bad.length === 0 ? 0 : 1);

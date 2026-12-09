// 探针自检：把**所有不依赖 SITL 的探针**跑一遍，确认它们都还活着。
//
// 为什么需要：round 49 发现 ui-smoke 加进 regression 后**从未运行成功**过
// （我在参数化端口时把 `const BASE` 那行吃掉了），整整 15 轮没人发现。
// 原因是那期间只跑 `--only` 子集和专项脚本，完整回归没跑过。
//
// 这个脚本把"探针本身是否可用"变成一件可以一条命令确认的事。
// 每个探针自己起 gcsd（不依赖外部环境），所以随时能跑。
//
// 用法：node scripts/probe-check.mjs [--only name]

import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const GCSD = join(root, 'target/debug/gcsd.exe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 起一个 gcsd，等它健康，返回 kill() */
async function withGcsd(args, fn) {
  const p = spawn(GCSD, [...args, '--web', join(root, 'web/dist')], { stdio: 'ignore' });
  // 等健康检查通过（最多 6 秒）
  for (let i = 0; i < 60; i++) {
    const r = spawnSync(process.execPath, ['-e',
      `fetch('http://127.0.0.1:${args[1].split(':')[1]}/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))`,
    ], { timeout: 2000 });
    if (r.status === 0) break;
    await sleep(100);
  }
  try {
    return await fn();
  } finally {
    try { p.kill(); } catch {}
    await sleep(600);
  }
}

function run(script, args, timeout = 120000) {
  const r = spawnSync(process.execPath, [join(here, script), ...args], {
    encoding: 'utf8',
    timeout,
    cwd: root,
  });
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  const tail = out.trim().split('\n').slice(-2).join(' | ');
  return { ok: r.status === 0, tail, code: r.status };
}

const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
const results = [];
const push = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`  ${name.padEnd(18)} ${ok ? 'PASS' : 'FAIL'}  ${detail}`);
};

console.log('=== 探针自检（不依赖 SITL）===');

// 1. 传输层：自己起临时 gcsd
if (!only || only === 'transport') {
  const r = run('transport-e2e.mjs', []);
  push('transport-e2e', r.ok, r.tail);
}

// 2. 坏日志：需要 --log-dir
if (!only || only === 'corrupt') {
  await withGcsd(['--synth', '--listen', '127.0.0.1:18120', '--log-dir', 'data/logs'], async () => {
    const r = run('corrupt-log-probe.mjs', ['ws://127.0.0.1:18120/ws']);
    push('corrupt-log', r.ok, r.tail);
  });
}

// 3. 鉴权：需要 --token + 0.0.0.0
if (!only || only === 'auth') {
  await withGcsd(['--synth', '--listen', '0.0.0.0:18121', '--token', 'SELFTEST'], async () => {
    const r = run('auth-probe.mjs', ['ws://127.0.0.1:18121/ws', 'SELFTEST']);
    push('auth-probe', r.ok, r.tail);
  });
}

// 4. UI 全景：需要静态服务
if (!only || only === 'ui') {
  await withGcsd(['--synth', '--listen', '127.0.0.1:18122'], async () => {
    const r = run('ui-smoke.mjs', ['--', 'http://127.0.0.1:18122'], 180000);
    push('ui-smoke', r.ok, r.tail);
  });
}

// 5. Foxglove：需要 --foxglove-listen
if (!only || only === 'foxglove') {
  await withGcsd(['--synth', '--listen', '127.0.0.1:18123', '--foxglove-listen', '127.0.0.1:18124'], async () => {
    const r = run('foxglove-probe.mjs', ['ws://127.0.0.1:18124']);
    push('foxglove-probe', r.ok, r.tail);
  });
}

// 6. 固件刷写：自己起 gcsd（--synth 即可，不需要飞控），
//    覆盖 REST + WS 的「失败也要有终态」这一条（proto/firmware.md §2）。
if (!only || only === 'firmware') {
  const r = run('firmware-probe.mjs', ['18125'], 180000);
  push('firmware-probe', r.ok, r.tail);
}

const bad = results.filter((r) => !r.ok).length;
console.log('---');
console.log(`${results.length - bad}/${results.length} 通过`);
console.log(bad === 0 ? 'RESULT: ALL PASS' : `RESULT: FAIL（${results.filter((r) => !r.ok).map((r) => r.name).join(',')}）`);
process.exit(bad === 0 ? 0 : 1);

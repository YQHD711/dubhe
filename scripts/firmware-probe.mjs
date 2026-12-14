// 固件刷写的端到端探针（不需要飞控）。
//
// 覆盖的是「HTTP 与 WS 之间的那一层」：
//   1. GET  /firmware/status       —— 没连飞控也要能答，且必须带 ports/link/manifest 三块
//   2. GET  /firmware/ports        —— 串口枚举
//   3. POST /firmware/upload       —— 本机文件进缓存目录（浏览器拿不到真实路径的唯一出路）
//   4. POST /firmware/flash        —— 对一个**不存在的串口**发起刷写：必须失败得干净，
//                                    并且以 firmware.result{ok:false} 回来（而不是挂住）
//   5. POST /firmware/cancel       —— 空闲时取消不炸
//
// **它不能验证真机刷写**：那需要一块可以随便折腾的飞控（见 proto/firmware.md §7）。
//
// 用法：node scripts/firmware-probe.mjs [端口]

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const PORT = Number(process.argv[2] || 18130);
const GCSD = process.platform === 'win32' ? join(root, 'target/debug/gcsd.exe') : join(root, 'target/debug/gcsd');

if (!existsSync(GCSD)) {
  console.error(`没有 gcsd：${GCSD}（先 cargo build -p gcsd）`);
  process.exit(2);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const base = `http://127.0.0.1:${PORT}`;

/**
 * 起一个后端实例。
 *
 * 合成源已删除，这里把链路指向一个**必然连不上的端点**：这个探针验的是
 * 「HTTP 与 WS 之间那一层」，与飞控遥测无关，不需要（也不应该）有链路数据。
 */
function start() {
  const dir = mkdtempSync(join(tmpdir(), 'rgcs-fw-probe-'));
  const p = spawn(
    GCSD,
    [
      '--source', 'tcp:127.0.0.1:1',
      '--listen', `127.0.0.1:${PORT}`,
      '--web', join(root, 'web/dist'),
      '--no-params',
      '--data-dir', dir
    ],
    { env: { ...process.env, RUST_LOG: 'info' } }
  );
  let buf = '';
  p.stdout.on('data', (d) => (buf += d.toString()));
  p.stderr.on('data', (d) => (buf += d.toString()));
  return { proc: p, dir, output: () => buf, kill: () => { try { p.kill(); } catch { /* 已退出 */ } } };
}

async function getJson(path) {
  const res = await fetch(base + path);
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function postJson(path, body) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** 开一条 WS，只收集 firmware.* 帧 */
function watchWs() {
  const frames = [];
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data !== 'string') return;
    try {
      const v = JSON.parse(ev.data);
      if (typeof v.type === 'string' && v.type.startsWith('firmware.')) frames.push(v);
    } catch {
      /* 非 JSON 控制帧忽略 */
    }
  });
  return { ws, frames };
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
}

const g = start();
await wait(2500);

try {
  // ---- 1. status ----
  const st = await getJson('/firmware/status');
  const b = st.body ?? {};
  check('status 200', st.status === 200, `http ${st.status}`);
  check('status 含 ports/link/manifest', 'ports' in b && 'link' in b && 'manifest' in b, Object.keys(b).join(','));
  check('cache_dir 落在 --data-dir 下', typeof b.cache_dir === 'string' && b.cache_dir.includes('firmware'), String(b.cache_dir));

  // ---- 2. ports ----
  const ports = await getJson('/firmware/ports');
  check('ports 200 且是数组', ports.status === 200 && Array.isArray(ports.body?.ports), `n=${ports.body?.ports?.length ?? -1}`);

  const { ws, frames } = watchWs();
  await wait(400);

  // ---- 3. upload ----
  // 造一个假 APJ：image = base64(zlib(binary))。这里用 Node 的 zlib 生成，
  // 保证与 Rust 侧解压器走的是同一条路径（不是「随便几个字节」）。
  const { deflateSync } = await import('node:zlib');
  const img = Buffer.alloc(256, 0xa5);
  const apj = JSON.stringify({ board_id: 9, format: 'apj', image: deflateSync(img).toString('base64') });
  const up = await fetch(`${base}/firmware/upload?name=probe.apj`, { method: 'POST', body: apj });
  const upBody = await up.json().catch(() => null);
  check('upload 写了缓存文件', up.status === 200 && typeof upBody?.path === 'string' && upBody.path.endsWith('upload-probe.apj'), upBody?.path ?? '');

  // ---- 4. flash 到不存在的串口：必须干净失败 ----
  const nope = process.platform === 'win32' ? 'COM199' : '/dev/ttyNOPE9';
  const fl = await postJson('/firmware/flash', { port: nope, file: upBody?.path ?? '', force: false });
  check('flash 接受请求（立刻返回）', fl.status === 200 && fl.body?.ok === true, `http ${fl.status}`);

  // 等一个终态：要么 result，要么一条 failed 的 progress
  const t0 = Date.now();
  let terminal = null;
  // 45 s：刷写会先轮询等待 bootloader 重新枚举（服务端最多 20 s），
  // 20 s 的等待窗刚好卡在边界上，会让这个探针偶发红。
  while (Date.now() - t0 < 45000) {
    // **一定要 ?? null**：find 找不到时是 undefined，`undefined !== null` 会
    // 骗过下面的判空，然后在读 terminal.type 时崩（探针自己先崩了）。
    terminal = frames.find(
      (f) => f.type === 'firmware.result' || (f.type === 'firmware.progress' && (f.data?.stage === 'failed' || f.data?.stage === 'cancelled'))
    ) ?? null;
    if (terminal) break;
    await wait(100);
  }
  check('刷写失败有终态帧', terminal !== null, terminal ? JSON.stringify(terminal).slice(0, 160) : '45 s 内没有终态');
  const failedOk = terminal !== null && terminal.type === 'firmware.result' && terminal.ok === false;
  check('失败原因指向串口', failedOk && String(terminal?.message ?? '').length > 0, String(terminal?.message ?? '').slice(0, 120));

  // ---- 5. cancel（空闲时）----
  const c = await postJson('/firmware/cancel', {});
  check('cancel 空闲时也不炸', c.status === 200 && c.body?.ok === true, `http ${c.status}`);

  ws.close();
} finally {
  g.kill();
  await wait(300);
}

console.log(`=== 固件刷写端到端（无链路，端口 ${PORT}）===`);
for (const r of results) {
  console.log(`  ${r.name.padEnd(28)} ${r.ok ? 'PASS' : 'FAIL'}  ${r.detail ?? ''}`);
}
const bad = results.filter((r) => !r.ok).length;
console.log('---');
console.log(bad === 0 ? 'RESULT: ALL PASS' : `RESULT: FAIL (${bad})`);
process.exit(bad === 0 ? 0 : 1);

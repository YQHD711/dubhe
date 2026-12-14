/**
 * 前端发的 MAV_CMD 编号必须与后端白名单一致。
 *
 * ## 为什么需要它
 *
 * 命令编号是**跨语言契约**：前端 `sendCommand(203, …)` 发的是 JSON 里的一个数字，
 * 后端 `command_cmd::ALLOWED` 校验它、`command_link::mav_cmd_of` 把它映射成枚举。
 * 三处任何一处对不上，界面上都看不出问题 —— 用户点「拍照」，飞控收到的可能是
 * `DO_CONTROL_VIDEO`（200，**录像**），而 UI 显示「命令 200 → 已接受」。
 *
 * 实测踩过：白名单里写的是 `200, // DO_DIGICAM_CONTROL`，而 `DO_DIGICAM_CONTROL`
 * 的真实编号是 **203**（200 是 `DO_CONTROL_VIDEO`）。注释与编号自相矛盾，
 * 谁照着注释"统一"一下就会发出另一条命令。
 *
 * 这个脚本只能查出**字面量**与**同文件常量**；`sendCommand(it.command, …)` 这类
 * 动态取值（声明式面板的动作项）会列出来但跳过 —— 那些由 `check-dsl-types.mjs` 管。
 *
 * 跑法：`node scripts/check-cmd-numbers.mjs`
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 后端白名单：解析 `pub const ALLOWED: &[u16] = &[ … ];` 里的数字。 */
function backendAllowed() {
  const src = readFileSync(join(root, 'crates/server/src/command_cmd.rs'), 'utf8');
  const i = src.indexOf('pub const ALLOWED');
  if (i < 0) throw new Error('command_cmd.rs 里找不到 pub const ALLOWED');
  const open = src.indexOf('[', src.indexOf('=', i));
  const close = src.indexOf('];', open);
  const body = src.slice(open, close);
  const out = new Set();
  for (const line of body.split('\n')) {
    const code = line.split('//')[0]; // 去掉行尾注释
    const m = /^\s*(\d+)\s*,?\s*$/.exec(code);
    if (m) out.add(Number(m[1]));
  }
  return out;
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|svelte)$/.test(name)) out.push(p);
  }
  return out;
}

const allowed = backendAllowed();
if (allowed.size === 0) throw new Error('白名单解析出 0 条 —— 正则与源码结构对不上了');

/**
 * 全仓的 `export const NAME = 123;`（命令编号常量集中在 `lib/calibProtocol.ts`）。
 * 先扫一遍，这样 `sendCommand(CAL_CMD, …)` 这种跨文件常量也能解析。
 */
const globalConsts = new Map();
for (const file of walk(join(root, 'web/src'))) {
  const src = readFileSync(file, 'utf8');
  for (const m of src.matchAll(
    /\bexport\s+const\s+([A-Z_][A-Z0-9_]*)\s*(?::\s*number\s*)?=\s*(\d+)\s*;/g
  )) {
    globalConsts.set(m[1], Number(m[2]));
  }
}

const fail = [];
const dynamic = [];
let checked = 0;

for (const file of walk(join(root, 'web/src'))) {
  const src = readFileSync(file, 'utf8');
  if (!src.includes('sendCommand(')) continue;
  const rel = relative(root, file).replace(/\\/g, '/');

  // 同文件里的 `const NAME = 123;`（优先于全局的同名导出）
  const consts = new Map(globalConsts);
  for (const m of src.matchAll(/\b(?:const|let)\s+([A-Z_][A-Z0-9_]*)\s*(?::\s*number\s*)?=\s*(\d+)\s*;/g)) {
    consts.set(m[1], Number(m[2]));
  }

  for (const m of src.matchAll(/\bsendCommand\(\s*([^,)]+)/g)) {
    const arg = m[1].trim();
    const line = src.slice(0, m.index).split('\n').length;
    let num = null;
    if (/^\d+$/.test(arg)) num = Number(arg);
    else if (consts.has(arg)) num = consts.get(arg);

    if (num === null) {
      dynamic.push(`${rel}:${line} → ${arg}`);
      continue;
    }
    checked++;
    if (!allowed.has(num)) {
      fail.push(
        `${rel}:${line} → sendCommand(${num}) 不在后端白名单里 ` +
          `（会被 command_cmd::parse 拒绝，或更糟：编号含义与注释不符）`
      );
    }
  }
}

if (fail.length > 0) {
  console.error(`前端命令编号检查失败（${fail.length} 条）：`);
  for (const f of fail) console.error(`  [fail] ${f}`);
  process.exit(1);
}

console.log(
  `[ok] 前端命令编号与后端白名单一致：校验 ${checked} 处字面量/常量，白名单 ${allowed.size} 条`
);
if (dynamic.length > 0) {
  console.log(`  （跳过 ${dynamic.length} 处动态取值，由 check-dsl-types.mjs 管）`);
  for (const d of dynamic) console.log(`    · ${d}`);
}

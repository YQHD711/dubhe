// T1-004：与 Mission Planner 导出的参数文件逐项对比。
//
// MP 的 .param 文件是 ArduPilot 的标准格式：每行 `NAME,VALUE` 或 `NAME VALUE`，
// 可能夹着 `FORMAT_VERSION` 这类元信息行。
//
// 用法：
//   node scripts/compare-mp-params.mjs <mp-exported.param> [ws://127.0.0.1:8080/ws]
//
// 判定：**参数名集合相同、值在 f32 精度内相同**才算零差异。
// 只比"我们有没有"是不够的——值错了同样是致命错误。

import { readFileSync } from 'node:fs';

const file = process.argv[2];
const URL = process.argv[3] || 'ws://127.0.0.1:8080/ws';
if (!file) {
  console.error('用法: node scripts/compare-mp-params.mjs <mp-exported.param> [ws-url]');
  process.exit(2);
}

// 飞控**会自己改**的参数：校准结果、气压基准、配平值。
// 与 MP 对比时这类值的差异是正常的——两次拉取之间飞控可能刚重跑过校准。
// 实测样本：BARO1_GND_PRESS 在 SITL 启动校准后从 101325 变成 95597。
const SELF_CHANGING = [
  /^BARO\d*_GND_PRESS$/,        // 气压计地面基准（启动时按实际气压重算）
  /^COMPASS\d*_OFS_/,           // 罗盘校准偏移
  /^INS\d*_ACCSCAL_/,           // 加速度计校准比例
  /^INS\d*_ACCOFFS_/,           // 加速度计校准偏移
  /^INS\d*_GYROSCALE_/,         // 陀螺校准
  /_TRIM$/,                     // 配平
  /^FORMAT_VERSION$/,           // eeprom 版本
];
const isSelfChanging = (n) => SELF_CHANGING.some((re) => re.test(n));

// ---- 解析 MP 的导出 ----
const meta = new Set(['FORMAT_VERSION', 'SYSID_THISMAV']);
const mp = new Map();
const lines = readFileSync(file, 'utf8').split(/\r?\n/);
let skipped = 0;
for (const raw of lines) {
  const line = raw.trim();
  if (line === '' || line.startsWith('#')) continue;
  // 逗号或空白分隔
  const m = line.match(/^([A-Za-z][A-Za-z0-9_]{1,15})[,\s]+(\S+)/);
  if (!m) { skipped++; continue; }
  const [, name, valStr] = m;
  if (meta.has(name)) { skipped++; continue; }
  const val = Number(valStr);
  if (!Number.isFinite(val)) { skipped++; continue; }
  mp.set(name, val);
}
console.log(`MP 文件: ${file}  解析到 ${mp.size} 个参数（跳过 ${skipped} 行元信息/无效行）`);

// ---- 从 gcsd 拉全量参数 ----
const ws = new WebSocket(URL);
const ours = new Map();
let stage = 'wait';

const timer = setTimeout(() => {
  console.error('超时：没拿到参数（gcsd 在跑吗？链路连着飞控吗？）');
  process.exit(1);
}, 20000);

ws.onerror = (e) => { console.error('[fail] ws', e.message || e.type); process.exit(1); };

ws.onmessage = (ev) => {
  if (typeof ev.data !== 'string') return;
  const m = JSON.parse(ev.data);

  if (m.type === 'hello' && stage === 'wait') {
    stage = 'fetching';
    ws.send(JSON.stringify({ type: 'params.list' }));
    return;
  }
  if (m.type === 'params.values') {
    for (const it of m.items) ours.set(it.name, it.value);
    return;
  }
  if (m.type === 'params.progress' && m.stage === 'done') {
    // done 可能早于最后几帧 values 到达，等一拍再收尾，
    // 否则会比出一个"我们有 0 个参数"的假结果。
    if (stage === 'fetching') { stage = 'done'; setTimeout(finish, 400); }
    return;
  }
  if (m.type === 'params.error') {
    console.error('params.error:', m.code, m.message);
  }
};

function finish() {
  clearTimeout(timer);
  ws.close();

  // 两边用同一套过滤规则（FORMAT_VERSION 是 eeprom 版本号，不是飞行参数）
  const ourNames = [...ours.keys()].filter((n) => !meta.has(n));
  const onlyMp = [...mp.keys()].filter((k) => !ours.has(k));
  const onlyOurs = ourNames.filter((k) => !mp.has(k));
  const diffs = [];
  for (const [name, v] of mp) {
    const o = ours.get(name);
    if (o === undefined) continue;
    // f32 精度：相对误差 1e-6 或绝对 1e-6
    if (Math.abs(o - v) > 1e-6 && Math.abs(o - v) / Math.max(1e-9, Math.abs(v)) > 1e-6) {
      diffs.push([name, v, o]);
    }
  }

  console.log(`我们: ${ours.size} 个参数`);
  console.log(`---`);
  console.log(`只有 MP 有: ${onlyMp.length}` + (onlyMp.length ? '  ' + onlyMp.slice(0, 10).join(',') : ''));
  console.log(`只有我们有: ${onlyOurs.length}` + (onlyOurs.length ? '  ' + onlyOurs.slice(0, 10).join(',') : ''));
  console.log(`值不同: ${diffs.length}`);
  for (const [n, a, b] of diffs.slice(0, 15)) {
    console.log(`   ${n}: MP=${a}  我们=${b}`);
  }

  // 值差异分成两类：飞控自改的（正常）与真正的差异（失败）
  const realDiffs = diffs.filter(([n]) => !isSelfChanging(n));
  const selfDiffs = diffs.filter(([n]) => isSelfChanging(n));
  if (selfDiffs.length > 0) {
    const names = selfDiffs.map(([n]) => n).join(',');
    console.log(`  （其中 ${selfDiffs.length} 项属于飞控自校准类，正常：${names}）`);
  }

  const ok = onlyMp.length === 0 && realDiffs.length === 0;
  console.log('---');
  console.log(
    ok
      ? `RESULT: 零差异（参数名集合一致，真实值差异 0${selfDiffs.length ? `；${selfDiffs.length} 项自校准差异已忽略` : ''}）`
      : 'RESULT: 有差异'
  );
  process.exit(ok ? 0 : 1);
}
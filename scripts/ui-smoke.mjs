// UI 全景冒烟：对**每一种面板类型**单独渲染一次，确认它不白屏、不报错。
//
// 为什么需要：前面各面板都是单独验收的（打开某一个、看某一个的数字），
// 但没人验证过「10 种类型全部都在」，也没人验证过某个类型会不会让整页崩掉。
// `fallbackType()` 的注释里写着「未知类型降级成第一个面板，避免整页白屏」——
// 说明这种担心是真实存在的。
//
// 做法：用 ?mock=1（不依赖后端）+ ?layout=<base64> 加载，抓 --dump-dom 的文本，
// 断言里面有该面板的标题，且 DOM 长度合理（不是白屏）。
//
// 用法：node scripts/ui-smoke.mjs [--keep]

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
// 默认用 8080：regression 里那个 gcsd 本来就提供 web/dist，不必另起服务。
// 允许 `node ui-smoke.mjs -- http://127.0.0.1:PORT` 覆盖（regression 就是这么调的）。
const BASE = process.argv[3] || 'http://127.0.0.1:8080';
const OUT = 'G:\\RGCS\\.tmp\\ui-smoke';
mkdirSync(OUT, { recursive: true });

// 与 registry.ts 的 PANELS 一一对应（改名时这里也要改——所以断言用 title）
const CASES = [
  { type: 'hud', title: 'HUD' },
  { type: 'map', title: '地图' },
  { type: 'plot', title: '曲线' },
  { type: 'raw', title: '原始消息' },
  { type: 'backup', title: '参数备份' },
  { type: 'log', title: '日志分析' },
  // `panel`（通用「面板（可选定义）」）已在 2026-12 删除，别名到 params；这里跟着删，
  // 否则它会走 fallbackType 降级成 HUD，靠 DOM 里恰好有「面板」二字蒙混过关。
  // `scene3d` 的标题只在外壳标题栏里，而单格视图**故意不画标题栏**（PanelFrame bare），
  // 所以给它一个面板内部一定存在的标记（视角按钮），标题匹配不到时用它兜底。
  { type: 'scene3d', title: '3D 场景', marker: '自由旋转' },
  { type: 'params', title: '参数' },
  { type: 'table', title: '数值表' },
];

function layoutFor(type) {
  const layout = {
    version: 1,
    name: `smoke-${type}`,
    root: { kind: 'panel', id: 'p1', type },
  };
  return Buffer.from(JSON.stringify(layout), 'utf8').toString('base64');
}

let pass = 0;
let fail = 0;
const failures = [];

for (const c of CASES) {
  const url = `${BASE}/?mock=1&layout=${encodeURIComponent(layoutFor(c.type))}`;
  const r = spawnSync(EDGE, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars',
    '--window-size=1200,800', '--virtual-time-budget=4000',
    '--dump-dom', url,
  ], { encoding: 'utf8', timeout: 60000 });

  const dom = r.stdout ?? '';
  writeFileSync(join(OUT, `${c.type}.html`), dom);

  // 判据：DOM 足够长（不是白屏）+ 出现该面板标题
  const notBlank = dom.length > 2000;
  const hasTitle = dom.includes(c.title) || (c.marker !== undefined && dom.includes(c.marker));
  const ok = notBlank && hasTitle;
  console.log(
    `${ok ? '[ok]  ' : '[FAIL]'} ${c.type.padEnd(10)} ${c.title.padEnd(6)} ` +
      `dom=${dom.length}  ${hasTitle ? '' : '（找不到标题）'}${notBlank ? '' : '（白屏）'}`
  );
  if (ok) pass++;
  else {
    fail++;
    failures.push(c.type);
  }
}

console.log('---');
console.log(`${pass}/${CASES.length} 通过`);
if (fail > 0) console.log(`失败：${failures.join(', ')}  （DOM 快照在 ${OUT}）`);
console.log(fail === 0 ? 'RESULT: ALL PASS' : 'RESULT: FAIL');
process.exit(fail === 0 ? 0 : 1);

/**
 * 预设布局的密度回归（跑法：pnpm test / node --test scripts/test-presets.mjs）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createServer } from 'vite';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

/**
 * 为什么要过一遍 Vite：presets.ts 里的 import 不带扩展名（'./layout'），
 * 这是 Vite/TS 的写法，Node 的 ESM 解析器不认。用 Vite 的 SSR 加载器
 * 才能原样吃下源码，而不是为了测试去改生产代码的 import 风格。
 */
const vite = await createServer({ root, logLevel: 'error', server: { middlewareMode: true }, appType: 'custom' });
const { PRESETS, PRESET_GROUPS, presetById, presetsInGroup } = await vite.ssrLoadModule('/src/studio/presets.ts');

const VIEW_W = 1920;
const VIEW_H = 1040;
const MIN_W = 380;
const MIN_H = 240;

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push(['PASS', name]);
  } catch (err) {
    results.push(['FAIL', name, err && err.message ? err.message : String(err)]);
  }
}

function flatten(node, w, h, path = '') {
  if (node.kind === 'panel') return [{ type: node.type, w, h, path: path + '/' + node.type }];
  const out = [];
  let sum = 0;
  for (const s of node.sizes) sum += s;
  const total = sum > 0 ? sum : node.children.length;
  node.children.forEach((child, i) => {
    const share = (node.sizes[i] ?? 0) / total;
    const cw = node.direction === 'row' ? w * share : w;
    const ch = node.direction === 'column' ? h * share : h;
    out.push(...flatten(child, cw, ch, path + '/' + (node.direction === 'row' ? 'R' : 'C') + i));
  });
  return out;
}

check('预设 id / 名称 / 分组都合法且唯一', () => {
  const ids = new Set();
  const names = new Set();
  for (const p of PRESETS) {
    assert.ok(p.id !== '', '预设 id 不能为空');
    assert.ok(!ids.has(p.id), '重复的预设 id：' + p.id);
    ids.add(p.id);
    assert.ok(!names.has(p.name), '重复的预设名（下拉按 name 反查 id）：' + p.name);
    names.add(p.name);
    assert.ok(PRESET_GROUPS.includes(p.group), p.id + ' 的分组不在 PRESET_GROUPS 里：' + p.group);
    assert.ok(p.summary.length > 0, p.id + ' 缺 summary');
  }
});

check('presetById / presetsInGroup 与声明一致', () => {
  const total = PRESET_GROUPS.reduce((n, g) => n + presetsInGroup(g).length, 0);
  assert.equal(total, PRESETS.length, '有预设没落进任何分组');
  for (const p of PRESETS) assert.equal(presetById(p.id), p);
});

for (const preset of PRESETS) {
  check(preset.name + '：2–6 块面板', () => {
    const doc = preset.build();
    assert.equal(doc.name, preset.name, 'doc.name 必须等于预设名，否则下拉认不出来');
    const panels = flatten(doc.root, VIEW_W, VIEW_H);
    // 下限 2 而不是 3：IMU 校准这类页面只有两张"照着摆"的大图，
    // 硬凑第三块只会把图压小。上限才是这条规则要守的东西。
    assert.ok(panels.length >= 2, '面板太少：' + panels.length);
    assert.ok(panels.length <= 6, '面板太多：' + panels.length + ' — ' + panels.map((p) => p.type).join(', '));
  });

  check(preset.name + '：每块 ≥ ' + MIN_W + 'x' + MIN_H + ' px', () => {
    for (const p of flatten(preset.build().root, VIEW_W, VIEW_H)) {
      assert.ok(
        p.w >= MIN_W && p.h >= MIN_H,
        p.type + ' 只有 ' + Math.round(p.w) + 'x' + Math.round(p.h) + '（路径 ' + p.path + '）'
      );
    }
  });

  check(preset.name + '：split 孩子 ≤ 3，column 不直接叠 3 块面板', () => {
    const walk = (node, path) => {
      if (node.kind === 'panel') return;
      assert.ok(node.children.length >= 2, '单孩子 split 会多出一条分隔条：' + path);
      assert.ok(node.children.length <= 3, '一个 split 分 ' + node.children.length + ' 格太碎：' + path);
      assert.equal(node.sizes.length, node.children.length, 'sizes 与 children 数量不一致：' + path);
      if (node.direction === 'column') {
        const panelKids = node.children.filter((c) => c.kind === 'panel').length;
        assert.ok(panelKids <= 2, 'column 里直接叠了 ' + panelKids + ' 块面板：' + path);
      }
      node.children.forEach((c, i) => walk(c, path + '/' + i));
    };
    walk(preset.build().root, preset.id);
  });
}

check('每个注册面板都至少有一个预设收留', () => {
  const registrySrc = readFileSync(resolve(here, '../src/studio/registry.ts'), 'utf8');
  const pattern = /^\s{4}type: '([a-z0-9-]+)',/gm;
  const registered = new Set([...registrySrc.matchAll(pattern)].map((m) => m[1]));
  assert.ok(registered.size > 30, '注册表解析异常，只拿到 ' + registered.size + ' 个面板');

  const used = new Set();
  for (const preset of PRESETS) {
    for (const p of flatten(preset.build().root, VIEW_W, VIEW_H)) used.add(p.type);
  }

  const homeless = [...registered].filter((t) => !used.has(t));
  assert.deepEqual(homeless, [], '这些面板没有任何预设使用：' + homeless.join(', '));

  const unknown = [...used].filter((t) => !registered.has(t));
  assert.deepEqual(unknown, [], '预设里用了未注册的面板类型：' + unknown.join(', '));
});

const failed = results.filter((r) => r[0] === 'FAIL');
for (const [status, name, msg] of results) {
  console.log(status + '  ' + name + (msg === undefined ? '' : '\n      ' + msg));
}
console.log('');
console.log(results.length - failed.length + '/' + results.length + ' 通过');
await vite.close();
process.exit(failed.length === 0 ? 0 : 1);

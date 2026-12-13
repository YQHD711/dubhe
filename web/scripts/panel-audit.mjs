#!/usr/bin/env node
/**
 * 面板移动端体检。
 *
 * 项目只有一种形态：单列、约 390-430 px 宽。这个脚本扫每个面板的 <style> 块，
 * 找那些「只在宽屏成立」的写法，输出可排序的清单。
 *
 * 为什么用静态扫描而不是截图对比：33 个面板 × 各种数据状态，截图要人肉看；
 * 而真正会让面板崩掉的写法就那么几类，正则能全量覆盖，且改完能立刻复跑。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = 'src/studio/panels';
/** 单列布局下可用的宽度下限（iPhone SE 竖屏 375，取 390 作为设计值） */
const NARROW = 390;

const rules = [
  {
    id: 'fixed-width',
    severity: 3,
    desc: '固定像素宽度，窄屏会溢出或挤压同排元素',
    test: (css) => {
      const out = [];
      for (const m of css.matchAll(/(?:^|[\s;{])(?:width|min-width)\s*:\s*(\d{3,})px/g)) {
        if (Number(m[1]) >= 300) out.push(m[1] + 'px');
      }
      return out;
    }
  },
  {
    id: 'grid-columns',
    severity: 3,
    desc: '固定多列网格，窄屏每列会被压到读不清',
    test: (css) => {
      const out = [];
      for (const m of css.matchAll(/grid-template-columns\s*:\s*([^;]+);/g)) {
        const v = m[1].trim();
        if (v.includes('auto-fit') || v.includes('auto-fill') || v.includes('minmax(')) continue;
        // 判据不是「列数 >= 3」而是**固定列宽之和**：4.5rem + 1fr + 4rem
        // 在 390 px 里也放得下（200px 固定 + 190px 给 1fr），列数判据会误报一片。
        let fixed = 0;
        for (const c of v.split(/\s+/)) {
          const mm = /^(\d+(?:\.\d+)?)(rem|px)$/.exec(c);
          if (!mm) continue;
          fixed += mm[2] === 'rem' ? Number(mm[1]) * 16 : Number(mm[1]);
        }
        if (fixed > NARROW * 0.55) out.push(v + ' → 固定 ' + Math.round(fixed) + 'px');
      }
      return out;
    }
  },
  {
    id: 'row-no-wrap',
    severity: 2,
    desc: '横向排列且没允许换行，窄屏会把最后一个元素挤出可视区',
    test: (css) => {
      const out = [];
      for (const m of css.matchAll(/display\s*:\s*flex\s*;([^}]*)/g)) {
        const body = m[1];
        if (/flex-direction\s*:\s*column/.test(body)) continue;
        if (/flex-wrap\s*:\s*wrap/.test(body)) continue;
        if (/flex-wrap\s*:\s*nowrap/.test(body)) out.push('flex nowrap');
      }
      return out;
    }
  },
  {
    id: 'tiny-font',
    severity: 2,
    desc: '字号 < 11px，手机上读不清（也用不着省这点空间）',
    test: (css) => {
      const out = [];
      for (const m of css.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/g)) {
        if (Number(m[1]) < 11) out.push(m[1] + 'px');
      }
      return [...new Set(out)];
    }
  },
  {
    id: 'nowrap',
    severity: 1,
    desc: 'nowrap 在窄容器里会造成横向溢出（表格单元格常见）',
    test: (css) => (css.match(/white-space\s*:\s*nowrap/g) ?? []).length
  },
  {
    id: 'fixed-pos',
    severity: 2,
    desc: 'position: fixed 在滚动容器里会脱离面板，浮到别处',
    test: (css) => (css.match(/position\s*:\s*fixed/g) ?? []).length
  },
  {
    id: 'no-x-scroll',
    severity: 2,
    desc: '表格容器没有 overflow-x，宽表在窄屏只能看到左边两列',
    test: (css, sfc) => {
      if (!/<table/.test(sfc)) return 0;
      return /overflow-x\s*:\s*(auto|scroll)/.test(css) ? 0 : 1;
    }
  },
  {
    id: 'canvas-fixed',
    severity: 2,
    desc: 'canvas 写了固定 width/height 属性，不会跟随容器',
    test: (_css, sfc) => (sfc.match(/<canvas[^>]*(width|height)\s*=\s*"[0-9]+"/g) ?? []).length
  }
];

const files = readdirSync(DIR)
  .filter((f) => f.endsWith('.svelte'))
  .sort();
const rows = [];

for (const file of files) {
  const sfc = readFileSync(join(DIR, file), 'utf8');
  const styleMatch = /<style[^>]*>([\s\S]*?)<\/style>/.exec(sfc);
  const css = styleMatch ? styleMatch[1] : '';
  const hits = [];
  for (const r of rules) {
    let res;
    try {
      res = r.test(css, sfc);
    } catch {
      res = 0;
    }
    const count = Array.isArray(res) ? res.length : res;
    if (count > 0) {
      hits.push({
        id: r.id,
        severity: r.severity,
        desc: r.desc,
        sample: Array.isArray(res) ? res.slice(0, 3).join(', ') : count
      });
    }
  }
  const score = hits.reduce((a, h) => a + h.severity, 0);
  rows.push({ file: file.replace('.svelte', ''), score, hits, lines: sfc.split('\n').length });
}

rows.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));

const total = rows.reduce((a, r) => a + r.score, 0);
console.log('面板体检：' + files.length + ' 个面板，命中权重合计 ' + total + '（越高越该先看）\n');
for (const r of rows) {
  if (r.hits.length === 0) continue;
  console.log('● ' + r.file + '  [权重 ' + r.score + ']  ' + r.lines + ' 行');
  for (const h of r.hits) {
    console.log('    - ' + h.id + ' (' + h.sample + ')：' + h.desc);
  }
}
const clean = rows.filter((r) => r.hits.length === 0).map((r) => r.file);
console.log('\n无命中（' + clean.length + '）：' + (clean.join(', ') || '—'));

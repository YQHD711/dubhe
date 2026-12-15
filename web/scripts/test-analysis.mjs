/**
 * 原生分析工具的前端纯逻辑单测：
 *   1. 目录 17 项、id 唯一、分期/分类齐全；
 *   2. 搜索过滤；
 *   3. decode.ts 对 log.analyze.* 三帧的归一化。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ANALYSIS_TOOLS,
  ANALYSIS_CATEGORIES,
  ANALYSIS_BY_ID,
  buildAnalysisGroups,
  PHASE_LABEL
} from '../src/studio/analysisCatalog.ts';
import { parseControlFrame } from '../src/lib/decode.ts';

test('目录 17 项、id 唯一、分类合法、分期 6/8/3', () => {
  assert.equal(ANALYSIS_TOOLS.length, 17);
  assert.equal(new Set(ANALYSIS_TOOLS.map((t) => t.id)).size, 17);
  const counts = { 1: 0, 2: 0, 3: 0 };
  for (const t of ANALYSIS_TOOLS) {
    counts[t.phase] += 1;
    assert.ok(ANALYSIS_CATEGORIES.includes(t.category), t.id + ' 分类');
    assert.ok(t.name.length > 0 && t.english.length > 0 && t.summary.length > 0, t.id);
    assert.equal(ANALYSIS_BY_ID[t.id], t);
  }
  assert.deepEqual(counts, { 1: 6, 2: 8, 3: 3 });
  assert.deepEqual(PHASE_LABEL, { 1: '一期', 2: '二期', 3: '三期' });
});

test('工具总览：所有分类都非空，17 项全部落组', () => {
  const groups = buildAnalysisGroups(ANALYSIS_TOOLS, '');
  assert.deepEqual(
    groups.map((g) => g.name),
    [...ANALYSIS_CATEGORIES]
  );
  assert.equal(
    groups.reduce((n, g) => n + g.tools.length, 0),
    17
  );
});

test('搜索按中英文/摘要过滤，空结果不报错', () => {
  const mag = buildAnalysisGroups(ANALYSIS_TOOLS, '磁力计');
  assert.deepEqual(
    mag.flatMap((g) => g.tools.map((t) => t.id)),
    ['magfit']
  );
  const f = buildAnalysisGroups(ANALYSIS_TOOLS, 'filter');
  assert.deepEqual(f.flatMap((g) => g.tools.map((t) => t.id)).sort(), ['filter_review', 'filter_tool']);
  assert.equal(buildAnalysisGroups(ANALYSIS_TOOLS, 'zzz-no-such').length, 0);
});

test('decode: log.analyze.progress/result/error 归一化', () => {
  const p = parseControlFrame(
    JSON.stringify({ type: 'log.analyze.progress', req_id: 'm-1', tool: 'magfit', stage: '拟合罗盘 0', pct: 42.5 })
  );
  assert.deepEqual(p, { type: 'log.analyze.progress', req_id: 'm-1', tool: 'magfit', stage: '拟合罗盘 0', pct: 42.5 });
  const r = parseControlFrame(
    JSON.stringify({
      type: 'log.analyze.result',
      req_id: 'm-1',
      tool: 'magfit',
      data: { schema: 1, compasses: [] },
      elapsed_ms: 123
    })
  );
  assert.equal(r.type, 'log.analyze.result');
  assert.equal(r.elapsed_ms, 123);
  assert.equal(r.data.schema, 1);
  const e = parseControlFrame(
    JSON.stringify({ type: 'log.analyze.error', req_id: 'm-1', tool: 'magfit', code: 'bad_params', message: 'x' })
  );
  assert.equal(e.type, 'log.analyze.error');
  assert.equal(e.code, 'bad_params');
  // 坏字段不崩、给默认值
  const bad = parseControlFrame(
    JSON.stringify({ type: 'log.analyze.result', req_id: 5, tool: null, data: null, elapsed_ms: 'x' })
  );
  // 服务端把 req_id 归一化为字符串；decode 只接受字符串，否则给空串（不会拿数字去查 job 表）
  assert.equal(bad.req_id, '');
  assert.equal(bad.elapsed_ms, 0);
  assert.equal(bad.tool, '');
  assert.deepEqual(bad.data, {});
});

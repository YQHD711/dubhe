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
  PHASE_LABEL,
  ANALYSIS_READY_COUNT,
  ANALYSIS_PLANNED_COUNT,
  STATUS_LABEL,
  analysisStatus,
  analysisLogHint,
  DATAFLASH_REQUIRED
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
test('状态标识：已上线 14 / 规划中 3；规划项有说明与替代工具；必需日志给出提示', () => {
  assert.equal(ANALYSIS_READY_COUNT, 14);
  assert.equal(ANALYSIS_PLANNED_COUNT, 3);
  assert.deepEqual(STATUS_LABEL, { ready: '已上线', planned: '规划中' });
  const planned = ANALYSIS_TOOLS.filter((t) => analysisStatus(t.phase) === 'planned');
  assert.deepEqual(planned.map((t) => t.id).sort(), ['ai_log_analyzer', 'sys_id', 'video_overlay']);
  for (const t of planned) {
    assert.ok((t.planned_features?.length ?? 0) >= 2, t.id + ' 计划内容');
    assert.ok((t.planned_note?.length ?? 0) > 0, t.id + ' 提示');
    for (const a of t.alternatives ?? []) {
      assert.equal(analysisStatus(ANALYSIS_BY_ID[a].phase), 'ready', t.id + '→' + a);
    }
  }
  assert.equal(ANALYSIS_TOOLS.filter((t) => analysisStatus(t.phase) === 'ready').length, 14);
  // 需要 .bin 的工具：没日志 / 非 .bin 时给出明确提示；有 .bin 不提示；可选/纯参数工具不提示
  assert.ok(analysisLogHint('magfit', '', 'dataflash').includes('请先在「文件」页打开'));
  assert.ok(analysisLogHint('stream_stats', 'x.bin', 'tlog').includes('仅支持 ArduPilot DataFlash'));
  assert.equal(analysisLogHint('magfit', 'x.bin', 'dataflash'), '');
  assert.equal(analysisLogHint('filter_tool', '', 'dataflash'), '');
  assert.equal(analysisLogHint('scurve_tool', '', ''), '');
  for (const id of DATAFLASH_REQUIRED) assert.equal(analysisStatus(ANALYSIS_BY_ID[id].phase), 'ready', id);
});

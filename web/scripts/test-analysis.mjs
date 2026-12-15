/**
 * 原生分析工具的前端纯逻辑单测：
 *   1. 目录 18 项（17 WebTools 对标 + PX4 飞行回顾）、id 唯一、分期/分类齐全；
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
  DATAFLASH_REQUIRED,
  ULOG_REQUIRED,
  TIME_WINDOW_TOOLS,
  toolsForLogKind,
  logKindLabel
} from '../src/studio/analysisCatalog.ts';
import { clampTimeWindow, isFullWindow, mergeTimeWindowParams, validTimeWindow } from '../src/studio/analysisWindow.ts';
import { parseControlFrame } from '../src/lib/decode.ts';

test('目录 18 项、id 唯一、分类合法、分期 6/9/3', () => {
  assert.equal(ANALYSIS_TOOLS.length, 18);
  assert.equal(new Set(ANALYSIS_TOOLS.map((t) => t.id)).size, 18);
  const counts = { 1: 0, 2: 0, 3: 0 };
  for (const t of ANALYSIS_TOOLS) {
    counts[t.phase] += 1;
    assert.ok(ANALYSIS_CATEGORIES.includes(t.category), t.id + ' 分类');
    assert.ok(t.name.length > 0 && t.english.length > 0 && t.summary.length > 0, t.id);
    assert.equal(ANALYSIS_BY_ID[t.id], t);
  }
  assert.deepEqual(counts, { 1: 6, 2: 9, 3: 3 });
  assert.deepEqual(PHASE_LABEL, { 1: '一期', 2: '二期', 3: '三期' });
});

test('工具总览：所有分类都非空，18 项全部落组', () => {
  const groups = buildAnalysisGroups(ANALYSIS_TOOLS, '');
  assert.deepEqual(
    groups.map((g) => g.name),
    [...ANALYSIS_CATEGORIES]
  );
  assert.equal(
    groups.reduce((n, g) => n + g.tools.length, 0),
    18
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
test('状态标识：已上线 15 / 规划中 3；规划项有说明与替代工具；必需日志给出提示', () => {
  assert.equal(ANALYSIS_READY_COUNT, 15);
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
  assert.equal(ANALYSIS_TOOLS.filter((t) => analysisStatus(t.phase) === 'ready').length, 15);
  // 需要 .bin 的工具：没日志 / 非 .bin 时给出明确提示；有 .bin 不提示；可选/纯参数工具不提示
  assert.ok(analysisLogHint('magfit', '', 'dataflash').includes('请先在「文件」页打开'));
  assert.ok(analysisLogHint('stream_stats', 'x.bin', 'tlog').includes('仅支持 ArduPilot DataFlash'));
  assert.equal(analysisLogHint('magfit', 'x.bin', 'dataflash'), '');
  assert.equal(analysisLogHint('filter_tool', '', 'dataflash'), '');
  assert.equal(analysisLogHint('scurve_tool', '', ''), '');
  for (const id of DATAFLASH_REQUIRED) assert.equal(analysisStatus(ANALYSIS_BY_ID[id].phase), 'ready', id);
  // PX4 飞行回顾：ULog-only；缺日志/非 .ulg 给提示；.ulg 不提示；DataFlash 工具遇到 .ulg 会指路到它
  assert.deepEqual([...ULOG_REQUIRED], ['px4_review']);
  assert.equal(analysisStatus(ANALYSIS_BY_ID.px4_review.phase), 'ready');
  assert.ok(analysisLogHint('px4_review', '', 'dataflash').includes('PX4 日志'));
  assert.ok(analysisLogHint('px4_review', 'x.bin', 'dataflash').includes('仅支持 PX4 ULog'));
  assert.equal(analysisLogHint('px4_review', 'x.ulg', 'ulog'), '');
  assert.ok(analysisLogHint('magfit', 'x.ulg', 'ulog').includes('PX4 飞行回顾'));
  assert.ok(TIME_WINDOW_TOOLS.has('px4_review'));
});

test('每个工具都有具体操作提示，不只是复述一句话概述', () => {
  for (const t of ANALYSIS_TOOLS) {
    assert.ok(t.hint.length >= 40, t.id + ' 提示过短');
    assert.notEqual(t.hint, t.summary, t.id + ' 提示不能等于概述');
    assert.ok(!t.hint.includes('TODO') && !t.hint.includes('待补'), t.id + ' 提示不能是占位');
  }
  // 提示要拆成至少两句：一句讲前提/操作，一句讲看什么或边界
  for (const t of ANALYSIS_TOOLS) {
    const clauses = t.hint.split(/[。；;]/).filter((s) => s.trim().length > 4);
    assert.ok(clauses.length >= 2, t.id + ' 提示过于笼统');
  }
});

test('框选时间窗：有效性、夹取、整段不等同框选', () => {
  assert.equal(validTimeWindow(null), false);
  assert.equal(validTimeWindow({ startS: 10, endS: 10 }), false);
  assert.equal(validTimeWindow({ startS: -1, endS: 10 }), false);
  assert.equal(validTimeWindow({ startS: 10, endS: 12 }), true);
  assert.deepEqual(clampTimeWindow({ startS: 100, endS: 200 }, { startS: 120, endS: 180 }), {
    startS: 120,
    endS: 180
  });
  assert.equal(clampTimeWindow({ startS: 300, endS: 400 }, { startS: 120, endS: 180 }), null);
  assert.equal(isFullWindow({ startS: 0, endS: 100 }, { startS: 0, endS: 100 }), true);
  assert.equal(isFullWindow({ startS: 5, endS: 100 }, { startS: 0, endS: 100 }), false);
});

test('时间窗只注入支持的工具；表单显式填写优先；开关关闭不注入', () => {
  assert.deepEqual([...TIME_WINDOW_TOOLS].sort(), [
    'airspeed_fit',
    'analytic_tune',
    'filter_review',
    'magfit',
    'pid_review',
    'px4_review',
    'stream_stats'
  ]);
  const range = { startS: 12.3456789, endS: 34.5 };
  assert.deepEqual(mergeTimeWindowParams('magfit', { fits: ['offsets'] }, range, true), {
    fits: ['offsets'],
    time_start_s: 12.345679,
    time_end_s: 34.5
  });
  // 表单里手填的时间是用户意图，不能被全局框选覆盖
  assert.deepEqual(mergeTimeWindowParams('magfit', { time_start_s: 1, time_end_s: 2 }, range, true), {
    time_start_s: 1,
    time_end_s: 2
  });
  assert.deepEqual(mergeTimeWindowParams('magfit', { time_start_s: 1 }, range, true), {
    time_start_s: 1
  });
  assert.deepEqual(mergeTimeWindowParams('magfit', {}, range, false), {});
  assert.deepEqual(mergeTimeWindowParams('filter_tool', {}, range, true), {});
  assert.deepEqual(mergeTimeWindowParams('magfit', {}, null, true), {});
  assert.deepEqual(mergeTimeWindowParams('magfit', {}, { startS: 2, endS: 2 }, true), {});
});
test('日志类型自动匹配工具：ULog→PX4 飞行回顾；DataFlash→17 个 AP 工具；tlog/无日志→全部', () => {
  const ids = (arr) => arr.map((x) => x.id).sort();
  assert.deepEqual(ids(toolsForLogKind(ANALYSIS_TOOLS, 'ulog')), ['px4_review']);
  const df = toolsForLogKind(ANALYSIS_TOOLS, 'dataflash');
  assert.equal(df.length, 17);
  assert.ok(!df.some((t) => t.id === 'px4_review'));
  assert.ok(df.some((t) => t.id === 'magfit') && df.some((t) => t.id === 'analytic_tune'));
  assert.equal(toolsForLogKind(ANALYSIS_TOOLS, 'tlog').length, 18);
  assert.equal(toolsForLogKind(ANALYSIS_TOOLS, '').length, 18);
  assert.equal(toolsForLogKind(ANALYSIS_TOOLS, 'mcap').length, 18);
  assert.equal(logKindLabel('dataflash'), 'ArduPilot DataFlash');
  assert.equal(logKindLabel('ulog'), 'PX4 ULog');
  assert.equal(logKindLabel('tlog'), 'MAVLink tlog');
  assert.equal(logKindLabel(''), '未打开日志');
});

/**
 * missionFeed.ts 的任务统计/变换帧单测（node --test，直接吃 .ts）。
 *
 * 为什么需要：统计与变换的计算在 Rust（mission crate 有单测），但**答复帧的解析**
 * 在前端。这一层错了的症状是「服务端明明算出来了，界面一直显示 —」或
 * 「变换后所有航点错位一格」——都是静默错误，不会抛异常。
 *
 * 盯三件事：
 *   * stats.result 的 null 字段保持 null（不拿 0 冒充真值）
 *   * transform.result 的 seq 从 0 基还原成 1 基（seq=0 是 home 占位）
 *   * 未知帧类型返回 false（App 的 onControl 靠它决定要不要放行给下一个消费者）
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ingestMissionFrame,
  missionState,
  onMissionResult,
  requestMissionExport,
  requestMissionImport,
  requestMissionTemplateApply,
  requestMissionTemplates,
  setMissionTransport
} from '../src/studio/missionFeed.ts';
import { parseControlFrame } from '../src/lib/decode.ts';

function item(seq, lat, lon, command = 16) {
  return {
    seq,
    command,
    frame: 6,
    lat,
    lon,
    alt: 50,
    param1: 0,
    param2: 0,
    param3: 0,
    param4: 0,
    current: false,
    autocontinue: true
  };
}

test('stats.result：数字字段写入状态，null 保持 null', () => {
  const ok = ingestMissionFrame({
    type: 'mission.stats.result',
    waypoints: 3,
    distance_m: 1234.5,
    max_home_m: null,
    climb_m: 120,
    descend_m: 120,
    time_s: 210.5,
    energy_mah: null,
    batteries: null,
    note: '缺电池容量或巡航电流，不估算耗电'
  });
  assert.equal(ok, true);
  assert.equal(missionState.stats.waypoints, 3);
  assert.equal(missionState.stats.distance_m, 1234.5);
  assert.equal(missionState.stats.max_home_m, null, '没 home 就是 null，不能变成 0');
  assert.equal(missionState.stats.energy_mah, null);
  assert.equal(missionState.stats.note.includes('缺电池'), true);
});

test('stats.result：非数字字段当成缺失，不污染状态', () => {
  ingestMissionFrame({
    type: 'mission.stats.result',
    waypoints: 2,
    distance_m: 'oops',
    max_home_m: Number.NaN,
    climb_m: 10,
    descend_m: 0,
    time_s: null,
    energy_mah: null,
    batteries: null,
    note: ''
  });
  assert.equal(missionState.stats.distance_m, 0, '坏字段回落到 0，但绝不写字符串进去');
  assert.equal(missionState.stats.max_home_m, null);
  assert.equal(missionState.stats.time_s, null);
});

test('transform.result：seq 从 0 基还原成 1 基，并标记未上传', () => {
  missionState.touched = false;
  const ok = ingestMissionFrame({
    type: 'mission.transform.result',
    items: [item(0, 47.0, 8.0), item(1, 47.001, 8.0), item(2, 0, 0, 93)]
  });
  assert.equal(ok, true);
  assert.deepEqual(
    missionState.local.map((x) => x.seq),
    [1, 2, 3],
    '服务端 parse_items 重编成 0..N-1，本地草稿必须 1..N'
  );
  assert.equal(missionState.local[0].lat, 47.0);
  assert.equal(missionState.touched, true, '变换过就是未上传改动');
});

test('transform.result：通知订阅者，且退订后再不触发', () => {
  let hits = 0;
  const off = onMissionResult(() => hits++);
  ingestMissionFrame({ type: 'mission.transform.result', items: [item(0, 47.0, 8.0)] });
  assert.equal(hits, 1);
  off();
  ingestMissionFrame({ type: 'mission.transform.result', items: [item(0, 47.0, 8.0)] });
  assert.equal(hits, 1, '退订后不该再收到通知（面板销毁后不能回调已卸载组件）');
});

test('未知帧返回 false，交给 onControl 的下一个消费者', () => {
  assert.equal(ingestMissionFrame({ type: 'totally.unrelated' }), false);
});

test('export：本地 1..N 发成 0..N-1，结果按 Promise 返回', async () => {
  let sent = null;
  setMissionTransport((text) => {
    sent = JSON.parse(text);
    return true;
  });
  missionState.local = [item(1, 47.0, 8.0), item(2, 47.001, 8.001)];
  const p = requestMissionExport('kml');
  assert.equal(sent.type, 'mission.export');
  assert.equal(sent.format, 'kml');
  assert.deepEqual(
    sent.items.map((x) => x.seq),
    [0, 1],
    '服务端 parse_items 会重编，前端要先把 seq 降成 0 基'
  );
  ingestMissionFrame({ type: 'mission.export.result', format: 'kml', text: '<kml/>' });
  assert.equal(await p, '<kml/>');
  setMissionTransport(null);
});

test('import：items 的 seq 还原成 1..N，并标记未上传改动', async () => {
  let sent = null;
  setMissionTransport((text) => {
    sent = JSON.parse(text);
    return true;
  });
  const p = requestMissionImport('json', '{"format":"rgcs-mission"}');
  assert.equal(sent.type, 'mission.import');
  assert.equal(sent.format, 'json');
  ingestMissionFrame({
    type: 'mission.import.result',
    format: 'json',
    items: [item(0, 47.0, 8.0), item(1, 47.001, 8.001)],
    note: '已导入 2 个航点'
  });
  const r = await p;
  assert.equal(r.items.length, 2);
  assert.equal(r.note, '已导入 2 个航点');
  assert.deepEqual(
    missionState.local.map((x) => x.seq),
    [1, 2],
    '本地草稿必须 1 基（seq=0 是 home 占位）'
  );
  assert.equal(missionState.touched, true);
  setMissionTransport(null);
});

test('import：服务端错误会 reject，不会悬到超时', async () => {
  setMissionTransport(() => true);
  const p = requestMissionImport('json', '{}');
  ingestMissionFrame({ type: 'mission.error', code: 'bad_request', message: '不是 RGCS 任务文件' });
  await assert.rejects(p, /不是 RGCS 任务文件/);
  setMissionTransport(null);
});

test('parseControlFrame 透传 mission.*.result（回归：switch 漏 case 时会掉成 unknown）', () => {
  const types = [
    'mission.stats.result',
    'mission.transform.result',
    'mission.export.result',
    'mission.import.result',
    'mission.template.result'
  ];
  for (const type of types) {
    const f = parseControlFrame(JSON.stringify({ type, items: [{ seq: 0 }], note: '' }));
    assert.equal(f.type, type, type + ' 必须原样透传，不能被降级成 unknown');
  }
});

test('mission.templates.result 裁剪模板目录，并结束 loading', () => {
  setMissionTransport(() => true);
  assert.equal(requestMissionTemplates('copter'), true);
  assert.equal(missionState.templates.loading, true);
  const f = parseControlFrame(
    JSON.stringify({
      type: 'mission.templates.result',
      vehicle: 'copter',
      templates: [
        {
          id: 'copter_loop',
          name: '环绕巡检',
          summary: '绕一点画圆',
          vehicles: ['copter'],
          params: [{ key: 'radius', label: '半径', unit: 'm', default: 50, min: 5, max: 500, integer: false }]
        },
        { id: '', name: '坏条目应被跳过' }
      ]
    })
  );
  assert.equal(ingestMissionFrame(f), true);
  assert.equal(missionState.templates.loading, false);
  assert.equal(missionState.templates.vehicle, 'copter');
  assert.equal(missionState.templates.list.length, 1, '缺 id 的条目要跳过');
  assert.equal(missionState.templates.list[0].params[0].key, 'radius');
  setMissionTransport(null);
});

test('template.apply：结果写回本地草稿（1 基 seq）并 resolve items', async () => {
  setMissionTransport(() => true);
  const p = requestMissionTemplateApply('copter_loop', 'copter', { lat: 47.0, lon: 8.0 }, { radius: 40 });
  assert.equal(missionState.touched, true, '前面的导入用例已经把草稿标脏，这里不重置');
  const f = parseControlFrame(
    JSON.stringify({
      type: 'mission.template.result',
      id: 'copter_loop',
      items: [item(0, 47.0, 8.0, 22), item(1, 47.001, 8.0), item(2, 47.0, 8.001)]
    })
  );
  ingestMissionFrame(f);
  const r = await p;
  assert.equal(r.items.length, 3);
  assert.deepEqual(
    missionState.local.map((x) => x.seq),
    [1, 2, 3],
    '本地草稿必须 1 基（seq=0 是 home 占位）'
  );
  assert.equal(missionState.touched, true);
  setMissionTransport(null);
});

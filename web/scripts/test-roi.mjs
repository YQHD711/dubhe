/**
 * ROI 地图工具（GAP 3.10）纯逻辑与上传载荷测试。跑法：node --test scripts/test-roi.mjs
 *
 * 重点盯住：命令号是 MAV_CMD_DO_SET_ROI=201（不是 205 DO_MOUNT_CONTROL）、
 * frame=6、param1=MAV_ROI_LOCATION(3)、x/y/z 对应 lat/lon/alt，以及
 * 草稿 upsert 只更新同一条 ROI、不破坏其它航点/动作的顺序和 seq。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ROI_COMMAND,
  ROI_DEFAULT_ALT,
  ROI_FRAME,
  ROI_MODE_LOCATION,
  findRoiItem,
  isRoiItem,
  upsertRoi,
  validateRoiPoint
} from '../src/studio/roi.ts';
import {
  CMD_NAMES,
  PARAM_LABELS,
  coordRole,
  coordsUsed,
  missionState,
  requestMissionStats,
  resetMissionFeedForTest,
  setMissionTransport,
  submitUpload
} from '../src/studio/missionFeed.ts';

/** 构造一条合法任务项；默认是普通航点 */
function item(overrides = {}) {
  return {
    seq: 1,
    command: 16,
    frame: 6,
    lat: 31.23,
    lon: 121.47,
    alt: 50,
    param1: 0,
    param2: 0,
    param3: 0,
    param4: 0,
    current: false,
    autocontinue: true,
    ...overrides
  };
}

const OLD_ROI = item({
  seq: 2,
  command: ROI_COMMAND,
  frame: ROI_FRAME,
  lat: 30.1,
  lon: 120.1,
  alt: 30,
  param1: ROI_MODE_LOCATION
});

function mustOk(result) {
  assert.equal(result.ok, true, result.ok ? '' : result.error);
  return result;
}

test('常量：MAV_CMD_DO_SET_ROI = 201，205 是另一个命令不能混用', () => {
  assert.equal(ROI_COMMAND, 201);
  assert.notEqual(ROI_COMMAND, 205, '205 是 MAV_CMD_DO_MOUNT_CONTROL（云台控制）');
  assert.equal(ROI_FRAME, 6, 'GLOBAL_RELATIVE_ALT_INT，与航点的高度基准一致');
  assert.equal(ROI_MODE_LOCATION, 3, 'MAV_ROI_LOCATION');
  assert.equal(isRoiItem({ command: 201 }), true);
  assert.equal(isRoiItem({ command: 205 }), false);
  assert.equal(isRoiItem(null), false);
});

test('空草稿：新增一条 ROI，seq=1，字段/param 映射正确', () => {
  const draft = [];
  const point = { lat: 31.2345678, lon: 121.4567891, alt: 80.5 };
  const r = mustOk(upsertRoi(draft, point));
  assert.equal(r.replaced, false);
  assert.equal(r.seq, 1);
  assert.equal(r.items.length, 1);
  assert.deepEqual(r.items[0], {
    seq: 1,
    command: 201,
    frame: 6,
    lat: 31.2345678,
    lon: 121.4567891,
    alt: 80.5,
    param1: 3,
    param2: 0,
    param3: 0,
    param4: 0,
    current: false,
    autocontinue: true
  });
  assert.equal(draft.length, 0, '不得修改传入的空数组');
});

test('已有航点/动作：ROI 追加在末尾，其它项原样保留且顺序与 seq 不变', () => {
  const wp1 = item({ seq: 1, lat: 31.1, lon: 121.1, alt: 50 });
  const delay = item({ seq: 2, command: 93, lat: 0, lon: 0, alt: 0, param1: 2 });
  const wp2 = item({ seq: 3, lat: 31.2, lon: 121.2, alt: 60, current: true });
  const rtl = item({ seq: 4, command: 20, lat: 0, lon: 0, alt: 0, autocontinue: false });
  const draft = [wp1, delay, wp2, rtl];
  const snapshot = structuredClone(draft);

  const r = mustOk(upsertRoi(draft, { lat: 31.25, lon: 121.25, alt: 75 }));
  assert.equal(r.replaced, false);
  assert.equal(r.seq, 5);
  assert.deepEqual(
    r.items.map((x) => x.seq),
    [1, 2, 3, 4, 5]
  );
  assert.deepEqual(
    r.items.map((x) => x.command),
    [16, 93, 16, 20, 201]
  );
  assert.deepEqual(r.items.slice(0, 4), snapshot, '其它项的全部字段保持不变');
  assert.deepEqual(draft, snapshot, '原草稿数组和对象都不得被就地修改');
  assert.notEqual(r.items[0], wp1, '返回的是新对象');
  assert.equal(findRoiItem(r.items), r.items[4]);
});

test('已有 ROI：原地替换第一条 ROI（保持位置），不新增、不无限叠加', () => {
  const wp1 = item({ seq: 1, lat: 31.1, lon: 121.1, alt: 50 });
  const action = item({ seq: 3, command: 178, lat: 0, lon: 0, alt: 0, param1: 8, param2: -1 });
  const wp3 = item({ seq: 4, lat: 31.4, lon: 121.4, alt: 90 });
  const draft = [wp1, OLD_ROI, action, wp3];
  const snapshot = structuredClone(draft);

  const r = mustOk(upsertRoi(draft, { lat: 31.999, lon: 121.888, alt: 123.5 }));
  assert.equal(r.replaced, true);
  assert.equal(r.seq, 2, 'ROI 保持原来的第 2 位');
  assert.equal(r.items.length, 4, '条数不变：只替换不追加');
  assert.deepEqual(
    r.items.map((x) => x.seq),
    [1, 2, 3, 4]
  );
  assert.deepEqual(
    r.items.map((x) => x.command),
    [16, 201, 178, 16]
  );
  assert.deepEqual(r.items[0], wp1);
  assert.deepEqual(r.items[2], action);
  assert.deepEqual(r.items[3], wp3);
  assert.deepEqual(r.items[1], {
    ...OLD_ROI,
    lat: 31.999,
    lon: 121.888,
    alt: 123.5
  });
  assert.deepEqual(draft, snapshot, '旧 ROI 对象也不能被就地改写');
  assert.equal(r.items.filter(isRoiItem).length, 1);
});

test('连续选点：第二次更新同一 ROI，始终只有一条 ROI', () => {
  const wp = item({ seq: 1 });
  const first = mustOk(upsertRoi([wp], { lat: 31.2, lon: 121.2, alt: 60 }));
  const second = mustOk(upsertRoi(first.items, { lat: 31.3, lon: 121.3, alt: 70 }));
  const third = mustOk(upsertRoi(second.items, { lat: 31.4, lon: 121.4, alt: 80, param1: 999 }));
  assert.equal(second.replaced, true);
  assert.equal(second.seq, 2);
  assert.equal(third.replaced, true);
  assert.equal(third.seq, 2);
  assert.equal(third.items.length, 2);
  assert.equal(third.items.filter(isRoiItem).length, 1);
  assert.equal(third.items[1].lat, 31.4);
  assert.equal(third.items[1].lon, 121.4);
  assert.equal(third.items[1].alt, 80);
  assert.equal(third.items[1].param1, 3, '即便输入有多余字段，param1 仍是 MAV_ROI_LOCATION');
});

test('草稿里意外有多个 ROI：只保留第一个位置的新 ROI，其余 ROI 去掉并重排 seq', () => {
  const firstRoi = item({ seq: 2, command: ROI_COMMAND, lat: 30, lon: 120, alt: 30, param1: 3 });
  const wp = item({ seq: 3, lat: 31.3, lon: 121.3, alt: 60 });
  const dupRoi = item({ seq: 4, command: ROI_COMMAND, lat: 29, lon: 119, alt: 20, param1: 3 });
  const delay = item({ seq: 5, command: 93, lat: 0, lon: 0, alt: 0, param1: 1 });
  const draft = [item({ seq: 1 }), firstRoi, wp, dupRoi, delay];

  const r = mustOk(upsertRoi(draft, { lat: 32, lon: 122, alt: 100 }));
  assert.equal(r.replaced, true);
  assert.equal(r.seq, 2);
  assert.deepEqual(
    r.items.map((x) => x.seq),
    [1, 2, 3, 4]
  );
  assert.deepEqual(
    r.items.map((x) => x.command),
    [16, 201, 16, 93]
  );
  assert.deepEqual(r.items[2], { ...wp, seq: 3 });
  assert.deepEqual(r.items[3], { ...delay, seq: 4 });
  assert.equal(r.items.filter(isRoiItem).length, 1);
});

test('已有前导动作时，非 ROI 项的 seq 也统一重排为本地草稿的 1..N', () => {
  const draft = [
    item({ seq: 0, command: 93, lat: 0, lon: 0, alt: 0, param1: 1 }),
    item({ seq: 0, command: 16 }),
    item({ seq: 0, command: ROI_COMMAND, param1: 3 }),
    item({ seq: 0, command: 20, lat: 0, lon: 0, alt: 0 })
  ];
  const r = mustOk(upsertRoi(draft, { lat: 31.5, lon: 121.5, alt: 66 }));
  assert.deepEqual(
    r.items.map((x) => x.seq),
    [1, 2, 3, 4]
  );
  assert.equal(r.seq, 3);
  assert.deepEqual(
    r.items.map((x) => x.command),
    [93, 16, 201, 20]
  );
});

test('经纬度越界 / NaN / Infinity 拒绝，原草稿不受影响', () => {
  const draft = [item({ seq: 1 }), OLD_ROI];
  const snapshot = structuredClone(draft);
  const badPoints = [
    { lat: 90.000001, lon: 120, alt: 50, reason: '纬度 > 90' },
    { lat: -90.000001, lon: 120, alt: 50, reason: '纬度 < -90' },
    { lat: 31, lon: 180.000001, alt: 50, reason: '经度 > 180' },
    { lat: 31, lon: -180.000001, alt: 50, reason: '经度 < -180' },
    { lat: Number.NaN, lon: 120, alt: 50, reason: 'lat=NaN' },
    { lat: 31, lon: Number.NaN, alt: 50, reason: 'lon=NaN' },
    { lat: Number.POSITIVE_INFINITY, lon: 120, alt: 50, reason: 'lat=+Infinity' },
    { lat: 31, lon: Number.NEGATIVE_INFINITY, alt: 50, reason: 'lon=-Infinity' }
  ];
  for (const bad of badPoints) {
    const r = upsertRoi(draft, bad);
    assert.equal(r.ok, false, bad.reason + ' 必须被拒绝');
    assert.equal(typeof r.error, 'string');
    assert.notEqual(r.error, '', bad.reason + ' 要给出原因');
    assert.equal('items' in r, false, bad.reason + ' 拒绝时不返回草稿');
  }
  assert.deepEqual(draft, snapshot, '拒绝后原草稿不变');
});

test('高度必须有限：NaN / +Infinity / -Infinity 拒绝', () => {
  for (const alt of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const r = upsertRoi([], { lat: 31, lon: 121, alt });
    assert.equal(r.ok, false, 'alt=' + String(alt) + ' 必须被拒绝');
    assert.match(r.error, /高度/);
  }
  assert.equal(validateRoiPoint({ lat: 31, lon: 121, alt: 0 }), '');
  assert.equal(validateRoiPoint({ lat: 31, lon: 121, alt: -12.5 }), '', '负的相对高度本身合法');
});

test('边界值合法：lat=±90，lon=±180，alt=0 均可写入', () => {
  for (const p of [
    { lat: 90, lon: 180, alt: 0 },
    { lat: -90, lon: -180, alt: 0 },
    { lat: 0, lon: 0, alt: -100 }
  ]) {
    assert.equal(validateRoiPoint(p), '', JSON.stringify(p));
    const r = mustOk(upsertRoi([], p));
    assert.equal(r.items[0].lat, p.lat);
    assert.equal(r.items[0].lon, p.lon);
    assert.equal(r.items[0].alt, p.alt);
  }
  assert.equal(ROI_DEFAULT_ALT, 50);
});

test('missionFeed 显示名/参数标签/坐标角色：ROI 有名称与坐标，但不参与导航航线', () => {
  assert.match(CMD_NAMES[ROI_COMMAND], /ROI/);
  assert.match(CMD_NAMES[ROI_COMMAND], /◎/);
  assert.equal(CMD_NAMES[ROI_COMMAND], '◎ ROI 兴趣点');
  assert.match(PARAM_LABELS[ROI_COMMAND][0], /ROI/);
  assert.deepEqual(coordsUsed(ROI_COMMAND), { lat: true, lon: true, alt: true });
  assert.equal(coordRole(ROI_COMMAND), 'roi');
  assert.equal(coordsUsed(16).lat, true);
  assert.equal(coordRole(16), 'nav');
});

test('任务统计请求：ROI 是兴趣点不参与航点统计，发给服务端的 items 里剔除 ROI、其它项顺序不变', () => {
  resetMissionFeedForTest();
  try {
    const sent = useTransport();
    const wp = item({ seq: 1, lat: 31.1, lon: 121.1, alt: 50 });
    const action = item({ seq: 2, command: 178, lat: 0, lon: 0, alt: 0, param1: 8, param2: -1 });
    const wp3 = item({ seq: 3, lat: 31.3, lon: 121.3, alt: 70 });
    const withRoi = mustOk(upsertRoi([wp, action, wp3], { lat: 31.2, lon: 121.2, alt: 80 }));
    missionState.local = withRoi.items;
    missionState.available = true;
    const ok = requestMissionStats({
      cruise_mps: 15,
      climb_mps: 5,
      descend_mps: 5,
      capacity_mah: 5000,
      cruise_a: 0
    });
    assert.equal(ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'mission.stats');
    assert.deepEqual(
      sent[0].items.map((x) => x.command),
      [16, 178, 16],
      'ROI(201) 不进统计请求，避免被算成航点数/距离/爬升'
    );
    assert.deepEqual(
      sent[0].items.map((x) => x.seq),
      [0, 1, 2]
    );
    assert.deepEqual(sent[0].items[0], { ...wp, seq: 0 });
    assert.deepEqual(sent[0].items[1], { ...action, seq: 1 });
    assert.deepEqual(sent[0].items[2], { ...wp3, seq: 2 });
  } finally {
    resetMissionFeedForTest();
  }
});

/** 捕获 mission.upload 控制帧 */
function useTransport() {
  const sent = [];
  setMissionTransport((text) => {
    sent.push(JSON.parse(text));
    return true;
  });
  return sent;
}

test('上传载荷：mission.upload 里 ROI 仍是 command=201/frame=6/param1=3，x/y/z 取 lat/lon/alt', () => {
  resetMissionFeedForTest();
  try {
    const sent = useTransport();
    const wp = item({ seq: 1, lat: 31.1, lon: 121.1, alt: 50 });
    const action = item({ seq: 2, command: 178, lat: 0, lon: 0, alt: 0, param1: 8, param2: -1 });
    const withRoi = mustOk(upsertRoi([wp, action], { lat: 31.2345678, lon: 121.4567891, alt: 80.5 }));
    const updated = mustOk(upsertRoi(withRoi.items, { lat: 31.3, lon: 121.5, alt: 95 }));
    missionState.local = updated.items;
    missionState.available = true;
    missionState.downloadedOnce = true;

    assert.equal(submitUpload(), true);
    assert.equal(sent.length, 1);
    const frame = sent[0];
    assert.equal(frame.type, 'mission.upload');
    assert.deepEqual(
      frame.items.map((x) => x.seq),
      [1, 2, 3]
    );
    assert.deepEqual(
      frame.items.map((x) => x.command),
      [16, 178, 201]
    );
    const roi = frame.items[2];
    // gcsd mission_link.rs: MISSION_ITEM_INT.x=deg_to_int32(lat), y=deg_to_int32(lon), z=alt，
    // param1..4 原样透传；x/y/z 就是这里的 lat/lon/alt（不再有按 command 重排）。
    assert.deepEqual(roi, {
      seq: 3,
      command: 201,
      frame: 6,
      lat: 31.3,
      lon: 121.5,
      alt: 95,
      param1: 3,
      param2: 0,
      param3: 0,
      param4: 0,
      current: false,
      autocontinue: true
    });
    assert.deepEqual(frame.items[0], wp);
    assert.deepEqual(frame.items[1], action);
    assert.equal(
      frame.items.some((x) => x.command === 205),
      false,
      'ROI 绝不能以 205 上传'
    );
  } finally {
    resetMissionFeedForTest();
  }
});

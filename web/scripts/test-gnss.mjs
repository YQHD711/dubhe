/**
 * GPS 干扰/欺骗指示（GAP 5.9）前端纯逻辑单测：
 *   1. decode.ts：gnss.integrity 帧解析/守卫（原始枚举保留、非法帧不猜字段）；
 *   2. gnssFeed：ingest 映射、available:false 占位、age_ms、gnss.get 请求；
 *   3. classifyGnss：干扰/欺骗/认证/RAIM/系统错误位/质量字段/stale 分类。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { isGnssIntegrityFrame, parseControlFrame } from '../src/lib/decode.ts';
import {
  classifyGnss,
  fomText,
  formatGnssErrors,
  GNSS_NO_REPORT_MS,
  GNSS_STALE_MS,
  gnssErrorNames,
  gnssState,
  ingestGnssFrame,
  isGnssReportOverdue,
  qualityText,
  requestGnssGet,
  setGnssAvailable,
  setGnssTransport
} from '../src/studio/gnssFeed.ts';

/** gcsd gnss_integrity_json 广播的实时帧（1 接收机，全部正常）。 */
const FRAME = {
  type: 'gnss.integrity',
  available: true,
  id: 3,
  jamming_state: 1,
  spoofing_state: 1,
  authentication_state: 3,
  raim_state: 2,
  system_errors: 0,
  raim_hfom: 145,
  raim_vfom: 287,
  corrections_quality: 9,
  system_status_summary: 8,
  gnss_signal_quality: 7,
  post_processing_quality: 6
};

/** classifyGnss 的纯状态夹具（与单例无关）。 */
function state(overrides = {}) {
  return {
    available: true,
    hasData: true,
    lastAt: 1_000_000,
    id: 3,
    jamming_state: 1,
    spoofing_state: 1,
    authentication_state: 3,
    raim_state: 2,
    system_errors: 0,
    raim_hfom: 145,
    raim_vfom: 287,
    corrections_quality: 9,
    system_status_summary: 8,
    gnss_signal_quality: 7,
    post_processing_quality: 6,
    ...overrides
  };
}
const NOW = 1_000_500;
const classify = (overrides) => classifyGnss(state(overrides), NOW);
const hasText = (c, needle) => c.alerts.some((a) => a.text.includes(needle));

// ------------------------------------------------------------------ decode

test('decode: gnss.integrity 实时帧保留全部原始数值并归一化 available:true', () => {
  const got = parseControlFrame(JSON.stringify(FRAME));
  assert.deepEqual(got, { ...FRAME });
  // age_ms（gnss.get 应答附带）保留为整数；无 age_ms 的广播帧不能凭空多出字段
  const aged = parseControlFrame(JSON.stringify({ ...FRAME, age_ms: 1234.9 }));
  assert.equal(aged.type, 'gnss.integrity');
  assert.equal(aged.age_ms, 1234);
  assert.equal('age_ms' in got, false);
});

test('decode: 未知/越界状态值按原始数值保留（由界面标成未定义，不静默降级为 UNKNOWN）', () => {
  const got = parseControlFrame(
    JSON.stringify({ ...FRAME, jamming_state: 9, spoofing_state: 4, corrections_quality: 255, raim_hfom: 65535 })
  );
  assert.equal(got.type, 'gnss.integrity');
  assert.equal(got.jamming_state, 9);
  assert.equal(got.spoofing_state, 4);
  assert.equal(got.corrections_quality, 255);
  assert.equal(got.raim_hfom, 65535);
});

test('decode: gnss.get 无数据占位帧 available:false 解析为合法帧（数值 0 占位）', () => {
  const got = parseControlFrame(JSON.stringify({ type: 'gnss.integrity', available: false }));
  assert.equal(got.type, 'gnss.integrity');
  assert.equal(got.available, false);
  assert.equal(got.id, 0);
  assert.equal(got.jamming_state, 0);
  assert.equal(got.system_errors, 0);
});

test('decode: 守卫拒绝缺字段/类型错/越界/非整数的实时帧，整帧降为 unknown', () => {
  assert.equal(isGnssIntegrityFrame(FRAME), true);
  const bads = [
    { ...FRAME, jamming_state: '1' },
    { ...FRAME, jamming_state: 1.5 },
    { ...FRAME, jamming_state: -1 },
    { ...FRAME, jamming_state: 256 },
    { ...FRAME, raim_hfom: 65536 },
    { ...FRAME, raim_vfom: -1 },
    { ...FRAME, system_errors: 2 ** 32 },
    { ...FRAME, system_errors: -1 },
    { ...FRAME, corrections_quality: NaN, id: 1 },
    { ...FRAME, age_ms: -1 },
    { ...FRAME, age_ms: '5' },
    { ...FRAME, available: 'yes' }
  ];
  for (const bad of bads) {
    assert.equal(isGnssIntegrityFrame(bad), false, JSON.stringify(bad));
    assert.equal(parseControlFrame(JSON.stringify(bad)).type, 'unknown');
  }
  for (const k of Object.keys(FRAME)) {
    if (k === 'type' || k === 'available') continue;
    const missing = { ...FRAME };
    delete missing[k];
    assert.equal(isGnssIntegrityFrame(missing), false, '缺字段应拒绝：' + k);
    assert.equal(parseControlFrame(JSON.stringify(missing)).type, 'unknown');
  }
  // 缺 available 的旧帧按实时帧处理；available:false 的占位帧无需数值字段
  const noAvail = { ...FRAME };
  delete noAvail.available;
  assert.equal(isGnssIntegrityFrame(noAvail), true);
  assert.equal(isGnssIntegrityFrame({ type: 'gnss.integrity', available: false }), true);
  assert.equal(isGnssIntegrityFrame(null), false);
  assert.equal(isGnssIntegrityFrame({ ...FRAME, type: 'gnss.other' }), false);
});

// ------------------------------------------------------------------ feed

test('gnssFeed: ingest 写入状态并记录接收时刻；其它类型/占位帧不覆盖', () => {
  setGnssAvailable(true);
  // 其它帧不消费
  assert.equal(ingestGnssFrame({ type: 'signing.status' }), false);
  // 占位帧：消费掉，但不改变 hasData
  assert.equal(ingestGnssFrame({ type: 'gnss.integrity', available: false }), true);
  assert.equal(gnssState.hasData, false);
  assert.equal(gnssState.lastAt, 0);

  const before = Date.now();
  assert.equal(ingestGnssFrame({ ...FRAME }), true);
  const after = Date.now();
  assert.equal(gnssState.hasData, true);
  assert.ok(gnssState.lastAt >= before && gnssState.lastAt <= after);
  for (const k of Object.keys(FRAME)) {
    if (k === 'type' || k === 'available') continue;
    assert.equal(gnssState[k], FRAME[k], k);
  }
  // 额外未知字段不进状态
  assert.equal(ingestGnssFrame({ ...FRAME, secret: 'x' }), true);
  assert.equal('secret' in gnssState, false);

  // 快照 age_ms：lastAt 回拨 age，不被当成刚收到的新数据
  const t0 = Date.now();
  assert.equal(ingestGnssFrame({ ...FRAME, id: 5, raim_state: 3, age_ms: 7_000 }), true);
  assert.equal(gnssState.id, 5);
  assert.equal(gnssState.raim_state, 3);
  assert.ok(gnssState.lastAt <= t0 - 7_000 && gnssState.lastAt >= t0 - 7_000 - 100);
  // 这个快照已经过期：灰度显示，不把旧 RAIM FAILED 当实时告警
  const c = classifyGnss(gnssState);
  assert.equal(c.level, 'muted');
  assert.equal(c.stale, true);

  // 占位应答（服务端明确说没有快照）：清空本地数据，旧 RAIM FAILED 不再冒充当前状态
  assert.equal(ingestGnssFrame({ type: 'gnss.integrity', available: false }), true);
  assert.equal(gnssState.hasData, false);
  assert.equal(gnssState.lastAt, 0);
  assert.equal(classifyGnss(gnssState).level, 'muted');
  // 恢复真实帧后重新有数据；非法帧只消费、不覆盖已有状态
  assert.equal(ingestGnssFrame({ ...FRAME, raim_state: 3 }), true);
  assert.equal(gnssState.hasData, true);
  assert.equal(gnssState.raim_state, 3);
  assert.equal(ingestGnssFrame({ ...FRAME, raim_state: 'bad' }), true);
  assert.equal(gnssState.raim_state, 3);
});

test('gnssFeed: requestGnssGet 走主 WS 发送 gnss.get，仅在已连接且有 transport 时', () => {
  setGnssAvailable(false);
  setGnssTransport(null);
  assert.equal(requestGnssGet(), false);
  setGnssAvailable(true);
  assert.equal(requestGnssGet(), false, '无 transport 时不发送');
  const sent = [];
  setGnssTransport((text) => {
    sent.push(text);
    return true;
  });
  assert.equal(requestGnssGet(), true);
  assert.deepEqual(
    sent.map((t) => JSON.parse(t)),
    [{ type: 'gnss.get' }]
  );
  setGnssAvailable(false);
  assert.equal(requestGnssGet(), false, '控制通道不可用时不发送');
  assert.equal(sent.length, 1);
  setGnssTransport(() => {
    throw new Error('boom');
  });
  setGnssAvailable(true);
  assert.equal(requestGnssGet(), false, 'transport 抛错按失败返回');
  setGnssTransport(null);
  setGnssAvailable(false);
});

// ------------------------------------------------------------------ classify

test('classify: 全部正常 → ok/正常；无数据/无通道 → muted/无数据', () => {
  const c = classify({});
  assert.equal(c.level, 'ok');
  assert.equal(c.label, '正常');
  assert.equal(c.stale, false);
  assert.deepEqual(c.alerts, []);
  assert.match(c.summary, /未报告干扰/);

  const noData = classifyGnss(state({ hasData: false, lastAt: 0 }), NOW);
  assert.equal(noData.level, 'muted');
  assert.equal(noData.label, '无数据');
  assert.equal(noData.stale, true);

  const offline = classifyGnss(state({ available: false }), NOW);
  assert.equal(offline.level, 'muted');
  assert.equal(offline.stale, true);
  assert.deepEqual(offline.alerts, []);
});

test('classify: stale 判定 —— 恰好 5000ms 仍新鲜，5001ms 起过期显示无数据', () => {
  const s = state();
  assert.equal(classifyGnss(s, s.lastAt + GNSS_STALE_MS).level, 'ok');
  assert.equal(classifyGnss(s, s.lastAt + GNSS_STALE_MS).stale, false);
  const stale = classifyGnss(s, s.lastAt + GNSS_STALE_MS + 1);
  assert.equal(stale.level, 'muted');
  assert.equal(stale.label, '无数据');
  assert.equal(stale.stale, true);
  assert.match(stale.summary, /已过期/);
  // 过期的真实告警（RAIM FAILED）不再作为实时告警展示
  const staleBad = classifyGnss(state({ raim_state: 3 }), s.lastAt + 6000);
  assert.equal(staleBad.level, 'muted');
  assert.deepEqual(staleBad.alerts, []);
  // 时钟回拨（now < lastAt）不算过期也不产生负年龄
  assert.equal(classifyGnss(s, s.lastAt - 1000).level, 'ok');
});

test('classify: 无上报超时判定 —— 10 秒阈值边界', () => {
  const s = state();
  assert.equal(isGnssReportOverdue(s, s.lastAt + GNSS_NO_REPORT_MS), false);
  assert.equal(isGnssReportOverdue(s, s.lastAt + GNSS_NO_REPORT_MS + 1), true);
  assert.equal(isGnssReportOverdue(state({ hasData: false, lastAt: 0 }), NOW), true);
  assert.equal(isGnssReportOverdue(state({ available: false }), NOW), true);
});

test('classify: 干扰 jamming_state 四态 + 未定义值', () => {
  assert.equal(classify({ jamming_state: 0 }).level, 'warn');
  assert.equal(hasText(classify({ jamming_state: 0 }), '未提供干扰'), true);
  assert.equal(classify({ jamming_state: 1 }).level, 'ok');
  const mit = classify({ jamming_state: 2 });
  assert.equal(mit.level, 'warn');
  assert.equal(mit.label, '注意');
  assert.equal(hasText(mit, '已缓解'), true);
  const det = classify({ jamming_state: 3 });
  assert.equal(det.level, 'bad');
  assert.equal(det.label, '警告');
  assert.equal(hasText(det, '检测到 GNSS 干扰'), true);
  assert.match(det.summary, /检测到 GNSS 干扰/);
  const undef = classify({ jamming_state: 9 });
  assert.equal(undef.level, 'warn');
  assert.equal(hasText(undef, '未定义值 9'), true);
  // 干扰正常、只有欺骗 UNKNOWN → 仍降为注意（UNKNOWN ≠ 未检测到）
  assert.equal(classify({ spoofing_state: 0 }).level, 'warn');
});

test('classify: 欺骗 spoofing_state 四态 + 未定义值；DETECTED 优先于 MITIGATED', () => {
  assert.equal(classify({ spoofing_state: 0 }).level, 'warn');
  assert.equal(hasText(classify({ spoofing_state: 0 }), '未提供欺骗'), true);
  assert.equal(classify({ spoofing_state: 1 }).level, 'ok');
  assert.equal(classify({ spoofing_state: 2 }).level, 'warn');
  assert.equal(hasText(classify({ spoofing_state: 2 }), '已缓解'), true);
  const det = classify({ spoofing_state: 3 });
  assert.equal(det.level, 'bad');
  assert.equal(hasText(det, '检测到 GNSS 欺骗'), true);
  assert.equal(classify({ spoofing_state: 7 }).level, 'warn');
  // 干扰与欺骗同时 DETECTED：警告 + 两条 bad
  assert.equal(classify({ jamming_state: 3, spoofing_state: 3 }).alerts.filter((a) => a.level === 'bad').length, 2);
  // 一个已缓解一个检测到：仍为 bad
  assert.equal(classify({ jamming_state: 2, spoofing_state: 3 }).level, 'bad');
});

test('classify: 认证 authentication_state 五态', () => {
  assert.equal(classify({ authentication_state: 0 }).level, 'ok');
  assert.equal(hasText(classify({ authentication_state: 0 }), '未提供信号认证'), true);
  const init = classify({ authentication_state: 1 });
  assert.equal(init.level, 'warn');
  assert.equal(hasText(init, '初始化中'), true);
  const err = classify({ authentication_state: 2 });
  assert.equal(err.level, 'bad');
  assert.equal(hasText(err, '信号认证错误'), true);
  assert.equal(classify({ authentication_state: 3 }).level, 'ok');
  const dis = classify({ authentication_state: 4 });
  assert.equal(dis.level, 'warn');
  assert.equal(hasText(dis, '认证已禁用'), true);
  assert.equal(classify({ authentication_state: 8 }).level, 'warn');
});

test('classify: RAIM 四态 + HFOM/VFOM 哨兵', () => {
  assert.equal(classify({ raim_state: 0 }).level, 'warn');
  assert.equal(hasText(classify({ raim_state: 0 }), '未提供 RAIM'), true);
  const dis = classify({ raim_state: 1 });
  assert.equal(dis.level, 'warn');
  assert.equal(hasText(dis, 'RAIM 已禁用'), true);
  assert.equal(classify({ raim_state: 2 }).level, 'ok');
  const fail = classify({ raim_state: 3 });
  assert.equal(fail.level, 'bad');
  assert.equal(fail.label, '警告');
  assert.equal(hasText(fail, 'RAIM 完好性检查失败'), true);
  assert.equal(classify({ raim_state: 6 }).level, 'warn');
  // 65535 = 不可用：info 说明，不改变级别
  for (const overrides of [{ raim_hfom: 65535 }, { raim_vfom: 65535 }, { raim_hfom: 65535, raim_vfom: 65535 }]) {
    const c = classify(overrides);
    assert.equal(c.level, 'ok');
    assert.ok(c.alerts.some((a) => a.level === 'info' && /HFOM|VFOM/.test(a.text)));
  }
  // HFOM/VFOM 只展示，不设告警阈值（0 与很大但非哨兵的值都不产生告警）
  assert.equal(classify({ raim_hfom: 0, raim_vfom: 65000 }).level, 'ok');
  assert.equal(classify({ raim_hfom: 65535, raim_state: 3 }).level, 'bad');
});

test('classify: system_errors bitmask 分类与位名展开', () => {
  assert.equal(classify({ system_errors: 0 }).level, 'ok');
  const one = classify({ system_errors: 8 });
  assert.equal(one.level, 'bad');
  assert.equal(one.label, '警告');
  assert.ok(hasText(one, '天线异常'), '应展开位名');
  assert.ok(hasText(one, '0x00000008'));
  const both = classify({ system_errors: 8 | 32 });
  assert.ok(hasText(both, '天线异常、CPU 过载'));
  // 未知高位不丢失：保留十六进制并单列
  const unknown = classify({ system_errors: 0x80000001 });
  assert.equal(unknown.level, 'bad');
  assert.ok(hasText(unknown, '改正数输入异常'));
  assert.ok(hasText(unknown, '未定义错误位 0x80000000'));
  assert.deepEqual(gnssErrorNames(1 | 2 | 4 | 8 | 16 | 32 | 64), [
    '改正数输入异常',
    '配置错误',
    '接收机软件异常',
    '天线异常',
    '事件处理拥塞',
    'CPU 过载',
    '输出拥塞'
  ]);
  assert.deepEqual(gnssErrorNames(0), []);
  assert.equal(formatGnssErrors(0), '');
  assert.equal(formatGnssErrors(1), '0x00000001（改正数输入异常）');
  assert.equal(formatGnssErrors(8 | 32), '0x00000028（天线异常、CPU 过载）');
  // 负/越界输入按 u32 位模式解释，不抛异常
  assert.equal(formatGnssErrors(-1 >>> 0).startsWith('0xFFFFFFFF'), true);
});

test('classify: 质量字段 255 显示不可用；0..10 原值；越界值告警', () => {
  const keys = ['corrections_quality', 'system_status_summary', 'gnss_signal_quality', 'post_processing_quality'];
  for (const key of keys) {
    const unavailable = classify({ [key]: 255 });
    assert.equal(unavailable.level, 'ok', key + ' 255 不应告警');
    assert.ok(
      unavailable.alerts.some((a) => a.level === 'info' && a.text.includes('不可用')),
      key + ' 应给出不可用说明'
    );
    const out = classify({ [key]: 11 });
    assert.equal(out.level, 'warn', key + ' 超出 0..10 应告警');
    assert.ok(hasText(out, '超出定义范围'));
    // 0 与 10 是定义内值：不臆造好坏阈值
    assert.equal(classify({ [key]: 0 }).level, 'ok');
    assert.equal(classify({ [key]: 10 }).level, 'ok');
  }
  assert.equal(qualityText(255), '不可用');
  assert.equal(qualityText(0), '0 / 10');
  assert.equal(qualityText(10), '10 / 10');
  assert.equal(qualityText(11), '未知值（11）');
  assert.equal(fomText(65535), '不可用');
  assert.equal(fomText(145), '1.45 m');
  assert.equal(fomText(0), '0.00 m');
});

test('classify: 严重度聚合 —— bad > warn > ok；info 不升级总体级别', () => {
  // 只有 info（认证 UNKNOWN + 质量不可用）→ ok
  const infoOnly = classify({ authentication_state: 0, corrections_quality: 255 });
  assert.equal(infoOnly.level, 'ok');
  assert.ok(infoOnly.alerts.length >= 2);
  assert.ok(infoOnly.alerts.every((a) => a.level === 'info'));
  // warn 存在时 bad 仍胜出
  const badWins = classify({ authentication_state: 4, raim_state: 3 });
  assert.equal(badWins.level, 'bad');
  assert.match(badWins.summary, /RAIM/);
  // 多项 warn 摘要全部列出
  const warns = classify({ jamming_state: 2, authentication_state: 4 });
  assert.equal(warns.level, 'warn');
  assert.ok(warns.summary.includes('干扰') && warns.summary.includes('认证'));
  // 全部 UNKNOWN 但字段合法、无系统错误：至少是 warn（注意），不能显示“正常”
  const allUnknown = classify({ jamming_state: 0, spoofing_state: 0, authentication_state: 0, raim_state: 0 });
  assert.equal(allUnknown.level, 'warn');
  assert.equal(allUnknown.label, '注意');
  assert.match(allUnknown.summary, /未提供完整/);
});

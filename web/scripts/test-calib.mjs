/**
 * calibProtocol.ts 的单元测试（node --test，直接吃 .ts）。
 *
 * 这个文件是**飞控协议层**而不是界面层：它把 STATUSTEXT 的 [cal] 文本、
 * 42429 的面编号、磁罗盘的位掩码翻成「现在该摆哪一面、玩家做得对不对」。
 * 之前它一行测试都没有，而它的错误模式是「界面停在第 1 面、没有任何提示」——
 * 靠手点真机才能发现。这里把每个分支钉住。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  APM_ORDER,
  SIDE_ORDER,
  ACCELCAL_POS,
  ACCELCAL_POS_SUCCESS,
  ACCELCAL_POS_FAILED,
  PX4_CAL_VERSION,
  parseCalText,
  sideFromAccelcalPos,
  suggestNext,
  magSidesFromMask,
  wrap180,
  deviation,
  READY_DEG
} from '../src/lib/calibProtocol.ts';

test('parseCalText：PX4 standard 三条基本事件', () => {
  assert.deepEqual(parseCalText('[cal] calibration started: 2 accel'), {
    kind: 'started',
    calType: 'accel',
    version: 2,
    supported: true
  });
  assert.deepEqual(parseCalText('[cal] calibration done: accel'), { kind: 'done', calType: 'accel' });
  assert.deepEqual(parseCalText('[cal] calibration cancelled'), { kind: 'cancelled' });
});

test('parseCalText：版本不是 2 时标记为不支持（而不是当成支持）', () => {
  const e = parseCalText('[cal] calibration started: 1 gyro');
  assert.equal(e.kind, 'started');
  assert.equal(e.version, 1);
  assert.equal(e.supported, PX4_CAL_VERSION === 1, '只有版本恰好等于支持版本才算 supported');
});

test('parseCalText：failed 带原因', () => {
  assert.deepEqual(parseCalText('[cal] calibration failed: motion during calibration'), {
    kind: 'failed',
    reason: 'motion during calibration'
  });
});

test('parseCalText：大小写不敏感', () => {
  assert.equal(parseCalText('[CAL] Calibration Done: MAG').kind, 'done');
});

test('parseCalText：尖括号转义（MAVLink 会把 <> 写成 &lt; &gt;）', () => {
  assert.deepEqual(parseCalText('[cal] progress &lt;42&gt;'), { kind: 'progress', percent: 42 });
  assert.deepEqual(parseCalText('[cal] progress <120>'), { kind: 'progress', percent: 100 });
  assert.deepEqual(parseCalText('[cal] progress <abc>'), { kind: 'none' });
});

test('parseCalText：六面词表 down=水平 / up=倒扣 / front=机头 / back=机尾', () => {
  assert.deepEqual(parseCalText('[cal] down orientation detected'), {
    kind: 'side-begin',
    side: 'level'
  });
  assert.deepEqual(parseCalText('[cal] front orientation detected'), {
    kind: 'side-begin',
    side: 'nose'
  });
  assert.deepEqual(parseCalText('[cal] left side done, rotate to a different side'), {
    kind: 'side-done',
    side: 'left'
  });
  assert.deepEqual(parseCalText('[cal] up side already completed'), {
    kind: 'side-dup',
    side: 'flipped'
  });
});

test('parseCalText：不是 [cal] 前缀的一律 detail（飞控失败的副作用文本）', () => {
  assert.deepEqual(parseCalText('motion during calibration'), {
    kind: 'detail',
    text: 'motion during calibration'
  });
  assert.deepEqual(parseCalText('   '), { kind: 'detail', text: '' });
});

test('sideFromAccelcalPos：1..6 对应六面，收尾值是 null 不是面', () => {
  for (const side of SIDE_ORDER) {
    assert.equal(sideFromAccelcalPos(ACCELCAL_POS[side]), side);
  }
  assert.equal(sideFromAccelcalPos(ACCELCAL_POS_SUCCESS), null);
  assert.equal(sideFromAccelcalPos(ACCELCAL_POS_FAILED), null);
  assert.equal(sideFromAccelcalPos(0), null);
});

test('APM_ORDER 与 ACCELCAL_POS 编号一致：飞控按 1..6 推进', () => {
  // 飞控发的面编号就是它要你摆的顺序，所以两者错位会让界面每次都说「还差一面」
  APM_ORDER.forEach((side, i) => {
    assert.equal(ACCELCAL_POS[side], i + 1, side + ' 的编号应当是 ' + (i + 1));
  });
});

test('wrap180 边界', () => {
  assert.equal(wrap180(0), 0);
  assert.equal(wrap180(180), -180);
  assert.equal(wrap180(-180), -180);
  assert.equal(wrap180(270), -90);
  assert.equal(wrap180(-270), 90);
  assert.ok(Math.abs(wrap180(540)) <= 180);
});

test('deviation：到位判 0，180 度面正负等价', () => {
  assert.equal(deviation('level', 0, 0), 0);
  assert.ok(deviation('left', -90, 0) < 1e-9);
  assert.ok(deviation('left', 90, 0) > 170, '左倾和右倾不能同时判到位');
  // 倒扣：roll=+180 与 -180 是同一姿态
  assert.ok(deviation('flipped', 180, 0) < 1e-9);
  assert.ok(deviation('flipped', -180, 0) < 1e-9);
});

test('deviation：容差 READY_DEG 之内算到位', () => {
  assert.ok(deviation('level', READY_DEG - 1, 0) < READY_DEG);
  assert.ok(deviation('level', READY_DEG + 1, 0) > READY_DEG);
});

test('suggestNext：空进度先水平，摆完水平优先相邻 90 度面，倒扣最后', () => {
  assert.equal(suggestNext(null, []), 'level');
  assert.equal(suggestNext('level', ['level']), 'nose');
  const last = suggestNext('tail', ['level', 'nose', 'left', 'tail']);
  assert.equal(last, 'right', '只剩 right / flipped 时优先相邻的 right');
  assert.equal(suggestNext('level', SIDE_ORDER.slice(0, 5)), 'flipped');
  assert.equal(suggestNext('level', SIDE_ORDER), null);
});

test('magSidesFromMask：位映射与 0/未知回落', () => {
  assert.deepEqual(magSidesFromMask(1), ['tail']);
  assert.deepEqual(magSidesFromMask(1 | 8), ['tail', 'right']);
  assert.deepEqual(magSidesFromMask(0), SIDE_ORDER, 'mask=0 表示六面全要');
  assert.deepEqual(magSidesFromMask(Number.NaN), SIDE_ORDER);
});

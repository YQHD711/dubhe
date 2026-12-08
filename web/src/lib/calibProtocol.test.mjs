/**
 * calibProtocol.ts 单测：**校准命令的参数位是这一轮修复的核心**，必须钉住。
 *
 * 跑法：node src/lib/calibProtocol.test.mjs
 * （Node 22.6+ 内置类型剥离，本文件只用可擦除语法的 .ts）
 *
 * 为什么这些断言值得写：参数位写错**不会有任何报错**。飞控会欢快地
 * 执行另一件事——比如把「罗盘校准」当成 ESC 电调校准让电机转起来——
 * 而地面站显示的是「命令已接受」。
 */

import assert from 'node:assert/strict';

import {
  ACCELCAL_POS,
  ACCELCAL_POS_FAILED,
  ACCELCAL_POS_SUCCESS,
  cancelParams,
  deviation,
  magSidesFromMask,
  parseCalText,
  preflightParams,
  sideFromAccelcalPos,
  startMagCalParams
} from './calibProtocol.ts';

// ---------------------------------------------------------------------------
// 命令参数位（QGC Vehicle::startCalibration 的原样）
// ---------------------------------------------------------------------------

assert.deepEqual(preflightParams('gyro'), { param1: 1 }, '陀螺 = param1');
assert.deepEqual(preflightParams('mag'), { param2: 1 }, 'PX4 罗盘 = param2');
assert.deepEqual(preflightParams('accel6'), { param5: 1 }, '六面加速度计 = param5=1');
assert.deepEqual(preflightParams('level'), { param5: 2 }, '水平 = param5=2（不是 param6）');
assert.deepEqual(preflightParams('accelSimple'), { param5: 4 }, 'APM 简单加速度计 = param5=4');
assert.deepEqual(preflightParams('baro'), { param3: 1 }, '气压 = param3');
assert.deepEqual(preflightParams('airspeed'), { param6: 2 }, 'PX4 空速 = param6=2');

// 取消必须是全 0：PX4 只认这个
assert.deepEqual(cancelParams(), {
  param1: 0,
  param2: 0,
  param3: 0,
  param4: 0,
  param5: 0,
  param6: 0,
  param7: 0
});

// 没有一条命令允许 param7=1（ESC 电调校准）
for (const kind of ['gyro', 'mag', 'accel6', 'accelSimple', 'level', 'baro', 'airspeed']) {
  assert.notEqual(preflightParams(kind).param7, 1, kind + ' 不许发 param7=1（ESC 校准）');
}

assert.deepEqual(startMagCalParams(1), { param1: 1, param2: 0, param3: 1, param4: 0, param5: 0 });
assert.deepEqual(startMagCalParams(3), { param1: 3, param2: 0, param3: 1, param4: 0, param5: 0 });

// ---------------------------------------------------------------------------
// ArduPilot 的面编号
// ---------------------------------------------------------------------------

assert.equal(ACCELCAL_POS.level, 1);
assert.equal(ACCELCAL_POS.left, 2);
assert.equal(ACCELCAL_POS.right, 3);
assert.equal(ACCELCAL_POS.nose, 4);
assert.equal(ACCELCAL_POS.tail, 5);
assert.equal(ACCELCAL_POS.flipped, 6);
assert.equal(ACCELCAL_POS_SUCCESS, 16777215);
assert.equal(ACCELCAL_POS_FAILED, 16777216);

assert.equal(sideFromAccelcalPos(1), 'level');
assert.equal(sideFromAccelcalPos(5), 'tail', '5 NOSEUP 是机尾朝下');
assert.equal(sideFromAccelcalPos(6), 'flipped');
assert.equal(sideFromAccelcalPos(ACCELCAL_POS_SUCCESS), null, '收尾标记不是面');
assert.equal(sideFromAccelcalPos(0), null);

// ---------------------------------------------------------------------------
// PX4 的 [cal] 日志
// ---------------------------------------------------------------------------

assert.deepEqual(parseCalText('[cal] calibration started: 2 accel'), {
  kind: 'started',
  calType: 'accel',
  version: 2,
  supported: true
});
assert.equal(parseCalText('[cal] calibration started: 1 accel').supported, false, '版本 1 不支持可视化');

assert.deepEqual(parseCalText('[cal] down orientation detected'), { kind: 'side-begin', side: 'level' });
assert.deepEqual(parseCalText('[cal] up orientation detected'), { kind: 'side-begin', side: 'flipped' });
assert.deepEqual(parseCalText('[cal] front orientation detected'), { kind: 'side-begin', side: 'nose' });
assert.deepEqual(parseCalText('[cal] left side done, rotate to a different side'), {
  kind: 'side-done',
  side: 'left'
});
assert.deepEqual(parseCalText('[cal] back side already completed'), { kind: 'side-dup', side: 'tail' });

assert.deepEqual(parseCalText('[cal] progress <42>'), { kind: 'progress', percent: 42 });
assert.deepEqual(parseCalText('[cal] progress 7'), { kind: 'progress', percent: 7 }, '不带尖括号也认');
assert.deepEqual(parseCalText('[cal] progress &lt;55&gt;'), { kind: 'progress', percent: 55 }, 'MAVLink 转义');

// 结束语是 done，不是 successful —— 这条以前判错，整个引导永远不会结束
assert.deepEqual(parseCalText('[cal] calibration done: accel'), { kind: 'done', calType: 'accel' });
assert.deepEqual(parseCalText('[cal] calibration done: mag'), { kind: 'done', calType: 'mag' });
assert.deepEqual(parseCalText('[cal] calibration cancelled'), { kind: 'cancelled' });
assert.deepEqual(parseCalText('[cal] calibration failed: timeout'), { kind: 'failed', reason: 'timeout' });
assert.deepEqual(parseCalText('motion during calibration'), {
  kind: 'detail',
  text: 'motion during calibration'
});
assert.equal(parseCalText('[cal] something else entirely').kind, 'none');

// ---------------------------------------------------------------------------
// 姿态偏差
// ---------------------------------------------------------------------------

assert.equal(deviation('level', 0, 0), 0);
assert.ok(deviation('level', 3, -4) <= 5, '5 度以内算到位');
assert.ok(deviation('left', 90, 0) > 90, '右倾不能当成左倾到位');
assert.ok(deviation('right', 90, 0) < 1, '右倾 90 就是右侧朝下');
assert.ok(deviation('flipped', -180, 0) < 1, '倒扣：+180 与 -180 同一姿态');
assert.ok(deviation('flipped', 180, 0) < 1);
assert.ok(deviation('nose', 0, -90) < 1, '机头朝下 = pitch -90');
assert.ok(deviation('tail', 0, 90) < 1, '机尾朝下 = pitch +90');

console.log('calibProtocol: all assertions passed');

// ---------------------------------------------------------------------------
// PX4 罗盘的 SENS_MAG_SIDES 位掩码（QGC 的位定义，最容易抄错的地方）
// ---------------------------------------------------------------------------

// 0x3F = 六面全要；返回顺序照 MAG_SIDE_BITS
assert.deepEqual(magSidesFromMask(0x3f), ['tail', 'nose', 'left', 'right', 'flipped', 'level']);
assert.deepEqual(magSidesFromMask(1), ['tail'], 'bit0 = tail down');
assert.deepEqual(magSidesFromMask(2), ['nose'], 'bit1 = nose down');
assert.deepEqual(magSidesFromMask(4), ['left'], 'bit2 = left');
assert.deepEqual(magSidesFromMask(8), ['right'], 'bit3 = right');
assert.deepEqual(magSidesFromMask(16), ['flipped'], 'bit4 = upside down');
assert.deepEqual(magSidesFromMask(32), ['level'], 'bit5 = down（水平）');
// 关掉某一面（比如不好翻的倒扣）时，界面只能画剩下的
assert.deepEqual(magSidesFromMask(0x2f), ['tail', 'nose', 'left', 'right', 'level']);
// 参数没读到 / 值为 0：退回六面全要，而不是一面都不画
assert.equal(magSidesFromMask(0).length, 6);
assert.equal(magSidesFromMask(Number.NaN).length, 6);

console.log('calibProtocol: mag side mask assertions passed');

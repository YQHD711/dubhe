/**
 * airframe.ts 的单元测试（node --test，直接吃 .ts）。
 *
 * 为什么需要：这张表是**接线依据**。抄错一个角度或一个旋向，用户就会把桨装反。
 * 而它是从 ArduPilot 源码转录的 —— 转录错误不会报错，只会静静画错。
 * 所以把官方文档里能逐字核对的结论钉死在这里：
 *
 *   Quad X（ArduPilot 官方）：1 右前 CCW / 2 左后 CCW / 3 左前 CW / 4 右后 CW
 *   Quad +（APM2 官方接线图）：1 右 CCW / 2 左 CCW / 3 前 CW / 4 后 CW
 *
 * 另有两条**结构性质**，对表里所有机架成立：
 *   * 测试序号必须是 1..N 的一个排列（固件按序号找电机，缺号或重号会转错电机）
 *   * 同轴机架（Y6 / X8 / 十二轴）的成对电机必须落在同一个位置
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { airframeOf, stackOf } from '../src/lib/airframe.ts';

/** 位置断言：前/后/左/右按象限判断，容差避免浮点噪声 */
function where(m) {
  const front = m.x > 0.2 ? '前' : m.x < -0.2 ? '后' : '中';
  const right = m.y > 0.2 ? '右' : m.y < -0.2 ? '左' : '中';
  return front + right;
}

test('Quad X：位置、旋向、测试序号与官方一致', () => {
  const af = airframeOf(1, 1);
  assert.ok(af);
  assert.deepEqual(af.motors.map(where), ['前右', '后左', '前左', '后右']);
  assert.deepEqual(
    af.motors.map((m) => m.spin),
    ['CCW', 'CCW', 'CW', 'CW']
  );
  // 固件表：{45,CCW,1} {-135,CCW,3} {-45,CW,4} {135,CW,2}
  assert.deepEqual(
    af.motors.map((m) => m.testOrder),
    [1, 3, 4, 2]
  );
});

test('Quad X 的测试序号不等于电机号（这是 DO_MOTOR_TEST 的 param1）', () => {
  const af = airframeOf(1, 1);
  const byOrder = new Map(af.motors.map((m) => [m.testOrder, m.no]));
  // 序号 2 驱动的是电机 4，不是电机 2
  assert.equal(byOrder.get(2), 4);
  assert.equal(byOrder.get(3), 2);
  assert.equal(byOrder.get(4), 3);
});

test('Quad Plus：1 右 / 2 左 / 3 前 / 4 后，1、2 逆时针，3、4 顺时针', () => {
  const af = airframeOf(1, 0);
  assert.deepEqual(af.motors.map(where), ['中右', '中左', '前中', '后中']);
  assert.deepEqual(
    af.motors.map((m) => m.spin),
    ['CCW', 'CCW', 'CW', 'CW']
  );
});

test('Quad H：几何同 X，旋向全部相反', () => {
  const x = airframeOf(1, 1);
  const h = airframeOf(1, 3);
  assert.deepEqual(h.motors.map(where), x.motors.map(where));
  assert.deepEqual(
    h.motors.map((m) => m.spin),
    ['CW', 'CW', 'CCW', 'CCW']
  );
});

test('V 尾：前两个电机不参与偏航差动（旋向未定义）', () => {
  const af = airframeOf(1, 4);
  assert.equal(af.motors[0].spin, 'NONE');
  assert.equal(af.motors[2].spin, 'NONE');
  assert.equal(af.motors[1].spin, 'CW');
  assert.equal(af.motors[3].spin, 'CCW');
});

test('没有权威数据的机架必须返回 null，绝不凭空画图', () => {
  assert.equal(airframeOf(null, null), null);
  assert.equal(airframeOf(0, 0), null); // Undefined
  assert.equal(airframeOf(7, 0), null); // 三轴（舵机偏航，矩阵表里没有）
  assert.equal(airframeOf(15, 0), null); // 脚本矩阵
  assert.equal(airframeOf(1, 99), null); // 不存在的帧类型
});

test('表里每个机架的测试序号都是 1..N 的排列', () => {
  const classes = [1, 2, 3, 4, 5, 12, 14];
  const types = [0, 1, 2, 3, 4, 5, 6, 10, 11, 12, 13, 14, 15, 18, 19];
  let checked = 0;
  for (const c of classes) {
    for (const t of types) {
      const af = airframeOf(c, t);
      if (af === null) continue;
      checked++;
      const n = af.motors.length;
      const orders = af.motors.map((m) => m.testOrder).sort((a, b) => a - b);
      assert.deepEqual(
        orders,
        Array.from({ length: n }, (_, i) => i + 1),
        `机架 ${c}/${t} 的测试序号不是 1..${n} 的排列：${orders.join(',')}`
      );
      // 电机号也必须是 1..N
      assert.deepEqual(
        af.motors.map((m) => m.no),
        Array.from({ length: n }, (_, i) => i + 1)
      );
    }
  }
  // 精确钉住数量：四轴 12 + 六轴 5 + 八轴 7 + X8 7 + Y6 3 + 十二轴 2 + 十轴 3 = 39。
  // 少一个说明表被截断了，多一个说明凭空加了一行。
  assert.equal(checked, 39, `覆盖到 ${checked} 个机架，应为 39`);
});

test('同轴机架：成对电机落在同一位置', () => {
  // Y6B：三根臂，每根上下各一个
  const y6 = airframeOf(5, 10);
  const stack = stackOf(y6.motors);
  assert.equal(stack.get(1).size, 2);
  assert.equal(stack.get(2).size, 2);
  assert.equal(stack.get(1).index, 0);
  assert.equal(stack.get(2).index, 1);
  assert.equal(y6.motors[0].x, y6.motors[1].x);
  assert.equal(y6.motors[0].y, y6.motors[1].y);

  // X8：四根臂，每根上下各一个
  const x8 = airframeOf(4, 1);
  const s8 = stackOf(x8.motors);
  assert.equal(new Set([...s8.values()].map((v) => v.size)).size, 1);
  assert.equal([...s8.values()][0].size, 2);

  // 四轴不共轴：每个电机自成一组
  const q = airframeOf(1, 1);
  for (const v of stackOf(q.motors).values()) assert.equal(v.size, 1);
});

test('十轴的 CW_X 与 X 共用同一张表（固件里是同一个 case）', () => {
  const x = airframeOf(14, 1);
  const cw = airframeOf(14, 14);
  assert.deepEqual(cw.motors, x.motors);
});

// ---------------------------------------------------------------------------
// PX4：几何与旋向来自飞控参数，不是内置表
// ---------------------------------------------------------------------------

import { px4AirframeOf } from '../src/lib/airframe.ts';
import { PX4_AIRFRAMES } from '../src/lib/px4Airframes.generated.ts';

/** 造一个参数表读取器 */
function getter(params) {
  return (name) => (name in params ? params[name] : null);
}

test('PX4：位置/编号/旋向与官方 Quadrotor x 一致（真机 4001 的实测值）', () => {
  //
  // **这组数字不是编的**：COM14 上那台 `SYS_AUTOSTART=4001` 的真机，
  // 用 params.list 读回来的 CA_ROTOR0..3_PX/PY/KM 原值。
  //
  // 以前这条测试用的是「PX=1 / PY=-1」这种便于自圆其说的对称值，
  // 于是它和错误实现互相印证、一路绿着 —— 而真机画出来是文档图的镜像
  // （用户报障「机架对不上」）。教训：**夹具要用现场数据**，
  // 自己构造的夹具只能验证"代码和它自己的想法一致"。
  const af = px4AirframeOf(
    getter({
      CA_ROTOR_COUNT: 4,
      CA_ROTOR0_PX: 0.15,
      CA_ROTOR0_PY: 0.15,
      CA_ROTOR0_AZ: -1,
      CA_ROTOR0_KM: 0.05,
      CA_ROTOR1_PX: -0.15,
      CA_ROTOR1_PY: -0.15,
      CA_ROTOR1_AZ: -1,
      CA_ROTOR1_KM: 0.05,
      CA_ROTOR2_PX: 0.15,
      CA_ROTOR2_PY: -0.15,
      CA_ROTOR2_AZ: -1,
      CA_ROTOR2_KM: -0.05,
      CA_ROTOR3_PX: -0.15,
      CA_ROTOR3_PY: 0.15,
      CA_ROTOR3_AZ: -1,
      CA_ROTOR3_KM: -0.05
    })
  );
  assert.ok(af);
  // PX4 文档（Quadrotor x / 4001）：1 前右 CCW、2 后左 CCW、3 前左 CW、4 后右 CW
  assert.deepEqual(af.motors.map(where), ['前右', '后左', '前左', '后右']);
  assert.deepEqual(
    af.motors.map((m) => m.spin),
    ['CCW', 'CCW', 'CW', 'CW']
  );
  // PX4 没有单独的测试顺序表：DO_MOTOR_TEST 的序号 = 旋翼序号
  assert.deepEqual(
    af.motors.map((m) => m.testOrder),
    [1, 2, 3, 4]
  );
  // 归一化后落在单位圆内
  for (const m of af.motors) assert.ok(Math.hypot(m.x, m.y) <= 1.0001);

  // 交叉验证：两套固件的 Quad X 是**同一个机架**，物理布局必须一致
  // （差别只在编号与测试序：ArduPilot 的测试序是 1,3,4,2）。这条断言是这次 bug 的边界条件。
  const ap = airframeOf(1, 1);
  assert.deepEqual(af.motors.map(where), ap.motors.map(where));
});

test('PX4：倾转旋翼（推力轴不竖直）不画俯视图', () => {
  const af = px4AirframeOf(
    getter({
      CA_ROTOR_COUNT: 2,
      CA_ROTOR0_PX: 1,
      CA_ROTOR0_PY: 0,
      CA_ROTOR0_AZ: -1,
      CA_ROTOR0_KM: 1,
      CA_ROTOR1_PX: 1,
      CA_ROTOR1_PY: 0,
      CA_ROTOR1_AZ: 0.1,
      CA_ROTOR1_KM: 1
    })
  );
  assert.equal(af, null);
});

test('PX4：参数缺失时返回 null，而不是猜', () => {
  assert.equal(px4AirframeOf(getter({})), null);
  assert.equal(px4AirframeOf(getter({ CA_ROTOR_COUNT: 0 })), null);
  // 有数量但没有位置
  assert.equal(px4AirframeOf(getter({ CA_ROTOR_COUNT: 4 })), null);
});

test('PX4 机架身份表：与 QGC 同源，覆盖常见机架', () => {
  assert.ok(Object.keys(PX4_AIRFRAMES).length >= 40);
  assert.equal(PX4_AIRFRAMES[4001].name, 'Generic Quadcopter');
  assert.equal(PX4_AIRFRAMES[4001].type, 'Quadrotor x');
  assert.equal(PX4_AIRFRAMES[6001].type, 'Hexarotor x');
});

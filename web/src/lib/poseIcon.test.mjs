/**
 * poseIcon.ts 单测：六面校准的姿态图必须**六个面互不相同**、且都"贴着地面"。
 *
 * 跑法： node --test src/lib/poseIcon.test.mjs
 *
 * 这些断言针对的是用户报障「图标提示容易让人误解」的两类具体毛病：
 *   1. 某两个姿态画出来一模一样（水平 vs 机尾朝下、机头朝下 vs 机尾朝下）；
 *   2. 图在空中飘着，看不出哪一面贴地。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { poseGeometry } from './poseIcon.ts';

/** 六个面在 calibProtocol.SIDE_TARGET 里的目标姿态 */
const POSES = {
  level: [0, 0],
  left: [-90, 0],
  right: [90, 0],
  nose: [0, -90],
  tail: [0, 90],
  flipped: [180, 0]
};

/** 图元指纹：几何 + 颜色，用来判断两张图是不是"长得一样" */
function fingerprint(roll, pitch) {
  const g = poseGeometry(roll, pitch);
  return g.items
    .map((it) => [it.kind, it.points ?? '', it.cx ?? '', it.cy ?? '', it.fill ?? '', it.stroke ?? ''].join('|'))
    .join(';');
}

test('六个姿态两两不同 —— 用户能靠图形分辨「摆哪一面」', () => {
  const seen = new Map();
  for (const [name, [roll, pitch]] of Object.entries(POSES)) {
    const fp = fingerprint(roll, pitch);
    assert.ok(!seen.has(fp), `${name} 与 ${seen.get(fp)} 画出来是一样的`);
    seen.set(fp, name);
  }
  assert.equal(seen.size, 6);
});

test('每个姿态都有多边形，「水平」和「倒扣」靠机顶/机腹区分', () => {
  for (const [name, [roll, pitch]] of Object.entries(POSES)) {
    const g = poseGeometry(roll, pitch);
    const polys = g.items.filter((it) => it.kind === 'poly');
    assert.ok(polys.length >= 3, `${name} 只画出了 ${polys.length} 个面`);
    assert.ok(
      polys.every((p) => p.fill !== '#c59a2b' || p.points.split(' ').length === 4),
      `${name} 的机头面必须是四边形`
    );
  }
  // 水平：看得见机顶（亮绿 #35d07f）；倒扣：机顶朝地，只剩机腹（深石板灰 #33475a）
  const levelFills = poseGeometry(0, 0).items.map((it) => it.fill);
  const flippedFills = poseGeometry(180, 0).items.map((it) => it.fill);
  assert.ok(levelFills.includes('#35d07f'), '水平姿态应该看得见机顶');
  assert.ok(!flippedFills.includes('#35d07f'), '倒扣不该还看得见机顶');
  assert.ok(flippedFills.includes('#33475a'), '倒扣应该看见机腹');
});

test('图案落在 viewBox 内，且最低点贴着地面线', () => {
  for (const [name, [roll, pitch]] of Object.entries(POSES)) {
    const g = poseGeometry(roll, pitch);
    let minY = Infinity;
    let maxY = -Infinity;
    let minX = Infinity;
    let maxX = -Infinity;
    for (const it of g.items) {
      const pts = it.points
        ? it.points.split(' ').map((s) => s.split(',').map(Number))
        : it.kind === 'dot'
          ? [
              [it.cx - it.r, it.cy - it.r],
              [it.cx + it.r, it.cy + it.r]
            ]
          : [
              [it.x1, it.y1],
              [it.x2, it.y2]
            ];
      for (const [x, y] of pts) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }
    assert.ok(minX >= -50 && maxX <= 50 && minY >= -50, `${name} 画到框外了: x[${minX},${maxX}] y[${minY},${maxY}]`);
    // 地面线在 y = groundY，图案最低点应当就在附近（±3px）——"这个面贴地"才成立
    assert.ok(Math.abs(maxY - g.groundY) <= 3, `${name} 没有贴地：最低点 ${maxY.toFixed(1)}，地面线 ${g.groundY}`);
  }
});

test('机头/机尾朝向可辨：尾撑在「机头朝下」时朝上，在「机尾朝下」时戳到地面', () => {
  /** 尾撑末端的屏幕 y（尾撑从机身往后伸，末端就是机尾方向） */
  const boomY = (roll, pitch) => {
    const l = poseGeometry(roll, pitch).items.find((it) => it.kind === 'line');
    assert.ok(l, '找不到尾撑');
    return l.y2;
  };
  const g = poseGeometry(0, 0).groundY;
  // 机头朝下 → 机尾朝天（y 小）；机尾朝下 → 机尾贴地（y 接近地面线）
  assert.ok(boomY(0, -90) < g * 0.6, '机头朝下时尾撑应该朝上');
  assert.ok(boomY(0, 90) > g * 0.9, '机尾朝下时尾撑应该戳到地面');
});

test('高亮色会替换机头面颜色（不影响几何）', () => {
  const normal = poseGeometry(0, 0, '#c59a2b');
  const hot = poseGeometry(0, 0, '#ffb020');
  assert.equal(normal.items.length, hot.items.length);
  assert.ok(hot.items.some((it) => it.fill === '#ffb020'));
  assert.ok(!hot.items.some((it) => it.fill === '#c59a2b'));
});

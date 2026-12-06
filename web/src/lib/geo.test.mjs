/**
 * geo.ts 单测：坐标系换算必须能复现 T0-015 的实测数字。
 *
 * 跑法：  node src/lib/geo.test.mjs      （或 pnpm test:geo）
 * 为什么用 node 直跑 .mjs + import .ts：Node 22.6+ 内置类型剥离，Node 26 默认开启，
 * geo.ts 只用了可擦除语法（interface / 类型注解），不需要 tsx / vitest / jsdom。
 *
 * 对拍来源：scripts/geo/last-run.json（上一轮 provider 实测的原始输出）。
 * 对不上就是实现错了，不是"差不多就行"。
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  lonLatToWorldPx,
  worldPxToLonLat,
  lonLatToTile,
  worldPxToTile,
  wgs84ToGcj02,
  gcj02ToWgs84,
  deltaToMeters,
  distanceMeters,
  bearingDeg,
  wgs84ToProvider,
  providerToWgs84,
  outOfChina,
  TILE_SIZE
} from './geo.ts';

const here = dirname(fileURLToPath(import.meta.url));

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push(['PASS', name]);
  } catch (err) {
    results.push(['FAIL', name, err && err.message ? err.message : String(err)]);
  }
}

/** 浮点比较，带明确容差与单位 */
function near(actual, expected, tol, what) {
  assert.ok(Math.abs(actual - expected) <= tol, `${what}: 实测 ${actual} vs 期望 ${expected}（容差 ${tol}）`);
}

// 上一轮 provider 实测用的三个点（docs/PROVIDERS.md §2）
const BEIJING = { lat: 39.9087, lon: 116.3975 };
const WUHAN = { lat: 30.5928, lon: 114.3055 };
const ZURICH = { lat: 47.3977, lon: 8.5456 };

// ---------------------------------------------------------------------------
// 1) 偏移量对拍：必须复现 555.3 m / 585.8 m
// ---------------------------------------------------------------------------
check('北京 GCJ-02 偏移 = 555.3 m（东 533.1 / 北 155.2，方位 74°）', () => {
  const g = wgs84ToGcj02(BEIJING.lat, BEIJING.lon);
  const m = deltaToMeters(BEIJING.lat, g.dLat, g.dLon);
  near(m.distance, 555.3, 0.05, '北京偏移直线距离 m');
  near(m.east, 533.1, 0.05, '北京 东向 m');
  near(m.north, 155.2, 0.05, '北京 北向 m');
  near(bearingDeg(BEIJING, { lat: g.lat, lon: g.lon }), 74, 0.5, '北京 方位°');
  assert.equal(g.shifted, true);
});

check('武汉 GCJ-02 偏移 = 585.8 m（东 521.8 / 北 −266.4，方位 117°）', () => {
  const g = wgs84ToGcj02(WUHAN.lat, WUHAN.lon);
  const m = deltaToMeters(WUHAN.lat, g.dLat, g.dLon);
  near(m.distance, 585.8, 0.05, '武汉偏移直线距离 m');
  near(m.east, 521.8, 0.05, '武汉 东向 m');
  near(m.north, -266.4, 0.05, '武汉 北向 m');
  near(bearingDeg(WUHAN, { lat: g.lat, lon: g.lon }), 117, 0.5, '武汉 方位°');
});

check('境外（苏黎世）偏移 = 0，且不做任何数据修改', () => {
  const g = wgs84ToGcj02(ZURICH.lat, ZURICH.lon);
  assert.equal(g.shifted, false);
  assert.equal(g.lat, ZURICH.lat);
  assert.equal(g.lon, ZURICH.lon);
  assert.equal(outOfChina(ZURICH.lat, ZURICH.lon), true);
});

// ---------------------------------------------------------------------------
// 2) 与上一轮实测脚本直接对拍（读 last-run.json，不写死第二份数字）
// ---------------------------------------------------------------------------
const lastRunPath = resolve(here, '../../../scripts/geo/last-run.json');
const lastRun = JSON.parse(await readFile(lastRunPath, 'utf8'));

check('last-run.json 里三个点的偏移量与 geo.ts 一致', () => {
  const byId = Object.fromEntries(lastRun.gcj.map((r) => [r.point, r]));
  for (const [id, point] of [
    ['beijing', BEIJING],
    ['wuhan', WUHAN],
    ['zurich', ZURICH]
  ]) {
    const rec = byId[id];
    assert.ok(rec, 'last-run.json 缺少点 ' + id);
    const g = wgs84ToGcj02(point.lat, point.lon);
    const m = deltaToMeters(point.lat, g.dLat, g.dLon);
    near(m.distance, rec.meters.distance, 0.06, id + ' 距离与实测文件一致');
    near(m.east, rec.meters.east, 0.06, id + ' 东向一致');
    near(m.north, rec.meters.north, 0.06, id + ' 北向一致');
    near(g.lat, rec.gcj02.lat, 1e-9, id + ' GCJ 纬度一致');
    near(g.lon, rec.gcj02.lon, 1e-9, id + ' GCJ 经度一致');
  }
});

// ---------------------------------------------------------------------------
// 3) 反算（GCJ-02 → WGS84）误差 < 1 m
// ---------------------------------------------------------------------------
check('GCJ-02 → WGS84 迭代反算误差 < 1 m（北京/武汉/上海/拉萨）', () => {
  const pts = [BEIJING, WUHAN, { lat: 31.2304, lon: 121.4737 }, { lat: 29.6525, lon: 91.1409 }];
  for (const p of pts) {
    const g = wgs84ToGcj02(p.lat, p.lon);
    const back = gcj02ToWgs84(g.lat, g.lon);
    const err = distanceMeters(p, back);
    assert.ok(err < 1, `(${p.lat},${p.lon}) 反算误差 ${err.toFixed(3)} m，超过 1 m`);
  }
});

check('反算在边界附近也收敛（境外点原样返回）', () => {
  const z = gcj02ToWgs84(ZURICH.lat, ZURICH.lon);
  assert.equal(z.lat, ZURICH.lat);
  assert.equal(z.lon, ZURICH.lon);
});

// ---------------------------------------------------------------------------
// 4) Web Mercator 往返与瓦片编号
// ---------------------------------------------------------------------------
check('Web Mercator 往返误差 < 1e-9°', () => {
  for (const z of [3, 10, 15, 18]) {
    for (const p of [BEIJING, WUHAN, ZURICH]) {
      const w = lonLatToWorldPx(p.lat, p.lon, z);
      const back = worldPxToLonLat(w.x, w.y, z);
      near(back.lat, p.lat, 1e-9, 'lat 往返');
      near(back.lon, p.lon, 1e-9, 'lon 往返');
    }
  }
});

check('北京 z=15 落在瓦片 15/26978/12416（与 scripts/geo 的实测一致）', () => {
  const t = lonLatToTile(BEIJING.lat, BEIJING.lon, 15);
  assert.deepEqual({ z: t.z, x: t.x, y: t.y }, { z: 15, x: 26978, y: 12416 });
  assert.ok(t.px >= 0 && t.px < TILE_SIZE, '瓦片内像素 x 越界');
  assert.ok(t.py >= 0 && t.py < TILE_SIZE, '瓦片内像素 y 越界');
});

check('GCJ-02 投影后的像素偏移 = 实测的 +145.5, −42.6 px（z=15 北京）', () => {
  const w = lonLatToWorldPx(BEIJING.lat, BEIJING.lon, 15);
  const g = wgs84ToGcj02(BEIJING.lat, BEIJING.lon);
  const wg = lonLatToWorldPx(g.lat, g.lon, 15);
  near(wg.x - w.x, 145.5, 0.15, '北京 z=15 像素偏移 dx');
  near(wg.y - w.y, -42.6, 0.15, '北京 z=15 像素偏移 dy');
});

check('偏移量随 z 线性放大（z=15 → z=16 正好两倍）', () => {
  const at = (z) => {
    const g = wgs84ToGcj02(BEIJING.lat, BEIJING.lon);
    const w = lonLatToWorldPx(BEIJING.lat, BEIJING.lon, z);
    const wg = lonLatToWorldPx(g.lat, g.lon, z);
    return wg.x - w.x;
  };
  near(at(16), at(15) * 2, 0.2, 'z=16 应是 z=15 的两倍');
});

check('渲染层同一条链路：z=16 下 WGS84 与 GCJ-02 图源相差 291/85 世界像素', () => {
  // 这就是 map.ts 每帧做的事：wgs84ToProvider → lonLatToWorldPx。
  // 两个 provider 画同一个飞机位置时，屏幕坐标差这么多（dpr=2 时再除以 2 得 CSS 像素）。
  const at = (crs) => {
    const p = wgs84ToProvider(BEIJING.lat, BEIJING.lon, crs);
    return lonLatToWorldPx(p.lat, p.lon, 16);
  };
  const osm = at('WGS84');
  const amap = at('GCJ-02');
  near(amap.x - osm.x, 291.0, 0.4, 'z=16 dx');
  near(amap.y - osm.y, -85.3, 0.4, 'z=16 dy');
});

check('TMS 只翻 y 编号，像素偏移不受影响', () => {
  const xyz = lonLatToTile(BEIJING.lat, BEIJING.lon, 15, 'xyz');
  const tms = lonLatToTile(BEIJING.lat, BEIJING.lon, 15, 'tms');
  assert.equal(xyz.x, tms.x);
  assert.equal(tms.y, 2 ** 15 - 1 - xyz.y);
  assert.equal(xyz.py, tms.py);
});

check('worldPxToTile 的边界夹取不会给出负瓦片号', () => {
  const t = worldPxToTile(-10, -10, 2);
  assert.ok(t.x >= 0 && t.y >= 0);
  const t2 = worldPxToTile(TILE_SIZE * 2 ** 2 + 10, TILE_SIZE * 2 ** 2 + 10, 2);
  assert.equal(t2.x, 3);
  assert.equal(t2.y, 3);
});

// ---------------------------------------------------------------------------
// 5) provider 管线：先偏移后投影
// ---------------------------------------------------------------------------
check('wgs84ToProvider：GCJ-02 会偏移、WGS84 不动、境外不动', () => {
  const g = wgs84ToProvider(BEIJING.lat, BEIJING.lon, 'GCJ-02');
  // 必须等于 wgs84ToGcj02 的结果（这才是这条管线该保证的性质）
  const expect = wgs84ToGcj02(BEIJING.lat, BEIJING.lon);
  assert.equal(g.lat, expect.lat);
  assert.equal(g.lon, expect.lon);
  // 距离口径与实测一致：用 deltaToMeters，不要用 Haversine
  // （球面距离与平面近似差约 0.4 m，混用会被误判成实现错误）
  const m = deltaToMeters(BEIJING.lat, expect.dLat, expect.dLon);
  near(m.distance, 555.3, 0.05, '北京 GCJ 偏移');
  const w = wgs84ToProvider(BEIJING.lat, BEIJING.lon, 'WGS84');
  assert.equal(w.lat, BEIJING.lat);
  assert.equal(w.lon, BEIJING.lon);
  const z = wgs84ToProvider(ZURICH.lat, ZURICH.lon, 'GCJ-02');
  near(distanceMeters(ZURICH, z), 0, 1e-6, '境外偏移应为 0');
});

check('providerToWgs84 与 wgs84ToProvider 互逆（< 1 m）', () => {
  for (const p of [BEIJING, WUHAN]) {
    const g = wgs84ToProvider(p.lat, p.lon, 'GCJ-02');
    const back = providerToWgs84(g.lat, g.lon, 'GCJ-02');
    assert.ok(distanceMeters(p, back) < 1, '互逆误差过大');
  }
});

check('BD-09 只做到 GCJ-02 那一半（TODO(unknown-spec) 不臆造魔数）', () => {
  const bd = wgs84ToProvider(BEIJING.lat, BEIJING.lon, 'BD-09');
  const gcj = wgs84ToProvider(BEIJING.lat, BEIJING.lon, 'GCJ-02');
  assert.deepEqual(bd, gcj);
});

// ---------------------------------------------------------------------------
let failed = 0;
for (const [status, name, msg] of results) {
  if (status === 'FAIL') failed++;
  console.log((status === 'PASS' ? '  ok  ' : '  FAIL') + '  ' + name + (msg ? '\n         ' + msg : ''));
}
console.log('\n' + (results.length - failed) + '/' + results.length + ' 通过');
if (failed > 0) process.exit(1);

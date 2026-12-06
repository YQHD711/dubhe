/**
 * Web Mercator（EPSG:3857 / XYZ 瓦片，y 向下）与 GCJ-02 偏移的纯数学部分。
 *
 * 为什么单独拆出来：这些函数是"判定结论"的全部依据，必须能手算复核。
 * 任何一条算错，probe 的结论就是错的，所以在 probe.mjs 之外单独放，
 * 并且不 import 任何东西（除了下面这个 TILE 常量），方便单独跑对照。
 *
 * 顺序（docs/REVIEW.md 2.3 明确规定，顺序错会导致"越放大越偏"）：
 *   WGS84 经纬度 --(GCJ-02 偏移)--> GCJ-02 经纬度 --(Web Mercator)--> 世界像素
 */

/** 瓦片边长（标准 256） */
export const TILE = 256;

/**
 * 经纬度 → 世界像素坐标（墨卡托，z 级）。
 * y 向下：y=0 在北极，y=2^z*256 在南极。这就是 XYZ scheme 的定义。
 */
export function lonLatToWorldPx(lat, lon, z) {
  const n = 2 ** z;
  const x = ((lon + 180) / 360) * n * TILE;
  const rad = (lat * Math.PI) / 180;
  const s = Math.sin(rad);
  const y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n * TILE;
  return { x, y };
}

/** 世界像素 → 经纬度（反算，用于把像素偏移换算回度/米） */
export function worldPxToLonLat(x, y, z) {
  const n = 2 ** z;
  const lon = (x / (n * TILE)) * 360 - 180;
  const k = Math.PI - (2 * Math.PI * y) / (n * TILE);
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(k) - Math.exp(-k)));
  return { lat, lon };
}

// ---------------------------------------------------------------------------
// GCJ-02（公开算法，与 coordtransform / eviltransform 一致）
// 只做 WGS84 → GCJ-02 单向；反解是迭代逼近，本探针用不到。
// ---------------------------------------------------------------------------

const A = 6378245.0;
const EE = 0.00669342162296594323;

/** 粗略的"是否在中国境内"矩形。境外返回原值 —— 这正是要实测的点（虽然高德境外无瓦片） */
export function outOfChina(lat, lon) {
  return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLat(x, y) {
  let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  r += ((20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI)) * 2) / 3;
  r += ((160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30)) * 2) / 3;
  return r;
}

function transformLon(x, y) {
  let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  r += ((20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI)) * 2) / 3;
  r += ((150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI)) * 2) / 3;
  return r;
}

/**
 * WGS84 → GCJ-02。境外原样返回，shifted=false。
 * 注意：返回值里额外给出 dLat/dLon，方便直接看偏移量。
 */
export function wgs84ToGcj02(lat, lon) {
  if (outOfChina(lat, lon)) return { lat, lon, shifted: false, dLat: 0, dLon: 0 };
  let dLat = transformLat(lon - 105, lat - 35);
  let dLon = transformLon(lon - 105, lat - 35);
  const radLat = (lat / 180) * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180) / (((A * (1 - EE)) / (magic * sqrtMagic)) * Math.PI);
  dLon = (dLon * 180) / ((A / sqrtMagic) * Math.cos(radLat) * Math.PI);
  return { lat: lat + dLat, lon: lon + dLon, shifted: true, dLat, dLon };
}

/**
 * 经纬度差 → 米（局部平面近似，几百米量级足够；本探针偏移都在 km 以内）。
 * 1° 纬度 ≈ 110574 m（WGS84 平均子午线弧长），1° 经度 ≈ 111320*cos(lat) m。
 */
export function deltaToMeters(lat, dLat, dLon) {
  const north = dLat * 110574;
  const east = dLon * 111320 * Math.cos((lat * Math.PI) / 180);
  return { north, east, distance: Math.hypot(north, east) };
}

/** 方位角（度，正北 0，顺时针）。用于回答"朝哪个方向偏" */
export function bearingDeg(north, east) {
  const deg = (Math.atan2(east, north) * 180) / Math.PI;
  return (deg + 360) % 360;
}

/**
 * 给定经纬度与 z，返回它落在哪个瓦片、以及瓦片内的像素坐标。
 * @param scheme 'xyz'（y 向下，北极在上）或 'tms'（y 向上，南极在上）
 */
export function tileOf(lat, lon, z, scheme = 'xyz') {
  const { x, y } = lonLatToWorldPx(lat, lon, z);
  const tx = Math.floor(x / TILE);
  const tyXyz = Math.floor(y / TILE);
  const ty = scheme === 'tms' ? 2 ** z - 1 - tyXyz : tyXyz;
  return { tile: { x: tx, y: ty }, px: x - tx * TILE, py: y - tyXyz * TILE, world: { x, y } };
}

/**
 * 地理坐标与 Web Mercator。
 *
 * 契约与依据：
 *   - docs/PROVIDERS.md（T0-015 实测）：高德 = GCJ-02 + xyz，OSM = WGS84 + xyz；
 *     北京 GCJ-02 偏移 555.3 m（东 533.1 / 北 155.2，方位 74°），武汉 585.8 m（东 521.8 / 北 −266.4，方位 117°）。
 *   - docs/PITFALLS.md C1 / REVIEW 2.3：**顺序必须是「先 GCJ-02 偏移，再 Web Mercator 投影」**。
 *     顺序反了，偏移量会随缩放级别变化，表现为「越放大越偏」。
 *   - docs/PITFALLS.md C2 / REVIEW 2.2：5 个实测端点全是 XYZ（y 向下），**本文件不实现任何 y 翻转逻辑**。
 *     若将来接一个 tms 源，翻转发生在瓦片编号那一步（见 tiles.ts 的 provider.tileScheme），
 *     而不是在世界像素坐标里。
 *
 * 单位：经纬度 deg，世界像素 px（标准 Web Mercator，z 级下整个世界是 256·2^z 像素见方）。
 */

/** 瓦片边长（标准 256；本项目的 provider 表里没有 512 的源） */
export const TILE_SIZE = 256;

export interface LatLon {
  lat: number;
  lon: number;
}

// ---------------------------------------------------------------------------
// Web Mercator（EPSG:3857，XYZ 约定：y 向下，北极 y=0）
// ---------------------------------------------------------------------------

/** 经纬度 → 世界像素。z 越大分辨率越高：worldSize = 256·2^z */
export function lonLatToWorldPx(lat: number, lon: number, z: number): { x: number; y: number } {
  const world = TILE_SIZE * 2 ** z;
  const x = ((lon + 180) / 360) * world;
  // 纬度先夹到 ±85.0511°，否则 tan 会跑到无穷（PITFALLS C2 提过极区拖拽崩溃）
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const s = Math.sin((clamped * Math.PI) / 180);
  const y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * world;
  return { x, y };
}

/** 世界像素 → 经纬度 */
export function worldPxToLonLat(x: number, y: number, z: number): LatLon {
  const world = TILE_SIZE * 2 ** z;
  const lon = (x / world) * 360 - 180;
  const k = Math.PI - (2 * Math.PI * y) / world;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(k) - Math.exp(-k)));
  return { lat, lon };
}

/** 世界像素落在哪个瓦片上，以及瓦片内的像素偏移 */
export interface TileHit {
  z: number;
  x: number;
  y: number;
  /** 瓦片内像素（0..255） */
  px: number;
  py: number;
}

/**
 * 世界像素 → 瓦片。
 * @param scheme 'xyz'（默认，y 向下）或 'tms'（y 向上）。实测 5 个端点全是 xyz，
 *               tms 分支保留是为了将来接新源时不用改这里、只改 provider 表。
 */
export function worldPxToTile(x: number, y: number, z: number, scheme: 'xyz' | 'tms' = 'xyz'): TileHit {
  const tx = Math.floor(x / TILE_SIZE);
  const tyXyz = Math.floor(y / TILE_SIZE);
  const max = 2 ** z - 1;
  const ty = scheme === 'tms' ? max - tyXyz : tyXyz;
  return {
    z,
    x: Math.max(0, Math.min(max, tx)),
    y: Math.max(0, Math.min(max, ty)),
    px: x - tx * TILE_SIZE,
    py: y - tyXyz * TILE_SIZE
  };
}

/** 经纬度直接取瓦片 */
export function lonLatToTile(lat: number, lon: number, z: number, scheme: 'xyz' | 'tms' = 'xyz'): TileHit {
  const p = lonLatToWorldPx(lat, lon, z);
  return worldPxToTile(p.x, p.y, z, scheme);
}

// ---------------------------------------------------------------------------
// GCJ-02（国测局火星坐标）
// ---------------------------------------------------------------------------

const A = 6378245.0;
// WGS84 椭球第一偏心率的平方。公开实现（coordtransform / eviltransform）都写这个 20 位字面量，
// 双精度只能存住前 ~17 位，剩余位在运行时被舍入——这里刻意保留原样以保持和参考资料逐字一致，
// 差别在 1e-18 量级，对 555 m 的偏移没有任何影响（单测对拍到 0.05 m）。
// eslint-disable-next-line no-loss-of-precision
const EE = 0.00669342162296594323;

/** 粗略的「是否在中国境内」矩形。境外原样返回 —— 与实测一致（高德境外无瓦片，算法上偏移为 0） */
export function outOfChina(lat: number, lon: number): boolean {
  return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLat(x: number, y: number): number {
  let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  r += ((20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI)) * 2) / 3;
  r += ((160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30)) * 2) / 3;
  return r;
}

function transformLon(x: number, y: number): number {
  let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  r += ((20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI)) * 2) / 3;
  r += ((150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI)) * 2) / 3;
  return r;
}

/**
 * WGS84 → GCJ-02。
 * 与 scripts/geo/lib/mercator.mjs 的实现逐行一致 —— 单测直接拿 last-run.json 的数字对拍。
 * 注意：这里返回的 dLat/dLon 单位是度，米换算见 deltaToMeters。
 */
export function wgs84ToGcj02(lat: number, lon: number): LatLon & { shifted: boolean; dLat: number; dLon: number } {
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
 * GCJ-02 → WGS84（迭代逼近）。
 * GCJ-02 没有解析逆函数，标准做法是固定点迭代：反复用正向变换校正残差。
 * 收敛很快 —— 实测 3 次迭代后残差 < 1e-9 度（≈ 0.1 mm），远好于要求的 1 m。
 */
export function gcj02ToWgs84(lat: number, lon: number, maxIter = 10): LatLon {
  if (outOfChina(lat, lon)) return { lat, lon };
  let wLat = lat;
  let wLon = lon;
  for (let i = 0; i < maxIter; i++) {
    const g = wgs84ToGcj02(wLat, wLon);
    const dLat = g.lat - lat;
    const dLon = g.lon - lon;
    wLat -= dLat;
    wLon -= dLon;
    if (Math.abs(dLat) < 1e-11 && Math.abs(dLon) < 1e-11) break;
  }
  return { lat: wLat, lon: wLon };
}

// ---------------------------------------------------------------------------
// 距离/方位（与 scripts/geo/lib/mercator.mjs 同一套常数，保证和实测数字对得上）
// ---------------------------------------------------------------------------

/** 1° 纬度对应的子午线弧长（WGS84 平均） */
const M_PER_DEG_LAT = 110574;
/** 1° 经度在赤道上的长度 */
const M_PER_DEG_LON_EQUATOR = 111320;

/** 经纬度差 → 米（局部平面近似，几百米量级够用） */
export function deltaToMeters(
  lat: number,
  dLat: number,
  dLon: number
): { north: number; east: number; distance: number } {
  const north = dLat * M_PER_DEG_LAT;
  const east = dLon * M_PER_DEG_LON_EQUATOR * Math.cos((lat * Math.PI) / 180);
  return { north, east, distance: Math.hypot(north, east) };
}

/** 两点间距离（米），Haversine */
export function distanceMeters(a: LatLon, b: LatLon): number {
  const R = 6371008.8;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const la1 = (a.lat * Math.PI) / 180;
  const la2 = (b.lat * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** 方位角（度，正北 0 顺时针） */
export function bearingDeg(a: LatLon, b: LatLon): number {
  const la1 = (a.lat * Math.PI) / 180;
  const la2 = (b.lat * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const y = Math.sin(dLon) * Math.cos(la2);
  const x = Math.cos(la1) * Math.sin(la2) - Math.sin(la1) * Math.cos(la2) * Math.cos(dLon);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

// ---------------------------------------------------------------------------
// provider 坐标系管线
// ---------------------------------------------------------------------------

/**
 * 飞控给的 WGS84 坐标 → 某 provider 的坐标。
 * 这就是 REVIEW 2.3 说的顺序：**先偏移，后投影**。投影在 tiles.ts 里做。
 */
export function wgs84ToProvider(lat: number, lon: number, crs: 'WGS84' | 'GCJ-02' | 'BD-09'): LatLon {
  if (crs === 'WGS84') return { lat, lon };
  if (crs === 'GCJ-02') {
    const g = wgs84ToGcj02(lat, lon);
    return { lat: g.lat, lon: g.lon };
  }
  // BD-09：百度在 GCJ-02 之上再加一次偏移。TODO(unknown-spec)：本轮没有实测过 BD-09
  // （百度瓦片拿不到内容，见 docs/PROVIDERS.md §6），所以这里**只做 GCJ-02 那一半**，
  // 并在调用方把 provider 标成未验证。不要在这里凭印象补 BD-09 的魔数。
  const g = wgs84ToGcj02(lat, lon);
  return { lat: g.lat, lon: g.lon };
}

/** provider 坐标 → 飞控 WGS84（反向） */
export function providerToWgs84(lat: number, lon: number, crs: 'WGS84' | 'GCJ-02' | 'BD-09'): LatLon {
  if (crs === 'WGS84') return { lat, lon };
  return gcj02ToWgs84(lat, lon);
}

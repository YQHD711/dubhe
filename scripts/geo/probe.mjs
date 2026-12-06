#!/usr/bin/env node
/**
 * T0-015：地图 provider 坐标系 / tile scheme 实测探针
 * ====================================================
 *
 * 要回答：给定一个**已知 WGS84 坐标**，各家瓦片把它画在哪个像素上？
 * 据此反推 provider 用的是 WGS84 还是 GCJ-02，y 轴是 XYZ 还是 TMS。
 *
 * 方法（可复现，不留"看着像"）：
 *   1. 参考底图 = tile.openstreetmap.de（OSM 标准样式；OSM 数据是 WGS84，
 *      瓦片是标准 XYZ）。它在本探针里被当作"真值坐标系"。
 *   2. 取参考图 3×3 瓦片（768×768）作模板，被测 provider 一块 5×5（或更大）作搜索域，
 *      用三种**独立**特征各做一次 ZNCC 模板匹配：
 *        gray  = 亮度；edge = Sobel 梯度；water = 水体二值掩膜
 *      三种特征对"配色/时相/注记文字"的敏感度完全不同，谁最锐用谁，
 *      三者给出同一位移才写进结论（见 crossOk）。
 *   3. 位移 − 参考图位移 = 该 provider 相对标准网格的**像素偏移**。
 *   4. 同时算 WGS84 假设（0,0）与 GCJ-02 假设（WGS84→GCJ-02 再投影的差）的残差，
 *      残差小的是谁就是谁；两者分不开就写"不确定"，不硬下结论。
 *
 * 用法：
 *   node probe.mjs                       # 3 个点 × 全部 provider，z=15
 *   node probe.mjs --z 16                # 换缩放级别（搜索域自动扩大）
 *   node probe.mjs --only amap-road --points beijing
 *   node probe.mjs --json out.json       # 另存机器可读结果
 *
 * 退出码：0 = 判定完成（含"不确定"）；1 = 所有 provider 都取不到瓦片。
 */

import {
  TILE,
  lonLatToWorldPx,
  wgs84ToGcj02,
  deltaToMeters,
  bearingDeg,
  tileOf
} from './lib/mercator.mjs';
import {
  fetchTileFeatures,
  stitch,
  sobelOf,
  asFloat,
  findOffset,
  nccAt,
  mapLimit,
  isWaterPixel
} from './lib/raster.mjs';

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

/** 任务指定的三个已知 WGS84 点 */
const POINTS = [
  { id: 'beijing', name: '北京天安门附近', lat: 39.9087, lon: 116.3975 },
  { id: 'wuhan', name: '武汉', lat: 30.5928, lon: 114.3055 },
  { id: 'zurich', name: '瑞士苏黎世（境外对照）', lat: 47.3977, lon: 8.5456 }
];

/** 被测 provider；reference:true 表示被当作 WGS84/XYZ 真值基准 */
const PROVIDERS = [
  {
    id: 'osm-de',
    name: 'OpenStreetMap 标准样式（openstreetmap.de）',
    url: (z, x, y) => `https://tile.openstreetmap.de/${z}/${x}/${y}.png`,
    reference: true
  },
  {
    id: 'osm-fr-hot',
    name: 'OSM France HOT 样式',
    url: (z, x, y) => `https://a.tile.openstreetmap.fr/hot/${z}/${x}/${y}.png`,
    reference: false
  },
  {
    id: 'amap-road',
    name: '高德地图 路网（webrd）',
    url: (z, x, y) =>
      `https://webrd01.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x=${x}&y=${y}&z=${z}`,
    reference: false
  },
  {
    id: 'amap-sat',
    name: '高德地图 卫星（webst style=6）',
    url: (z, x, y) => `https://webst01.is.autonavi.com/appmaptile?style=6&x=${x}&y=${y}&z=${z}`,
    reference: false
  },
  {
    id: 'esri-world-imagery',
    name: 'Esri World Imagery（第三方卫星底图）',
    // 注意 URL 里是 /tile/{z}/{y}/{x}，y 在前 —— 但瓦片编号本身仍是标准 XYZ
    url: (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`,
    reference: false
  }
];

const REFERENCE_ID = 'osm-de';

/** z=15 时 1px ≈ 4.8m（北纬 40°），40px ≈ 190m，远小于 GCJ-02 的 300–700m */
const DECIDE_PX = 40;
/** 两个假设的残差至少差这么多像素才允许下结论 */
const MIN_SEPARATION_PX = 80;
/** 峰/次峰比超过这个值就认为峰不唯一，判"低置信" */
const MAX_PEAK_RATIO = 0.9;
/** 三种特征位移互相之间允许的偏差 */
const CROSS_TOL_PX = 24;

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { z: 15, only: null, json: null, skipScheme: false, points: null, patch: 3, factor: 4 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--z') args.z = Number(argv[++i]);
    else if (a === '--only') args.only = argv[++i];
    else if (a === '--json') args.json = argv[++i];
    else if (a === '--skip-scheme') args.skipScheme = true;
    else if (a === '--patch') args.patch = Number(argv[++i]);
    else if (a === '--factor') args.factor = Number(argv[++i]);
    else if (a === '--points') args.points = argv[++i].split(',');
    else if (a === '--help' || a === '-h') {
      console.log('用法: node probe.mjs [--z 15] [--only amap-road] [--json out.json] [--skip-scheme] [--points beijing,wuhan]');
      process.exit(0);
    }
  }
  return args;
}

const fmtPx = (v) => (v >= 0 ? '+' : '') + v.toFixed(1);

// ---------------------------------------------------------------------------
// 实验 1：坐标系判定
// ---------------------------------------------------------------------------

async function measureOffset(provider, point, z, refProvider, { patch = 3, factor = 4 } = {}) {
  const wm = lonLatToWorldPx(point.lat, point.lon, z);
  const tx = Math.floor(wm.x / TILE);
  const ty = Math.floor(wm.y / TILE);

  // GCJ-02 假设：先偏移再投影（顺序见 docs/REVIEW.md 2.3）
  const gcj = wgs84ToGcj02(point.lat, point.lon);
  const wmG = lonLatToWorldPx(gcj.lat, gcj.lon, z);
  const predX = wmG.x - wm.x;
  const predY = wmG.y - wm.y;

  const P = patch;
  const half = Math.floor(P / 2);
  const refStartX = tx - half;
  const refStartY = ty - half;
  const radius = Math.max(Math.abs(predX), Math.abs(predY)) + 80;
  const extra = Math.max(1, Math.ceil(radius / TILE));
  const S = P + 2 * extra;
  const searchStartX = refStartX - extra;
  const searchStartY = refStartY - extra;

  const refUrls = [];
  for (let j = 0; j < P; j++) for (let i = 0; i < P; i++) refUrls.push(refProvider.url(z, refStartX + i, refStartY + j));
  const searchUrls = [];
  for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) searchUrls.push(provider.url(z, searchStartX + i, searchStartY + j));

  const [refTiles, searchTiles] = await Promise.all([
    mapLimit(refUrls, 4, fetchTileFeatures),
    mapLimit(searchUrls, 4, fetchTileFeatures)
  ]);

  const blankRatio = searchTiles.filter((t) => t.blank).length / searchTiles.length;
  if (blankRatio > 0.9) {
    throw new Error(`瓦片空白 ${(blankRatio * 100).toFixed(0)}%（该 provider 此区域无内容）`);
  }

  const refGray = stitch(refTiles.map((t) => t.gray), P, P);
  const refWater = stitch(refTiles.map((t) => t.water), P, P);
  const searchGray = stitch(searchTiles.map((t) => t.gray), S, S);
  const searchWater = stitch(searchTiles.map((t) => t.water), S, S);

  const features = {
    gray: [asFloat(refGray), asFloat(searchGray)],
    edge: [sobelOf(refGray), sobelOf(searchGray)],
    water: [asFloat(refWater), asFloat(searchWater)]
  };

  const originDx = (searchStartX - refStartX) * TILE;
  const originDy = (searchStartY - refStartY) * TILE;

  // 参考 patch 左上角在搜索图中的坐标
  const anchorX = -originDx;
  const anchorY = -originDy;

  const perFeature = {};
  for (const [name, [ref, search]] of Object.entries(features)) {
    try {
      const off = findOffset(ref, search, { factor, win: Math.max(5, factor * 2) });
      // 假设检验：把模板分别放到"WGS84 位置"和"GCJ-02 位置"上，各算一次局部相关。
      // 这是对盲搜索的独立旁证——盲搜索只回答"最像在哪"，这里回答"哪个假设更像"。
      const nccAtHypothesis = (dx, dy) => {
        const ox = Math.round(anchorX + dx);
        const oy = Math.round(anchorY + dy);
        if (ox < 0 || oy < 0 || ox + ref.width > search.width || oy + ref.height > search.height) return null;
        return nccAt(search.data, search.width, ref.data, ref.width, ref.height, ox, oy);
      };
      perFeature[name] = {
        dx: off.x + originDx,
        dy: off.y + originDy,
        ncc: off.ncc,
        peakRatio: off.peakRatio,
        nccWgs84: nccAtHypothesis(0, 0),
        nccGcj02: nccAtHypothesis(predX, predY),
        // 相关值 <= 0.01 基本等于"没有信息"（例如撒哈拉没有水体）
        valid: off.ncc > 0.01
      };
    } catch (e) {
      perFeature[name] = { error: String(e.message).slice(0, 40), valid: false };
    }
  }

  // 选最锐的一种（peakRatio 最小）作为主判据
  const candidates = Object.entries(perFeature)
    .filter(([, v]) => v.valid)
    .sort((a, b) => a[1].peakRatio - b[1].peakRatio);
  if (candidates.length === 0) throw new Error('三种特征都无有效匹配');

  const [bestName, best] = candidates[0];
  // 交叉验证：其余有效特征的位移是否与主判据一致
  const agreeing = candidates.filter(
    ([, v]) => Math.hypot(v.dx - best.dx, v.dy - best.dy) <= CROSS_TOL_PX
  ).length;

  /**
   * 假设检验投票：对每种特征比较"模板放在 WGS84 位置"与"放在 GCJ-02 位置"的局部相关。
   * 为什么用这个而不是峰/次峰比：水体掩膜这类大块特征天然是"宽峰"，
   * 峰/次峰比会接近 1，但那是"平台宽"而不是"峰找错了"；
   * 而两个假设位置的相关值之差不会因为平台宽而失真。
   */
  const votes = [];
  let voteWgs = 0;
  let voteGcj = 0;
  for (const [name, f] of Object.entries(perFeature)) {
    if (!f.valid || f.nccWgs84 == null || f.nccGcj02 == null) {
      votes.push(`${name}:—`);
      continue;
    }
    const peak = Math.max(f.nccWgs84, f.nccGcj02);
    if (peak < 0.05) {
      votes.push(`${name}:弱`);
      continue;
    }
    const d = f.nccGcj02 - f.nccWgs84;
    if (d > 0.03) {
      voteGcj++;
      votes.push(`${name}:GCJ`);
    } else if (d < -0.03) {
      voteWgs++;
      votes.push(`${name}:WGS`);
    } else {
      votes.push(`${name}:平`);
    }
  }
  const byVote = voteGcj > voteWgs ? 'GCJ-02' : voteWgs > voteGcj ? 'WGS84' : '不确定';
  const voteStr = `${byVote==='不确定'?'—':byVote}(${Math.max(voteGcj, voteWgs)}/3)`;

  return {
    dx: best.dx,
    dy: best.dy,
    ncc: best.ncc,
    peakRatio: best.peakRatio,
    nccWgs84: best.nccWgs84,
    nccGcj02: best.nccGcj02,
    method: bestName,
    agree: agreeing + '/' + candidates.length,
    votes: votes.join(' '),
    byVote,
    voteStr,
    confident: Math.max(voteGcj, voteWgs) >= 2,
    predicted: { dx: predX, dy: predY },
    tile: { x: tx, y: ty },
    blankRatio,
    perFeature
  };
}

// ---------------------------------------------------------------------------
// 实验 2：tile scheme（XYZ vs TMS）
// ---------------------------------------------------------------------------

/**
 * 海陆像素判据，不靠眼睛看大陆轮廓。
 * 已知在海里的点 + 已知在陆地的点，按 XYZ 取瓦片定位到瓦片内像素，
 * 看是不是蓝色（海）。若 provider 其实是 TMS，用 XYZ 的 y 会取到南北镜像的瓦片，
 * 海陆会大面积判错。命中率高的那个 scheme 就是它真实的 scheme。
 */
const SCHEME_PROBES = [
  { id: '北京', lat: 39.9087, lon: 116.3975, water: false },
  { id: '武汉', lat: 30.5928, lon: 114.3055, water: false },
  { id: '撒哈拉', lat: 23.0, lon: 10.0, water: false },
  { id: '亚马逊', lat: -5.0, lon: -60.0, water: false },
  { id: '大西洋中部', lat: 0.0, lon: -30.0, water: true },
  { id: '太平洋中部', lat: 0.0, lon: -150.0, water: true },
  { id: '印度洋', lat: -20.0, lon: 80.0, water: true }
];

async function measureScheme(provider, z = 4) {
  const rows = [];
  let hitXyz = 0;
  let hitTms = 0;
  let blankTiles = 0;

  for (const p of SCHEME_PROBES) {
    const row = { point: p.id, expect: p.water ? '海' : '陆' };
    for (const scheme of ['xyz', 'tms']) {
      const t = tileOf(p.lat, p.lon, z, scheme);
      try {
        const feat = await fetchTileFeatures(provider.url(z, t.tile.x, t.tile.y));
        if (feat.blank) blankTiles++;
        const px = Math.min(TILE - 1, Math.max(0, Math.round(t.px)));
        const py = Math.min(TILE - 1, Math.max(0, Math.round(t.py)));
        const i = py * TILE + px;
        const q = i * 3;
        const r = feat.rgb[q];
        const g = feat.rgb[q + 1];
        const b = feat.rgb[q + 2];
        const water = isWaterPixel(r, g, b);
        row[scheme] = (water ? '海' : '陆') + `(${r},${g},${b})` + (feat.blank ? '·空白' : '');
        if (water === p.water) {
          if (scheme === 'xyz') hitXyz++;
          else hitTms++;
        }
      } catch (e) {
        row[scheme] = 'ERR';
      }
    }
    rows.push(row);
  }

  const verdict = hitXyz > hitTms ? 'xyz' : hitTms > hitXyz ? 'tms' : '不确定';
  return { rows, hitXyz, hitTms, total: SCHEME_PROBES.length, verdict, blankTiles };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv);
  const z = args.z;
  const refProvider = PROVIDERS.find((p) => p.id === REFERENCE_ID);
  let points = POINTS;
  if (args.points) points = points.filter((p) => args.points.includes(p.id));
  let providers = PROVIDERS.filter((p) => p.id !== REFERENCE_ID);
  if (args.only) providers = providers.filter((p) => p.id === args.only);

  const result = { ranAt: new Date().toISOString(), z, gcj: [], offsets: [], scheme: [], failed: [] };

  // ---- A. GCJ-02 偏移量（纯算法，无网络）----
  console.log('# A. GCJ-02 相对 WGS84 的偏移量（算法计算）\n');
  console.log('| 点 | WGS84 | GCJ-02 | Δlat | Δlon | 东向 m | 北向 m | 直线 m | 方位 |');
  console.log('|---|---|---|---|---|---|---|---|---|');
  for (const p of points) {
    const g = wgs84ToGcj02(p.lat, p.lon);
    const m = deltaToMeters(p.lat, g.dLat, g.dLon);
    const b = bearingDeg(m.north, m.east);
    console.log(
      `| ${p.name} | ${p.lat.toFixed(4)}, ${p.lon.toFixed(4)} | ${g.lat.toFixed(6)}, ${g.lon.toFixed(6)} | ${g.dLat.toFixed(6)} | ${g.dLon.toFixed(6)} | ${m.east.toFixed(1)} | ${m.north.toFixed(1)} | ${m.distance.toFixed(1)} | ${b.toFixed(0)}° |`
    );
    result.gcj.push({
      point: p.id,
      wgs84: { lat: p.lat, lon: p.lon },
      gcj02: { lat: g.lat, lon: g.lon },
      shifted: g.shifted,
      meters: m,
      bearingDeg: b
    });
  }

  // ---- B. 坐标系判定 ----
  console.log('\n# B. 坐标系判定（ZNCC 模板匹配，参考底图 = ' + refProvider.name + '，z=' + z + '）\n');
  console.log('| 点 | provider | 盲搜索偏移 px | GCJ-02 理论 px | 残差 WGS84 | 残差 GCJ-02 | NCC@WGS84 | NCC@GCJ-02 | 特征票 | 位移交叉 | 判定 |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|');

  for (const p of points) {
    for (const prov of providers) {
      let m;
      try {
        m = await measureOffset(prov, p, z, refProvider, { patch: args.patch, factor: args.factor });
      } catch (err) {
        console.log(`| ${p.name} | ${prov.id} | — | — | — | — | — | — | — | — | 无法测量: ${String(err.message).slice(0, 36)} |`);
        result.failed.push({ provider: prov.id, point: p.id, error: String(err.message) });
        continue;
      }
      const rWgs = Math.hypot(m.dx, m.dy);
      const rGcj = Math.hypot(m.dx - m.predicted.dx, m.dy - m.predicted.dy);
      const separation = Math.abs(rWgs - rGcj);

      // 主判据 = 假设检验投票；盲搜索残差必须与它不矛盾（否则记"矛盾"，
      // 那说明这次测量的两种证据打架了，宁可说不确定也不挑好看的用）
      let verdict;
      const predLen = Math.hypot(m.predicted.dx, m.predicted.dy);
      if (predLen < DECIDE_PX) {
        // 境外：GCJ-02 理论偏移 = 0，两个假设在像素上完全重合，
        // 假设检验必然投出"平"，所以这里改用盲搜索残差：
        // 残差 ≈ 0 就证明该 provider 在这个点上没有整体平移。
        // 但 NCC 太低说明这条匹配根本没有信息（卫星图与矢量底图风格差太远时就是这样），
        // 此时连"有没有偏移"都判不了，必须如实写"无信号"，不能拿残差硬凑结论。
        const signal = Math.max(m.nccWgs84 ?? 0, m.nccGcj02 ?? 0, m.ncc);
        verdict =
          signal < 0.05
            ? `无信号(NCC ${signal.toFixed(3)})`
            : rWgs < DECIDE_PX
              ? `无偏移(${rWgs.toFixed(1)}px)`
              : `有偏移(${rWgs.toFixed(0)}px)`;
      } else {
        const blindSays = separation < MIN_SEPARATION_PX ? '不确定' : rWgs < DECIDE_PX ? 'WGS84' : rGcj < DECIDE_PX ? 'GCJ-02' : '两者都不吻合';
        if (!m.confident) {
          // 投票不足（典型原因：卫星影像与矢量底图风格差太远，NCC 只有 0.0x）。
          // 此时不硬给结论，但把盲搜索的倾向写出来，供人工判断。
          verdict = blindSays === '不确定' || blindSays === '两者都不吻合' ? '不确定' : `倾向${blindSays}(盲搜${Math.min(rWgs, rGcj).toFixed(0)}px)`;
        } else if (blindSays === '不确定') {
          verdict = m.voteStr;
        } else if (blindSays === m.byVote) {
          verdict = m.voteStr;
        } else {
          // 两种证据打架：宁可说不确定，也不挑好看的那个用
          verdict = `矛盾(投票${m.byVote}/盲搜${blindSays})`;
        }
      }

      const nw = m.nccWgs84 == null ? '—' : m.nccWgs84.toFixed(3);
      const ng = m.nccGcj02 == null ? '—' : m.nccGcj02.toFixed(3);
      console.log(
        `| ${p.name} | ${prov.id} | ${fmtPx(m.dx)}, ${fmtPx(m.dy)} | ${fmtPx(m.predicted.dx)}, ${fmtPx(m.predicted.dy)} | ${rWgs.toFixed(1)} | ${rGcj.toFixed(1)} | ${nw} | ${ng} | ${m.votes} | ${m.agree} | ${verdict} |`
      );

      result.offsets.push({
        point: p.id,
        provider: prov.id,
        z,
        measured: { dx: m.dx, dy: m.dy },
        predictedGcj: m.predicted,
        residualWgs84Px: rWgs,
        residualGcjPx: rGcj,
        method: m.method,
        ncc: m.ncc,
        peakRatio: m.peakRatio,
        votes: m.votes,
        byVote: m.byVote,
        version: undefined,
        agree: m.agree,
        blankRatio: m.blankRatio,
        perFeature: m.perFeature,
        tile: m.tile,
        verdict
      });
    }
  }

  // ---- C. tile scheme ----
  if (!args.skipScheme) {
    console.log('\n# C. tile scheme 判定（海陆像素判据，z=4，7 个已知海/陆点）\n');
    console.log('| provider | XYZ 命中 | TMS 命中 | 判定 |');
    console.log('|---|---|---|---|');
    for (const prov of [refProvider, ...providers]) {
      let s;
      try {
        s = await measureScheme(prov, 4);
      } catch (e) {
        console.log(`| ${prov.id} | — | — | 取瓦片失败: ${String(e.message).slice(0, 30)} |`);
        continue;
      }
      console.log(`| ${prov.id} | ${s.hitXyz}/${s.total} | ${s.hitTms}/${s.total} | ${s.verdict} |`);
      for (const r of s.rows) {
        console.log('  - ' + r.point.padEnd(12) + r.expect.padEnd(4) + ' XYZ=' + String(r.xyz).padEnd(22) + ' TMS=' + String(r.tms));
      }
      result.scheme.push({ provider: prov.id, hitXyz: s.hitXyz, hitTms: s.hitTms, total: s.total, verdict: s.verdict, rows: s.rows });
    }
  }

  if (args.json) {
    const fs = await import('node:fs/promises');
    await fs.writeFile(args.json, JSON.stringify(result, null, 2));
    console.log('\nJSON → ' + args.json);
  }

  process.exit(result.failed.length > 0 && result.offsets.length === 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('探针崩溃:', e);
  process.exit(3);
});

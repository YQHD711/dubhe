/**
 * 瓦片下载（带磁盘缓存）、图像解码、特征提取、降采样、NCC 模板匹配。
 *
 * 为什么需要 sharp：Node 26 没有内置图像解码。瓦片有 PNG（高德路网、百度）
 * 也有 JPEG（卫星底图、Esri）。自己写 baseline JPEG 解码（Huffman + 反量化 +
 * IDCT + 色度上采样）正确性无法自证，而 sharp 是 libvips 的预编译绑定，
 * 11 个包、无本地编译，解出来的像素可以直接和肉眼看到的瓦片比对。
 *
 * 特征提取为什么要三种：
 *   gray  —— 原始亮度，信息最全，但对两家底图的配色差异敏感；
 *   edge  —— Sobel 梯度幅值，只看线条结构，能压掉配色差异，但会被注记文字干扰；
 *   water —— 水体二值掩膜（蓝通道 > 红通道），湖岸/河道的**形状**是唯一指纹，
 *            完全不受配色、文字、POI 图标影响。
 * 三种特征各自独立匹配，峰锐度（峰/次峰比）最好的那个才用来下结论；
 * 三种都对上同一位置，结论才可信（见 probe.mjs 的 crossCheck）。
 */

import sharp from 'sharp';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

// 缓存放 node_modules 下：这里已被 .gitignore 忽略，探针产物不该进版本库
const CACHE_DIR = path.join(import.meta.dirname, 'node_modules', '.cache', 'tiles');
const UA = 'rgcs-geo-probe/0.1 (+T0-015 coordinate-system verification)';
const T = 256;

/** 并发受限的 map：别把人家瓦片服务器打崩（也是礼貌问题） */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const idx = i++;
      if (idx >= items.length) return;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

async function cachePath(url) {
  const h = crypto.createHash('sha1').update(url).digest('hex');
  return path.join(CACHE_DIR, h.slice(0, 2), h + '.bin');
}

/** 下载（或命中磁盘缓存）原始字节 */
export async function fetchBytes(url, { retries = 2 } = {}) {
  const file = await cachePath(url);
  try {
    return await fs.readFile(file);
  } catch {
    /* 缓存未命中 */
  }
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, buf);
      return buf;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  throw lastErr;
}

/**
 * 取一张瓦片并拆成三种 256×256 特征（都按 256 归一，非 256 的瓦片会缩放）。
 * @returns {{gray:Buffer, water:Buffer, meta:object, bytes:number, blank:boolean}}
 */
export async function fetchTileFeatures(url) {
  const buf = await fetchBytes(url);
  const meta = await sharp(buf).metadata();
  const { data, info } = await sharp(buf)
    .resize(T, T, { fit: 'fill' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const gray = Buffer.alloc(T * T);
  const water = Buffer.alloc(T * T);
  const rgb = Buffer.alloc(T * T * 3);
  const ch = info.channels;
  let min = 255;
  let max = 0;
  for (let i = 0, p = 0, q = 0; i < T * T; i++, p += ch, q += 3) {
    const r = data[p];
    const g = ch > 1 ? data[p + 1] : r;
    const b = ch > 2 ? data[p + 2] : r;
    rgb[q] = r;
    rgb[q + 1] = g;
    rgb[q + 2] = b;
    const v = (0.299 * r + 0.587 * g + 0.114 * b) | 0;
    gray[i] = v;
    if (v < min) min = v;
    if (v > max) max = v;
    // 海/水判定：蓝分量显著高于红分量。各家水面配色都落在蓝系，
    // 而森林(偏绿)、建筑(灰)、道路(白/黄) 都不会满足 b - r > 12。
    water[i] = b - r > 12 && b > 90 ? 255 : 0;
  }

  // blank = 灰度极差 < 4：高德境外返回的就是这种纯色瓦片，必须识别出来，
  // 否则会把"没内容"误判成"匹配到某个位置"
  return { gray, water, rgb, meta, bytes: buf.length, blank: max - min < 4 };
}

export function stitch(featureTiles, w, h) {
  const out = new Uint8Array(w * T * h * T);
  for (let ty = 0; ty < h; ty++) {
    for (let tx = 0; tx < w; tx++) {
      const t = featureTiles[ty * w + tx];
      for (let row = 0; row < T; row++) {
        out.set(t.subarray(row * T, row * T + T), (ty * T + row) * w * T + tx * T);
      }
    }
  }
  return { data: out, width: w * T, height: h * T };
}

/** Sobel 梯度幅值：抵消两家底图配色差异，只留线条结构 */
export function sobelOf(img) {
  const { data, width: w, height: h } = img;
  const out = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = -data[i - w - 1] - 2 * data[i - 1] - data[i + w - 1] + data[i - w + 1] + 2 * data[i + 1] + data[i + w + 1];
      const gy = -data[i - w - 1] - 2 * data[i - w] - data[i - w + 1] + data[i + w - 1] + 2 * data[i + w] + data[i + w + 1];
      out[i] = Math.sqrt(gx * gx + gy * gy);
    }
  }
  return { data: out, width: w, height: h };
}

/** 海/水判定：蓝分量显著高于红分量（与 fetchTileFeatures 里的 water 通道同一判据） */
export function isWaterPixel(r, g, b) {
  return b - r > 12 && b > 90;
}

export function asFloat(img) {
  const out = new Float32Array(img.data.length);
  for (let i = 0; i < img.data.length; i++) out[i] = img.data[i];
  return { data: out, width: img.width, height: img.height };
}

/** 整数倍块平均降采样 */
export function downsample(img, f) {
  const w = Math.floor(img.width / f);
  const h = Math.floor(img.height / f);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let dy = 0; dy < f; dy++) {
        for (let dx = 0; dx < f; dx++) s += img.data[(y * f + dy) * img.width + x * f + dx];
      }
      out[y * w + x] = s / (f * f);
    }
  }
  return { data: out, width: w, height: h };
}

/**
 * 归一化互相关（ZNCC）。1 = 完全相同，0 = 不相关。
 * 归一化是关键：两家底图亮度/对比度天差地别，不归一化的话相关值没有可比性。
 */
export function nccAt(search, sw, patch, pw, ph, ox, oy) {
  let sp = 0;
  let ss = 0;
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      sp += patch[y * pw + x];
      ss += search[(oy + y) * sw + ox + x];
    }
  }
  const mp = sp / (pw * ph);
  const ms = ss / (pw * ph);
  let num = 0;
  let dp = 0;
  let ds = 0;
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      const a = patch[y * pw + x] - mp;
      const b = search[(oy + y) * sw + ox + x] - ms;
      num += a * b;
      dp += a * a;
      ds += b * b;
    }
  }
  const den = Math.sqrt(dp * ds);
  return den === 0 ? 0 : num / den;
}

/**
 * 两阶段模板匹配：先 1/factor 降采样粗搜，再在原分辨率上 ±win 精修。
 * 全分辨率穷举是 O(位置数 × patch 像素)，在 320² 的搜索域里跑不动。
 * 返回位移、峰值相关、峰/次峰比（越接近 1 越可能是被重复纹理骗到，越不可信）。
 */
export function findOffset(refImg, searchImg, { factor = 4, win = 5 } = {}) {
  const refS = downsample(refImg, factor);
  const searchS = downsample(searchImg, factor);
  if (refS.width >= searchS.width || refS.height >= searchS.height) throw new Error('搜索图必须大于模板图');

  const scores = [];
  for (let oy = 0; oy + refS.height <= searchS.height; oy++) {
    for (let ox = 0; ox + refS.width <= searchS.width; ox++) {
      scores.push({ v: nccAt(searchS.data, searchS.width, refS.data, refS.width, refS.height, ox, oy), ox, oy });
    }
  }
  if (scores.length === 0) throw new Error('搜索域为空');
  scores.sort((a, b) => b.v - a.v);
  const best = scores[0];

  let second = -2;
  for (const s of scores) {
    if (Math.abs(s.ox - best.ox) <= 2 && Math.abs(s.oy - best.oy) <= 2) continue;
    second = s.v;
    break;
  }

  const cx = best.ox * factor;
  const cy = best.oy * factor;
  let fine = { v: -2, x: cx, y: cy };
  const x0 = Math.max(0, cx - win);
  const x1 = Math.min(searchImg.width - refImg.width, cx + win);
  const y0 = Math.max(0, cy - win);
  const y1 = Math.min(searchImg.height - refImg.height, cy + win);
  for (let oy = y0; oy <= y1; oy++) {
    for (let ox = x0; ox <= x1; ox++) {
      const v = nccAt(searchImg.data, searchImg.width, refImg.data, refImg.width, refImg.height, ox, oy);
      if (v > fine.v) fine = { v, x: ox, y: oy };
    }
  }

  return {
    x: fine.x,
    y: fine.y,
    ncc: fine.v,
    coarseNcc: best.v,
    secondPeak: second,
    peakRatio: second > 0 ? best.v / second : Infinity,
    positions: scores.length
  };
}

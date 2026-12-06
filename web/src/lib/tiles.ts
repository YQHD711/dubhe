/**
 * 瓦片层：URL 模板替换、LRU 缓存、并发上限、失败退避。
 *
 * 三条纪律：
 *   1. **URL 一律来自 provider.urlTemplate**（data/providers.yaml），这里不出现任何硬编码域名。
 *   2. **不设 img.crossOrigin**：我们只 drawImage 绘制，从不读像素（没有 getImageData），
 *      所以不需要 CORS。反过来设了 crossOrigin='anonymous' 而瓦片服务器没给 CORS 头，
 *      图片会直接加载失败——那才是真的白屏。将来若要做"点选地物"读像素，再单独处理。
 *   3. 并发有上限：浏览器对同一域名约 6 条连接，几十张瓦片同时请求会把关键请求（比如 /ws）挤后。
 */

import type { Provider } from './providers';
import { TILE_SIZE } from './geo';

export type TileState = 'loading' | 'ready' | 'error';

export interface TileEntry {
  /** 已就绪的图片；loading/error 时为 null */
  img: HTMLImageElement | null;
  state: TileState;
  url: string;
  /** 失败次数，用于退避 */
  attempts: number;
  /** 下一次允许重试的时间戳（performance.now 口径） */
  retryAt: number;
  /** LRU 时间戳 */
  lastUsed: number;
}

export interface TileStats {
  ready: number;
  pending: number;
  failed: number;
  cached: number;
  /** 累计发出的请求数（含重试）——用来判断是不是在疯狂重试 */
  requests: number;
}

/**
 * 把 provider 模板变成可以 <img src> 的地址。
 *
 * 支持两种占位符：
 *   {z} {x} {y}          —— 标准瓦片编号
 *   {1-4} / {0-3} 之类    —— 子域范围（高德的 webrd0{1-4} 就是这么写的），随机取一个，
 *                            避免所有请求打到同一台机器上
 *
 * tile_scheme: 实测 5 个端点全是 xyz，所以正常只会走 y 原样；tms 分支保留是为了
 * 将来换源时只改 provider 表、不改代码（PITFALLS C2 / REVIEW 2.2）。
 */
/**
 * 必应的 quadkey：把 (z,x,y) 逐位编码成一串 0-3 的数字。
 *
 * 每一位对应一个缩放层，从最深一层往浅一层取 x/y 的对应位：
 *   x 位为 1 -> +1，y 位为 1 -> +2，两者相加就是该位的数字。
 *
 * 必应是唯一用这套编号的源，所以这个函数只在 schemeType==='quadkey' 时被调用。
 */
export function quadkeyOf(z: number, x: number, y: number): string {
  let key = '';
  for (let i = z; i > 0; i--) {
    let digit = 0;
    const mask = 1 << (i - 1);
    if ((x & mask) !== 0) digit += 1;
    if ((y & mask) !== 0) digit += 2;
    key += String(digit);
  }
  return key;
}

function expandSubdomains(u: string): string {
  if (u.indexOf('{1-4}') !== -1 || /\{\d+-\d+\}/.test(u)) {
    return u.replace(/\{(\d+)-(\d+)\}/g, (_m, a: string, b: string) => {
      const lo = Number(a);
      const hi = Number(b);
      return String(lo + Math.floor(Math.random() * (hi - lo + 1)));
    });
  }
  return u;
}

function fillTemplate(template: string, provider: Provider, z: number, x: number, y: number): string {
  const u = expandSubdomains(template);
  if (provider.schemeType === 'quadkey') {
    return u.replace('{quadkey}', quadkeyOf(z, x, y));
  }
  const tileY = provider.tileScheme === 'tms' ? 2 ** z - 1 - y : y;
  return u.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(tileY));
}

/** 同一 (z,x,y) 的两张图：底图与叠加层 */
export type TileLayer = 'base' | 'overlay';

export function buildTileUrl(provider: Provider, z: number, x: number, y: number): string {
  return fillTemplate(provider.urlTemplate, provider, z, x, y);
}

/** 混合图的叠加层地址。没有 overlayTemplate 时返回 null。 */
export function buildOverlayUrl(provider: Provider, z: number, x: number, y: number): string | null {
  if (!provider.overlayTemplate) return null;
  return fillTemplate(provider.overlayTemplate, provider, z, x, y);
}

interface PendingJob {
  key: string;
  url: string;
  entry: TileEntry;
}

export interface TileCacheOptions {
  /** LRU 容量。iPad 一屏 4×5=20 张，留 384 足够容纳平移的历史 */
  maxEntries?: number;
  /** 同域名并发上限，6 与浏览器一致，留 2 条给别的请求 */
  maxConcurrent?: number;
  /** 失败重试次数 */
  maxAttempts?: number;
}

/**
 * 瓦片缓存。用 Map 的插入顺序做 LRU（命中时 delete + set 刷新顺序）。
 * 加载是异步的：get() 返回 undefined 表示"还没好，已排队"，渲染层这一帧跳过即可，
 * 下一帧再取。不要在渲染循环里 await。
 */
export class TileCache {
  private readonly entries = new Map<string, TileEntry>();
  private readonly queue: PendingJob[] = [];
  private readonly maxEntries: number;
  private readonly maxConcurrent: number;
  private readonly maxAttempts: number;
  private inflight = 0;
  private clock = 0;
  private reqCount = 0;
  private disposed = false;

  constructor(opts: TileCacheOptions = {}) {
    this.maxEntries = opts.maxEntries ?? 384;
    this.maxConcurrent = opts.maxConcurrent ?? 6;
    this.maxAttempts = opts.maxAttempts ?? 3;
  }

  private keyOf(provider: Provider, z: number, x: number, y: number, layer: TileLayer): string {
    // layer 进 key：混合图里底图与叠加层是同一个 (z,x,y) 的两张不同图片，
    // 不区分的话两者会互相顶掉。
    return provider.id + '/' + layer + '/' + z + '/' + x + '/' + y;
  }

  /**
   * 取一张瓦片。
   * @returns 已就绪的条目；未命中或仍在加载时返回 undefined（同时会在内部排队）
   */
  get(provider: Provider, z: number, x: number, y: number, layer: TileLayer = 'base'): TileEntry | undefined {
    const key = this.keyOf(provider, z, x, y, layer);
    this.clock++;
    let e = this.entries.get(key);

    if (e !== undefined) {
      e.lastUsed = this.clock;
      // 命中刷新 LRU 顺序
      this.entries.delete(key);
      this.entries.set(key, e);
      if (e.state === 'ready') return e;
      return undefined;
    }

    if (this.entries.size >= this.maxEntries) this.evictOne();

    const url =
      layer === 'overlay'
        ? (buildOverlayUrl(provider, z, x, y) ?? buildTileUrl(provider, z, x, y))
        : buildTileUrl(provider, z, x, y);
    e = { img: null, state: 'loading', url, attempts: 0, retryAt: 0, lastUsed: this.clock };
    this.entries.set(key, e);
    this.queue.push({ key, url, entry: e });
    this.pump();
    return undefined;
  }

  /** 处理到期可以重试的失败瓦片（渲染循环里每帧调一次，很便宜） */
  tick(now: number): void {
    if (this.queue.length === 0 && this.inflight >= this.maxConcurrent) return;
    if (this.queue.length > 0) this.pump();
    // 退避重试：只扫错误条目，数量通常个位数
    if (this.clock % 30 === 0) {
      for (const [key, e] of this.entries) {
        if (e.state === 'error' && e.retryAt > 0 && now >= e.retryAt && e.attempts < this.maxAttempts) {
          e.state = 'loading';
          e.retryAt = 0;
          this.queue.push({ key, url: e.url, entry: e });
        }
      }
    }
  }

  private evictOne(): void {
    // Map 的第一个就是最久没用的
    const first = this.entries.keys().next();
    if (first.done) return;
    const e = this.entries.get(first.value);
    if (e && e.state === 'loading') {
      // 正在下载的先不淘汰，淘汰第二老的，避免把队列搞乱
      let i = 0;
      for (const k of this.entries.keys()) {
        if (i++ === 1) {
          this.entries.delete(k);
          return;
        }
      }
      return;
    }
    this.entries.delete(first.value);
  }

  private pump(): void {
    if (this.disposed) return;
    while (this.inflight < this.maxConcurrent && this.queue.length > 0) {
      const job = this.queue.shift();
      if (!job) break;
      if (job.entry.state !== 'loading') continue;
      this.load(job);
    }
  }

  private load(job: PendingJob): void {
    this.inflight++;
    this.reqCount++;
    const img = new Image();
    img.decoding = 'async';
    // 刻意不设 crossOrigin，见文件头注释 2)
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      this.inflight--;
      if (ok) {
        job.entry.img = img;
        job.entry.state = 'ready';
      } else {
        job.entry.attempts++;
        job.entry.state = 'error';
        // 指数退避：400ms、800ms、1600ms
        job.entry.retryAt = performance.now() + 400 * 2 ** (job.entry.attempts - 1);
      }
      this.pump();
    };
    img.onload = () => done(true);
    img.onerror = () => done(false);
    img.src = job.url;
  }

  get stats(): TileStats {
    let ready = 0;
    let pending = 0;
    let failed = 0;
    for (const e of this.entries.values()) {
      if (e.state === 'ready') ready++;
      else if (e.state === 'loading') pending++;
      else failed++;
    }
    return { ready, pending, failed, cached: this.entries.size, requests: this.reqCount };
  }

  dispose(): void {
    this.disposed = true;
    this.queue.length = 0;
    for (const e of this.entries.values()) {
      if (e.img) e.img.onload = e.img.onerror = null;
    }
    this.entries.clear();
  }
}

export { TILE_SIZE };

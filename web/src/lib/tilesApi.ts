/**
 * 瓦片缓存的后端接口（crates/server/src/tiles.rs）。
 *
 * 为什么统计/清空/刷新走 HTTP 而不是 Service Worker：缓存本体在**后端磁盘**上
 * （`data/tiles/<provider>/<z>/<x>/<y>.<ext>`），浏览器这边已经没有可统计的东西了。
 * 把这三件事从前端挪走，也顺带消掉了「SW 版本更新 / 配额被回收 / 隐私模式不可用」
 * 这一类只在用户机器上偶发的故障。
 */

export interface TileCacheLevel {
  /** 缩放等级；-1 = 认不出来 */
  z: number;
  tiles: number;
}

export interface TileCacheSource {
  /** 地图源 id（providers.yaml 里的 id） */
  site: string;
  tiles: number;
  levels: TileCacheLevel[];
}

export interface TileCacheStats {
  total: number;
  bytes: number;
  sources: TileCacheSource[];
  /** 后端计数：命中 / 未命中 / 失败 / 预取成功 */
  hits: number;
  misses: number;
  failed: number;
  prefetched: number;
}

const EMPTY: TileCacheStats = {
  total: 0,
  bytes: 0,
  sources: [],
  hits: 0,
  misses: 0,
  failed: 0,
  prefetched: 0
};

export async function tileCacheStats(): Promise<TileCacheStats> {
  try {
    const r = await fetch('/tiles/stats', { cache: 'no-store' });
    if (!r.ok) return EMPTY;
    const j = (await r.json()) as Partial<TileCacheStats>;
    return { ...EMPTY, ...j };
  } catch {
    return EMPTY;
  }
}

/**
 * 清空磁盘缓存。
 *
 * 必须带 confirm: 'tiles'：后端会拒掉没有这个字段的请求。
 * 这**不是**多余的一道 —— 删缓存不可撤销，而这些瓦片是用户一个区域一个区域
 * 浏览出来的，现场没网时删掉就等于那几片地再看不了了。
 *
 * 后端会先把目录移到 data/tiles/.trash 再返回，所以误删还能手工找回。
 */
export async function clearTileCache(): Promise<{ removed: number; trash: string }> {
  try {
    const r = await fetch('/tiles/clear', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: 'tiles' })
    });
    if (!r.ok) return { removed: 0, trash: '' };
    const j = (await r.json()) as { removed?: number; trash?: string };
    return { removed: j.removed ?? 0, trash: j.trash ?? '' };
  } catch {
    return { removed: 0, trash: '' };
  }
}

/**
 * 把所有瓦片标成过期。
 *
 * 不清空：清空了当前视野会先变空白再一张张补回来。标过期之后，
 * 下次访问同一张时后端先给旧图、同时后台重下，用户看不到空窗。
 */
export async function refreshTileCache(): Promise<void> {
  try {
    await fetch('/tiles/refresh', { method: 'POST' });
  } catch {
    /* 离线/后端没起：无害 */
  }
}

/** 人可读的体积 */
export function formatBytes(n: number): string {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

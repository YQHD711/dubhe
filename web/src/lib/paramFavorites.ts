/**
 * 参数收藏（Favorites）的纯逻辑存储层。
 *
 * 设计取舍：
 *   * 收藏按**参数名全局**保存（跨机型/固件共用同一份名单，与 QGroundControl 的习惯相近），
 *     不按机型/固件拆分；不在当前参数表里的名字由面板忽略并提示。
 *   * 比较与持久化统一用「去首尾空白 + 转大写」规范化：飞控参数名本身是大写，
 *     但用户/旧数据里出现小写或空白时也能正确命中。
 *   * localStorage 不可用、内容损坏或读写抛异常时都退化为**内存集合**：
 *     本次会话里收藏/取消收藏照常可用，只是无法跨刷新保留。
 *   * 纯函数（parse/list/isFavorite/toggleFavorite）不碰全局；读写在 loadFavorites /
 *     saveFavorites 里做，且所有异常都在边界吞掉。面板使用 createParamFavoritesStore。
 */

/** 项目约定的 localStorage key 前缀：rgcs. */
export const PARAM_FAVORITES_KEY = 'rgcs.paramFavorites';

/** 只依赖 getItem/setItem，便于测试注入假存储。 */
export interface FavoritesStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * 规范化参数名：去首尾空白并统一大写。
 * 空串/纯空白返回空串（调用方据此忽略无效名字）。
 */
export function normalizeParamName(name: string): string {
  if (typeof name !== 'string') return '';
  return name.trim().toUpperCase();
}

/**
 * 解析 localStorage 里读到的原始字符串。
 * 损坏 JSON、非数组、数组里的非字符串项、空字符串项、重复项全部容错：
 * 能认出的有效名字保留，其余忽略。
 */
export function parseFavorites(raw: string | null | undefined): Set<string> {
  const out = new Set<string>();
  if (typeof raw !== 'string' || raw.trim() === '') return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!Array.isArray(parsed)) return out;
  for (const item of parsed) {
    if (typeof item !== 'string') continue;
    const name = normalizeParamName(item);
    if (name !== '') out.add(name);
  }
  return out;
}

/** 收藏名单 → 稳定排序的字符串数组（规范化、去重、字典序）。 */
export function listFavorites(names: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const raw of names) {
    if (typeof raw !== 'string') continue;
    const name = normalizeParamName(raw);
    if (name !== '') out.add(name);
  }
  return Array.from(out).sort();
}

/** 某参数是否在收藏名单里（大小写不敏感）。 */
export function isFavorite(names: Iterable<string>, name: string): boolean {
  const target = normalizeParamName(name);
  if (target === '') return false;
  if (names instanceof Set) return names.has(target);
  for (const raw of names) {
    if (typeof raw === 'string' && normalizeParamName(raw) === target) return true;
  }
  return false;
}

/**
 * 纯函数 toggle：返回**新集合**，不修改传入的集合。
 * 已收藏则移除，未收藏则加入；名字先规范化，无效名字不改变名单（但仍返回规范化副本）。
 */
export function toggleFavorite(names: Iterable<string>, name: string): Set<string> {
  const next = new Set<string>();
  for (const raw of names) {
    if (typeof raw !== 'string') continue;
    const normalized = normalizeParamName(raw);
    if (normalized !== '') next.add(normalized);
  }
  const target = normalizeParamName(name);
  if (target !== '') {
    if (next.has(target)) next.delete(target);
    else next.add(target);
  }
  return next;
}

/** 取浏览器 localStorage；不可访问/方法缺失时返回 null（绝不抛出）。 */
function detectLocalStorage(): FavoritesStorage | null {
  try {
    const storage = globalThis.localStorage as FavoritesStorage | null | undefined;
    if (storage === null || storage === undefined) return null;
    if (typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') return null;
    return storage;
  } catch {
    return null;
  }
}

/**
 * 从 storage 读收藏；不传 storage 时安全地尝试 localStorage。
 * 存储不存在、getItem 抛异常、内容损坏都返回空集合，不抛出。
 */
export function loadFavorites(storage?: FavoritesStorage | null): Set<string> {
  const target = storage === undefined ? detectLocalStorage() : storage;
  if (target === null || target === undefined) return new Set();
  try {
    return parseFavorites(target.getItem(PARAM_FAVORITES_KEY));
  } catch {
    return new Set();
  }
}

/**
 * 把收藏写入 storage（稳定排序、去重、规范化）。
 * 返回是否持久化成功；storage 不可用或 setItem 抛异常（如隐私模式/配额满）返回 false。
 */
export function saveFavorites(names: Iterable<string>, storage?: FavoritesStorage | null): boolean {
  const target = storage === undefined ? detectLocalStorage() : storage;
  if (target === null || target === undefined) return false;
  try {
    target.setItem(PARAM_FAVORITES_KEY, JSON.stringify(listFavorites(names)));
    return true;
  } catch {
    return false;
  }
}

export interface ParamFavoritesStore {
  /** 从存储重新读取，更新内存镜像并返回副本。 */
  load(): Set<string>;
  /** 切换收藏：先改内存，再尽力持久化；返回新集合副本。 */
  toggle(name: string): Set<string>;
  /** 查询当前（内存镜像）是否已收藏。 */
  isFavorite(name: string): boolean;
  /** 当前收藏名单（规范化、去重、字典序）。 */
  list(): string[];
  /** 当前全部收藏的副本。 */
  all(): Set<string>;
}

/**
 * 带内存镜像的收藏存储。
 *
 * localStorage 抛异常/不可用时内存镜像仍然有效：toggle 后 isFavorite/list 立即反映；
 * 持久化失败只意味着刷新后丢失，不影响本次会话。storage 省略时自动探测 localStorage；
 * 显式传 null 可用于纯内存模式或测试。
 */
export function createParamFavoritesStore(storage?: FavoritesStorage | null): ParamFavoritesStore {
  let names = new Set<string>();
  let hydrated = false;

  const resolve = (): FavoritesStorage | null => (storage === undefined ? detectLocalStorage() : storage);

  function ensureLoaded(): void {
    if (hydrated) return;
    names = loadFavorites(resolve());
    hydrated = true;
  }

  return {
    load(): Set<string> {
      names = loadFavorites(resolve());
      hydrated = true;
      return new Set(names);
    },
    toggle(name: string): Set<string> {
      ensureLoaded();
      names = toggleFavorite(names, name);
      // 写失败不影响内存集合（saveFavorites 内部已容错，这里再兜一层）
      saveFavorites(names, resolve());
      return new Set(names);
    },
    isFavorite(name: string): boolean {
      ensureLoaded();
      return isFavorite(names, name);
    },
    list(): string[] {
      ensureLoaded();
      return listFavorites(names);
    },
    all(): Set<string> {
      ensureLoaded();
      return new Set(names);
    }
  };
}

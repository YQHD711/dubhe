/**
 * 布局持久化：localStorage + URL 参数。
 *
 * 优先级（从高到低）：
 *   1. ?layout=<base64>  —— 分享链接，别人打开就是你的布局，不污染他的本地存储
 *   2. localStorage      —— 自己的上一次布局
 *   3. 预设              —— 都没有就用"飞行"
 *
 * 写 localStorage 时用 try/catch：Safari 隐私模式 / 配额满都会抛，
 * 布局丢一次能忍，页面崩了不能忍。
 */

import type { LayoutDoc } from './types';
import { decodeLayout, encodeLayout, validateLayout } from './layout';

const STORAGE_KEY = 'rgcs.layout.v1';

export function loadFromUrl(search: string): LayoutDoc | null {
  const raw = new URLSearchParams(search).get('layout');
  if (raw === null || raw === '') return null;
  return decodeLayout(raw);
}

export function shareUrl(doc: LayoutDoc, search: string): string {
  const params = new URLSearchParams(search);
  params.set('layout', encodeLayout(doc));
  return location.origin + location.pathname + '?' + params.toString();
}

export function loadFromStorage(): LayoutDoc | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === null) return null;
    return validateLayout(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function saveToStorage(doc: LayoutDoc): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(doc));
  } catch {
    /* 隐私模式 / 配额满：放弃持久化，不影响当前会话 */
  }
}

export function clearStorage(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* 同上 */
  }
}
// ---------------------------------------------------------------------------
// 每套预设各自的编辑存档
// ---------------------------------------------------------------------------
//
// 为什么需要：`rgcs.layout` 只存**当前**这一份。用户把「飞行」调成自己喜欢的样子再
// 切到「规划」，切回来时 `preset.build()` 会重建默认值 —— 他刚才的编辑没了。
// 这里按预设 id 各存一份，切回来就恢复；「重置」只清当前这套。

const PRESETS_KEY = 'rgcs.presets.v1';
const CURRENT_KEY = 'rgcs.presetId.v1';

type PresetMap = Record<string, LayoutDoc>;

function readPresetMap(): PresetMap {
  try {
    const raw = window.localStorage.getItem(PRESETS_KEY);
    if (raw === null) return {};
    const obj: unknown = JSON.parse(raw);
    if (obj === null || typeof obj !== 'object') return {};
    const out: PresetMap = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const doc = validateLayout(v);
      if (doc !== null) out[k] = doc;
    }
    return out;
  } catch {
    return {};
  }
}

/** 某套预设的编辑存档（没有就返回 null，调用方回退到 `preset.build()`） */
export function loadPresetLayout(id: string): LayoutDoc | null {
  return readPresetMap()[id] ?? null;
}

export function savePresetLayout(id: string, doc: LayoutDoc): void {
  try {
    const map = readPresetMap();
    map[id] = doc;
    window.localStorage.setItem(PRESETS_KEY, JSON.stringify(map));
  } catch {
    /* 配额满：放弃，不影响当前会话 */
  }
}

export function clearPresetLayout(id: string): void {
  try {
    const map = readPresetMap();
    delete map[id];
    window.localStorage.setItem(PRESETS_KEY, JSON.stringify(map));
  } catch {
    /* 同上 */
  }
}

/** 最近一次用的预设 id（刷新后据此恢复「编辑的是哪一套」） */
export function loadCurrentPresetId(): string | null {
  try {
    return window.localStorage.getItem(CURRENT_KEY);
  } catch {
    return null;
  }
}

export function saveCurrentPresetId(id: string | null): void {
  try {
    if (id === null) window.localStorage.removeItem(CURRENT_KEY);
    else window.localStorage.setItem(CURRENT_KEY, id);
  } catch {
    /* 同上 */
  }
}

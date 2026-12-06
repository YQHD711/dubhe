/**
 * 面板帧率注册表。
 *
 * 为什么需要它：每个高频面板自己知道自己的 fps（hud/map 内部各有一个统计窗口），
 * 但面板外壳（标题栏）要显示它。直接让外壳去 rAF 里数帧是不准的（外壳不画东西）。
 * 所以面板 onMount 时把自己的 fps getter 注册进来，外壳用 5 Hz 定时器读——低频、零成本。
 *
 * 严格来说这里存的是**函数引用**而不是数据，fps 值本身不进 Svelte 响应式状态。
 */

const getters = new Map<string, () => number>();

export function registerPanelFps(panelId: string, get: () => number): () => void {
  getters.set(panelId, get);
  return () => {
    if (getters.get(panelId) === get) getters.delete(panelId);
  };
}

export function readPanelFps(panelId: string): number | null {
  const g = getters.get(panelId);
  return g === undefined ? null : g();
}

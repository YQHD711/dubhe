/**
 * 地图视图的共享状态（跨面板）。
 *
 * 为什么需要它：RTK 的 GGA 可以选择用「地图中心」或「地图上选的点」，
 * 而地图在另一个面板里。Svelte 的跨组件通信只有两条路——props 或 store，
 * 面板之间没有父子关系，所以用 store。
 *
 * 只放这几个坐标，不放高频数据：center 由用户拖动触发（低频），
 * picked 由右键选点触发（更低频）。
 */

export const mapView = $state({
  /** 地图中心（WGS84），拖动/缩放后更新 */
  centerLat: 0,
  centerLon: 0,
  centerZoom: 0,
  /** 用户在地图上右键选定的点（没有则为 null） */
  pickedLat: null as number | null,
  pickedLon: null as number | null,
  /** 地图是否至少初始化过一次（没有的话 GGA 不能用地图中心） */
  ready: false,
  /** 一次性定位请求：请求方设一个非 null 值，地图消费后不用清（靠 seq 去重） */
  focusLat: null as number | null,
  focusLon: null as number | null,
  focusZoom: 16,
  focusSeq: 0
});

{
  const p = loadPicked();
  if (p !== null) {
    mapView.pickedLat = p.lat;
    mapView.pickedLon = p.lon;
  }
}

export function noteMapCenter(lat: number, lon: number, zoom: number): void {
  mapView.centerLat = lat;
  mapView.centerLon = lon;
  mapView.centerZoom = zoom;
  mapView.ready = true;
}

const PICK_KEY = 'rgcs.map.picked';

function loadPicked(): { lat: number; lon: number } | null {
  try {
    const raw = localStorage.getItem(PICK_KEY);
    if (raw === null) return null;
    const v = JSON.parse(raw) as { lat?: number; lon?: number };
    if (typeof v.lat !== 'number' || typeof v.lon !== 'number') return null;
    if (Math.abs(v.lat) > 90 || Math.abs(v.lon) > 180) return null;
    return { lat: v.lat, lon: v.lon };
  } catch {
    return null;
  }
}

/**
 * 记录地图上选定点。
 *
 * **必须持久化**：这个点会被当作 GGA 上报位置，刷新一次就丢的话，
 * 用户下次连接时上报的又是别处，VRS 生成的虚拟基准站也跟着跑。
 */
export function noteMapPicked(lat: number, lon: number): void {
  mapView.pickedLat = lat;
  mapView.pickedLon = lon;
  try {
    localStorage.setItem(PICK_KEY, JSON.stringify({ lat, lon }));
  } catch {
    /* 隐私模式：忽略 */
  }
}

export function clearMapPicked(): void {
  mapView.pickedLat = null;
  mapView.pickedLon = null;
  try {
    localStorage.removeItem(PICK_KEY);
  } catch {
    /* 忽略 */
  }
}

/** 请求地图移到某个坐标。用地板自增的 seq 去重，地图消费时对比 seq。 */
export function requestMapFocus(lat: number, lon: number, zoom = 16): void {
  mapView.focusLat = lat;
  mapView.focusLon = lon;
  mapView.focusZoom = zoom;
  mapView.focusSeq += 1;
}

<script lang="ts">
  /**
   * GeofenceGenerator 原生视图：多边形/圆坐标输入 → 校验、简化、面积/质心、SVG 预览与 RGCS 围栏导出。
   *
   * 对应 crates/logtools/src/geofence_generator.rs 的结果 schema（schema=1, kind="geofence_generator"）。
   * 无日志也可用（纯坐标）；当前日志为 DataFlash .bin 时可启用「日志 GPS 轨迹凸包」或以日志定位为圆心。
   * 导出三种形式：.waypoints（QGC WPL 110，含洞/排除/圆）、rgcs_polygon（fence.polygon.set JSON）、
   * 伴随 .param（仅 FENCE_ENABLE / FENCE_TYPE）。写飞控仍走既有参数确认/围栏上传流程，本视图不自动写。
   */
  import { onDestroy } from 'svelte';
  import { analysisState, runAnalysis, cancelAnalysis } from '../../analysisFeed.svelte.ts';
  import { copyText, downloadText, parseParamText } from './analysisExport';
  import { buildParamChanges, writeParamChanges, type WriteOutcome } from './analysisParamApply';

  let { logPath, logKind }: { logPath: string; logKind: string } = $props();

  // ---------- 结果 schema 类型（字段均可选：后端保证形状，前端对缺失容错） ----------
  interface LatLon {
    lat: number;
    lon: number;
  }
  interface Bbox {
    south?: number;
    west?: number;
    north?: number;
    east?: number;
  }
  interface InputMetrics {
    type?: string;
    outer_vertex_count?: number;
    hole_count?: number;
    vertex_count?: number;
    area_m2?: number;
    perimeter_m?: number;
    centroid?: LatLon | null;
    bbox?: Bbox;
    self_intersection?: boolean;
    self_intersection_location?: Record<string, unknown> | null;
    holes_inside_outer?: boolean | null;
    center?: LatLon;
    radius_m?: number;
    center_source?: string;
  }
  interface RingOut {
    role?: string;
    index?: number;
    kind?: string;
    vertex_count?: number;
    area_m2?: number;
    centroid?: LatLon | null;
    self_intersection?: boolean;
    vertices?: LatLon[];
    circle?: { center?: LatLon; radius_m?: number };
  }
  interface SimplifiedGeom {
    type?: string;
    vertex_count?: number;
    area_m2?: number;
    perimeter_m?: number;
    centroid?: LatLon | null;
    bbox?: Bbox;
    self_intersection?: boolean;
    errors?: string[];
    circle?: { center?: LatLon; radius_m?: number } | null;
    vertices?: LatLon[];
    holes?: LatLon[][];
    hole_circles?: { center?: LatLon; radius_m?: number }[];
    rings?: RingOut[];
  }
  interface GeomOut {
    index?: number;
    name?: string;
    role?: string;
    source?: string;
    valid?: boolean;
    errors?: string[];
    warnings?: string[];
    input?: InputMetrics;
    simplified?: SimplifiedGeom | null;
  }
  interface Summary {
    geometry_count?: number;
    inclusion_count?: number;
    exclusion_count?: number;
    polygon_count?: number;
    circle_count?: number;
    input_valid?: boolean;
    simplified_valid?: boolean;
    simplification_applied?: boolean;
    circle_conversion_count?: number;
    input_vertex_count?: number;
    output_vertex_count?: number;
    output_polygon_ring_count?: number;
    output_circle_count?: number;
    waypoints_item_count?: number;
    input_inclusion_area_m2?: number;
    input_exclusion_area_m2?: number;
    input_net_area_m2?: number;
    output_inclusion_area_m2?: number;
    output_exclusion_area_m2?: number;
    output_net_area_m2?: number;
    centroid?: LatLon | null;
    output_centroid?: LatLon | null;
    self_intersection?: boolean;
  }
  interface ExportOut {
    waypoints_file_name?: string;
    waypoints_item_count?: number;
    waypoints_text?: string | null;
    param_file_name?: string;
    param_text?: string | null;
    params?: { name?: string; value?: number }[];
    fence_type_mask?: number | null;
    param_notes?: string[];
    rgcs_polygon?: { type?: string; return_point?: LatLon; vertices?: LatLon[] } | null;
    rgcs_polygon_source?: string | null;
    rgcs_polygon_notes?: string[];
    return_point?: LatLon | null;
    return_point_source?: string | null;
    return_point_inside?: boolean | null;
  }
  interface TrackInfo {
    point_count?: number;
    message?: string;
    first_fix_s?: number;
    last_fix_s?: number;
    window_start_s?: number;
    window_end_s?: number;
  }
  interface InputsEcho {
    simplify?: boolean;
    area_threshold_m2?: number;
    min_nodes?: number;
    max_nodes?: number;
    legacy_rotation?: boolean;
    circle_polygon_segments?: number;
    file_name?: string;
    inclusion_default?: boolean;
    return_point?: LatLon | null;
    log_used?: boolean;
    log_kind?: string | null;
    log_anchor?: { lat?: number; lon?: number; source?: string } | null;
    log_track?: TrackInfo | null;
  }
  interface GeoData {
    schema?: number;
    kind?: string;
    valid?: boolean;
    inputs?: InputsEcho;
    geometries?: GeomOut[];
    summary?: Summary;
    export?: ExportOut;
    warnings?: string[];
  }

  // ---------- 输入状态 ----------
  let verticesText = $state('');
  let circlesText = $state('');
  let simplify = $state(true);
  let areaThreshold = $state<string | number>(100);
  let minNodes = $state<string | number>(50);
  let maxNodes = $state<string | number>(250);
  let circleSegments = $state<string | number>(36);
  let legacyRotation = $state(true);
  let fileName = $state('geofence');
  let returnPoint = $state('');
  let logTrack = $state(false);
  let trackStart = $state<string | number>('');
  let trackEnd = $state<string | number>('');
  let note = $state('');
  let inputError = $state('');

  // ---------- 送入参数（仅 FENCE_ENABLE / FENCE_TYPE，显式确认 + 串行回执） ----------
  let showApply = $state(false);
  let applying = $state(false);
  let applyDone = $state(0);
  let applyTotal = $state(0);
  let applyError = $state('');
  let applyOk = $state(false);
  let stopRequested = $state(false);
  let applyOutcome = $state<WriteOutcome | null>(null);

  const job = $derived(
    analysisState.current['geofence_generator']
      ? analysisState.jobs[analysisState.current['geofence_generator']]
      : undefined
  );
  const data = $derived(job && job.status === 'done' ? (job.result as unknown as GeoData) : null);
  const canUseLog = $derived(logKind === 'dataflash' && logPath !== '');
  const summary = $derived(data?.summary ?? null);
  const geoms = $derived(data?.geometries ?? []);
  const ex = $derived(data?.export ?? null);
  const outputReady = $derived(data?.valid === true);
  const preview = $derived(buildPreview(data));
  const rgcsJson = $derived(ex?.rgcs_polygon ? JSON.stringify(ex.rgcs_polygon, null, 2) : '');
  const paramChanges = $derived(
    buildParamChanges(Object.fromEntries(parseParamText(ex?.param_text ?? '').map((p) => [p.name, p.value])))
  );
  const changedCount = $derived(paramChanges.filter((c) => c.changed).length);
  const baseName = $derived(data?.inputs?.file_name || 'geofence');

  onDestroy(() => {
    cancelAnalysis('geofence_generator');
  });

  // ---------- 小工具 ----------
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

  function numOf(v: unknown): number | null {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  }

  type NumOrBad = number | null | 'bad';
  function numField(v: string | number): NumOrBad {
    if (typeof v === 'number') return Number.isFinite(v) ? v : 'bad';
    if (v.trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : 'bad';
  }
  function intField(v: string | number): NumOrBad {
    const n = numField(v);
    return typeof n === 'number' ? (Number.isInteger(n) ? n : 'bad') : n;
  }

  function fmtNum(v: number | null | undefined, d = 2): string {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  function fmtParam(v: number | null | undefined): string {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    return String(Number.isInteger(v) ? v : Number(v.toFixed(4)));
  }
  function fmtSec(v: number | null | undefined): string {
    return v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(1);
  }
  function latlonText(p: LatLon | null | undefined, d = 6): string {
    return p && Number.isFinite(p.lat) && Number.isFinite(p.lon) ? p.lat.toFixed(d) + ', ' + p.lon.toFixed(d) : '—';
  }

  const ROLE_LABEL: Record<string, string> = { inclusion: '包含', exclusion: '排除' };
  const SOURCE_LABEL: Record<string, string> = { polygon: '多边形', circle: '圆', log_track: '日志轨迹凸包' };
  const TYPE_LABEL: Record<string, string> = { polygon: '多边形', circle: '圆' };
  const ANCHOR_LABEL: Record<string, string> = { home: 'HOME', gps: 'GPS', pos: 'POS' };
  const RETURN_SOURCE_LABEL: Record<string, string> = {
    params: '显式指定',
    centroid: '面积质心',
    vertex_mean: '顶点均值',
    interior_scan: '扫描线内点',
    params_outside_fallback: '显式点在围栏外 → 自动内点',
    circle_center: '圆心',
    outer_vertex_fallback: '外环首顶点'
  };
  function roleLabel(v: string | undefined): string {
    return ROLE_LABEL[v ?? ''] ?? v ?? '—';
  }
  function sourceLabel(v: string | undefined): string {
    return SOURCE_LABEL[v ?? ''] ?? v ?? '—';
  }
  function typeLabel(v: string | undefined): string {
    return TYPE_LABEL[v ?? ''] ?? v ?? '—';
  }
  function returnSourceLabel(v: string | null | undefined): string {
    return v ? (RETURN_SOURCE_LABEL[v] ?? v) : '—';
  }
  function simplifiedLabel(sg: SimplifiedGeom | null | undefined): string {
    if (!sg) return '—';
    if (sg.type === 'circle') return '圆 r=' + fmtNum(sg.circle?.radius_m, 2) + ' m';
    const parts = [(sg.vertex_count ?? 0) + ' 顶点'];
    if ((sg.holes?.length ?? 0) > 0) parts.push((sg.holes?.length ?? 0) + ' 洞');
    if ((sg.hole_circles?.length ?? 0) > 0) parts.push((sg.hole_circles?.length ?? 0) + ' 圆洞');
    return parts.join(' · ');
  }

  // ---------- 输入解析（纯文本 / JSON / GeoJSON） ----------
  interface PolySpec {
    vertices: unknown;
    holes?: unknown;
    inclusion?: boolean;
    name?: string;
  }
  interface CircleSpec {
    center?: unknown;
    radius_m?: number;
    inclusion?: boolean;
    name?: string;
  }
  interface GeomSpec {
    polygons: PolySpec[];
    circles: CircleSpec[];
  }

  function parsePointLines(text: string, what: string): LatLon[] {
    const out: LatLon[] = [];
    let ln = 0;
    for (const raw of text.split(/\r?\n/)) {
      ln += 1;
      const line = raw.replace(/#.*$/, '').trim();
      if (line === '') continue;
      const parts = line.split(/[,\s;]+/).filter(Boolean);
      if (parts.length !== 2) throw new Error(what + '第 ' + ln + ' 行应为 "lat,lon" 两个数字：' + raw.trim());
      const lat = Number(parts[0]);
      const lon = Number(parts[1]);
      if (!Number.isFinite(lat) || !Number.isFinite(lon))
        throw new Error(what + '第 ' + ln + ' 行不是有效数字：' + raw.trim());
      out.push({ lat, lon });
    }
    return out;
  }

  function geoRing(ring: unknown, where: string): LatLon[] {
    if (!Array.isArray(ring)) throw new Error(where + ' 必须是 [lon,lat] 坐标数组');
    return ring.map((pt, i) => {
      if (!Array.isArray(pt) || pt.length < 2) throw new Error(where + '[' + i + '] 必须是 [lon,lat]');
      const lon = numOf(pt[0]);
      const lat = numOf(pt[1]);
      if (lon === null || lat === null) throw new Error(where + '[' + i + '] 的经纬度不是数字');
      return { lat, lon };
    });
  }

  /** GeoJSON（坐标顺序 [lon,lat]）→ 多边形规格；支持 Feature/FeatureCollection/Polygon/MultiPolygon/GeometryCollection。 */
  function geoJsonGeometry(g: unknown, spec: GeomSpec, depth = 0): boolean {
    if (!isObj(g) || depth > 8) return false;
    const type = typeof g.type === 'string' ? g.type : '';
    if (type === 'Feature') return geoJsonGeometry(g.geometry, spec, depth + 1);
    if (type === 'GeometryCollection') {
      let any = false;
      if (Array.isArray(g.geometries))
        for (const sub of g.geometries) any = geoJsonGeometry(sub, spec, depth + 1) || any;
      return any;
    }
    if (type === 'FeatureCollection') {
      let any = false;
      if (Array.isArray(g.features)) for (const f of g.features) any = geoJsonGeometry(f, spec, depth + 1) || any;
      return any;
    }
    if (type === 'Polygon') {
      if (!Array.isArray(g.coordinates) || g.coordinates.length === 0)
        throw new Error('GeoJSON Polygon 缺少 coordinates');
      const outer = geoRing(g.coordinates[0], 'GeoJSON 外环');
      const holes = g.coordinates.slice(1).map((r, i) => geoRing(r, 'GeoJSON 洞 ' + (i + 1)));
      spec.polygons.push({ vertices: outer, holes: holes.length > 0 ? holes : undefined });
      return true;
    }
    if (type === 'MultiPolygon') {
      if (!Array.isArray(g.coordinates)) throw new Error('GeoJSON MultiPolygon 缺少 coordinates');
      let any = false;
      for (let i = 0; i < g.coordinates.length; i++) {
        const poly = g.coordinates[i];
        if (!Array.isArray(poly) || poly.length === 0) continue;
        const outer = geoRing(poly[0], 'GeoJSON MultiPolygon[' + i + '] 外环');
        const holes = poly.slice(1).map((r, k) => geoRing(r, 'GeoJSON MultiPolygon[' + i + '] 洞 ' + (k + 1)));
        spec.polygons.push({ vertices: outer, holes: holes.length > 0 ? holes : undefined });
        any = true;
      }
      return any;
    }
    return false;
  }

  function circlesFromJson(arr: unknown[], label: string): CircleSpec[] {
    return arr.map((el, i) => {
      if (!isObj(el)) throw new Error(label + '第 ' + (i + 1) + ' 项必须是对象（含 center/radius_m）');
      const c: CircleSpec = {};
      if ('center' in el && el.center !== null && el.center !== undefined) c.center = el.center;
      const r = numOf(el.radius_m);
      if (r !== null) c.radius_m = r;
      if (typeof el.inclusion === 'boolean') c.inclusion = el.inclusion;
      if (typeof el.name === 'string') c.name = el.name;
      return c;
    });
  }

  /** 圆列表文本：每行「半径」或「lat,lon,半径」，可追加「排除」/「包含」；也可粘贴 JSON 数组。 */
  function parseCircleLines(text: string): CircleSpec[] {
    const out: CircleSpec[] = [];
    let ln = 0;
    for (const raw of text.split(/\r?\n/)) {
      ln += 1;
      const line = raw.replace(/#.*$/, '').trim();
      if (line === '') continue;
      const tokens = line.split(/[,\s;]+/).filter(Boolean);
      let inclusion = true;
      if (tokens.length > 1) {
        const last = tokens[tokens.length - 1].toLowerCase();
        if (['排除', '排除区', 'exclude', 'exclusion', 'excl'].includes(last)) {
          inclusion = false;
          tokens.pop();
        } else if (['包含', 'include', 'inclusion', 'incl'].includes(last)) {
          tokens.pop();
        }
      }
      const nums = tokens.map(Number);
      if (nums.some((n) => !Number.isFinite(n))) {
        throw new Error('圆列表第 ' + ln + ' 行应为 "半径" 或 "lat,lon,半径"（可加 排除）：' + raw.trim());
      }
      if (nums.length === 1) {
        out.push({ center: 'log', radius_m: nums[0], inclusion });
      } else if (nums.length === 3) {
        out.push({ center: { lat: nums[0], lon: nums[1] }, radius_m: nums[2], inclusion });
      } else {
        throw new Error('圆列表第 ' + ln + ' 行应为 "半径（米）" 或 "lat,lon,半径（米）"（可加 排除）：' + raw.trim());
      }
    }
    return out;
  }

  function parseInputs(vertices: string, circles: string): GeomSpec {
    const spec: GeomSpec = { polygons: [], circles: [] };
    const vt = vertices.trim();
    if (vt !== '') {
      if (vt.startsWith('[') || vt.startsWith('{')) {
        let v: unknown;
        try {
          v = JSON.parse(vt);
        } catch (e) {
          throw new Error('顶点 JSON 解析失败：' + (e instanceof Error ? e.message : String(e)));
        }
        if (isObj(v) && (Array.isArray(v.polygons) || Array.isArray(v.circles))) {
          if (Array.isArray(v.polygons)) {
            v.polygons.forEach((p, i) => {
              if (!isObj(p)) throw new Error('polygons[' + i + '] 必须是对象（含 vertices）');
              const poly: PolySpec = { vertices: p.vertices };
              if (p.holes !== undefined) poly.holes = p.holes;
              if (typeof p.inclusion === 'boolean') poly.inclusion = p.inclusion;
              if (typeof p.name === 'string') poly.name = p.name;
              spec.polygons.push(poly);
            });
          }
          if (Array.isArray(v.circles)) spec.circles.push(...circlesFromJson(v.circles, 'JSON circles '));
        } else if (isObj(v) && geoJsonGeometry(v, spec)) {
          // GeoJSON：已展开为 polygons/holes
        } else if (isObj(v) && Array.isArray(v.vertices)) {
          const poly: PolySpec = { vertices: v.vertices };
          if (v.holes !== undefined) poly.holes = v.holes;
          if (typeof v.inclusion === 'boolean') poly.inclusion = v.inclusion;
          if (typeof v.name === 'string') poly.name = v.name;
          spec.polygons.push(poly);
        } else if (Array.isArray(v)) {
          if (v.length === 0) throw new Error('顶点 JSON 数组为空');
          if (v.every((el) => isObj(el) && Array.isArray(el.vertices))) {
            for (const el of v) {
              const p = el as Record<string, unknown>;
              const poly: PolySpec = { vertices: p.vertices };
              if (p.holes !== undefined) poly.holes = p.holes;
              if (typeof p.inclusion === 'boolean') poly.inclusion = p.inclusion;
              if (typeof p.name === 'string') poly.name = p.name;
              spec.polygons.push(poly);
            }
          } else if (
            v.every(
              (el) => Array.isArray(el) && el.length === 2 && typeof el[0] === 'number' && typeof el[1] === 'number'
            )
          ) {
            // [lat,lon] 数组（与后端数组约定一致）
            spec.polygons.push({ vertices: v });
          } else if (v.every((el) => isObj(el) && 'lat' in el)) {
            spec.polygons.push({ vertices: v });
          } else if (v.every((el) => Array.isArray(el))) {
            // [[lat,lon],...] 的环数组：首个环为外环，其余为洞
            const rings = v as unknown[][];
            spec.polygons.push({ vertices: rings[0], holes: rings.slice(1) });
          } else {
            throw new Error(
              '无法识别的顶点 JSON：支持 [[lat,lon],...]、[{lat,lon},...]、环数组（首环外环其余洞）、{vertices,holes}、polygons 数组或 GeoJSON'
            );
          }
        } else if (isObj(v) && typeof v.type === 'string') {
          throw new Error(
            '不支持的 GeoJSON 类型：' + v.type + '（支持 Polygon / MultiPolygon / Feature / FeatureCollection）'
          );
        } else {
          throw new Error(
            '无法识别的顶点 JSON：支持 [[lat,lon],...]、{vertices,holes}、GeoJSON Polygon/MultiPolygon 或 {polygons,circles}'
          );
        }
      } else {
        const pts = parsePointLines(vt, '顶点');
        if (pts.length < 3) throw new Error('多边形至少需要 3 个顶点（当前 ' + pts.length + ' 个）');
        spec.polygons.push({ vertices: pts });
      }
    }
    const ct = circles.trim();
    if (ct !== '') {
      if (ct.startsWith('[') || ct.startsWith('{')) {
        let v: unknown;
        try {
          v = JSON.parse(ct);
        } catch (e) {
          throw new Error('圆 JSON 解析失败：' + (e instanceof Error ? e.message : String(e)));
        }
        let arr: unknown[];
        if (Array.isArray(v)) arr = v;
        else if (isObj(v) && Array.isArray(v.circles)) arr = v.circles;
        else throw new Error('圆 JSON 应为数组，或 {"circles":[...]}');
        spec.circles.push(...circlesFromJson(arr, '圆 JSON '));
      } else {
        spec.circles.push(...parseCircleLines(ct));
      }
    }
    return spec;
  }

  function parseLatLonText(text: string, what: string): LatLon {
    const parts = text
      .trim()
      .split(/[,\s;]+/)
      .filter(Boolean);
    if (parts.length !== 2) throw new Error(what + ' 应为 "lat,lon" 两个数字');
    const lat = Number(parts[0]);
    const lon = Number(parts[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error(what + ' 的经纬度不是数字');
    return { lat, lon };
  }

  // ---------- SVG 预览（简化后几何；经度按中心纬度修正，上北下南） ----------
  const M_PER_DEG = 6378100 * (Math.PI / 180);
  interface PreviewShapePoly {
    kind: 'polygon';
    points: string;
    role: 'inclusion' | 'exclusion';
  }
  interface PreviewShapeCircle {
    kind: 'circle';
    cx: string;
    cy: string;
    r: string;
    role: 'inclusion' | 'exclusion';
  }
  type PreviewShape = PreviewShapePoly | PreviewShapeCircle;
  interface PreviewResult {
    shapes: PreviewShape[];
    viewBox: string;
    returnPoint: { x: string; y: string; r: string } | null;
    hasData: boolean;
    vertexCount: number;
    circleCount: number;
  }
  const EMPTY_PREVIEW: PreviewResult = {
    shapes: [],
    viewBox: '0 0 100 100',
    returnPoint: null,
    hasData: false,
    vertexCount: 0,
    circleCount: 0
  };

  function buildPreview(d: GeoData | null): PreviewResult {
    if (!d || d.valid !== true) return EMPTY_PREVIEW;
    interface RawShape {
      kind: 'polygon' | 'circle';
      role: 'inclusion' | 'exclusion';
      pts: LatLon[];
      center?: LatLon;
      radius_m?: number;
    }
    const raw: RawShape[] = [];
    for (const g of d.geometries ?? []) {
      const sg = g.simplified;
      if (!sg) continue;
      const outerRole: 'inclusion' | 'exclusion' = g.role === 'exclusion' ? 'exclusion' : 'inclusion';
      const rings = sg.rings ?? [];
      if (rings.length > 0) {
        for (const r of rings) {
          const role: 'inclusion' | 'exclusion' = r.role === 'outer' ? outerRole : 'exclusion';
          if (r.kind === 'circle' && r.circle?.center) {
            raw.push({
              kind: 'circle',
              role,
              pts: [],
              center: r.circle.center,
              radius_m: r.circle.radius_m ?? 0
            });
          } else if (r.vertices && r.vertices.length >= 3) {
            raw.push({ kind: 'polygon', role, pts: r.vertices });
          }
        }
      } else {
        if (sg.vertices && sg.vertices.length >= 3) raw.push({ kind: 'polygon', role: outerRole, pts: sg.vertices });
        for (const h of sg.holes ?? []) {
          if (h.length >= 3) raw.push({ kind: 'polygon', role: 'exclusion', pts: h });
        }
        if (sg.circle?.center) {
          raw.push({
            kind: 'circle',
            role: outerRole,
            pts: [],
            center: sg.circle.center,
            radius_m: sg.circle.radius_m ?? 0
          });
        }
      }
    }
    if (raw.length === 0) return EMPTY_PREVIEW;
    let minLat = Infinity;
    let maxLat = -Infinity;
    for (const s of raw) {
      if (s.kind === 'circle' && s.center) {
        const dlat = (s.radius_m ?? 0) / M_PER_DEG;
        minLat = Math.min(minLat, s.center.lat - dlat);
        maxLat = Math.max(maxLat, s.center.lat + dlat);
      } else {
        for (const p of s.pts) {
          minLat = Math.min(minLat, p.lat);
          maxLat = Math.max(maxLat, p.lat);
        }
      }
    }
    if (!Number.isFinite(minLat) || !Number.isFinite(maxLat)) return EMPTY_PREVIEW;
    const latRef = (minLat + maxLat) / 2;
    const cosLat = Math.max(0.01, Math.cos((latRef * Math.PI) / 180));
    const tf = (p: LatLon) => ({ x: p.lon * cosLat, y: -p.lat });
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    const grow = (x: number, y: number): void => {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    };
    const shapes: PreviewShape[] = [];
    let vertexCount = 0;
    let circleCount = 0;
    for (const s of raw) {
      if (s.kind === 'circle' && s.center) {
        const c = tf(s.center);
        const rad = Math.max(0, s.radius_m ?? 0) / M_PER_DEG;
        grow(c.x - rad, c.y - rad);
        grow(c.x + rad, c.y + rad);
        shapes.push({ kind: 'circle', cx: c.x.toFixed(6), cy: c.y.toFixed(6), r: rad.toFixed(7), role: s.role });
        circleCount += 1;
      } else {
        vertexCount += s.pts.length;
        const points = s.pts
          .map((p) => {
            const q = tf(p);
            grow(q.x, q.y);
            return q.x.toFixed(6) + ',' + q.y.toFixed(6);
          })
          .join(' ');
        shapes.push({ kind: 'polygon', points, role: s.role });
      }
    }
    if (!Number.isFinite(minX) || !Number.isFinite(maxX) || !Number.isFinite(minY) || !Number.isFinite(maxY)) {
      return EMPTY_PREVIEW;
    }
    if (maxX - minX < 1e-9) {
      minX -= 0.0005;
      maxX += 0.0005;
    }
    if (maxY - minY < 1e-9) {
      minY -= 0.0005;
      maxY += 0.0005;
    }
    const spanX = maxX - minX;
    const spanY = maxY - minY;
    const pad = Math.max(spanX, spanY) * 0.08;
    const vx = minX - pad;
    const vy = minY - pad;
    const vw = spanX + 2 * pad;
    const vh = spanY + 2 * pad;
    let rp: PreviewResult['returnPoint'] = null;
    const rpp = d.export?.return_point;
    if (rpp && Number.isFinite(rpp.lat) && Number.isFinite(rpp.lon)) {
      const q = tf(rpp);
      rp = { x: q.x.toFixed(6), y: q.y.toFixed(6), r: (Math.max(vw, vh) * 0.018).toFixed(7) };
    }
    return {
      shapes,
      viewBox: vx.toFixed(6) + ' ' + vy.toFixed(6) + ' ' + vw.toFixed(6) + ' ' + vh.toFixed(6),
      returnPoint: rp,
      hasData: true,
      vertexCount,
      circleCount
    };
  }

  // ---------- 运行 ----------
  function start(): void {
    note = '';
    inputError = '';
    showApply = false;
    applyOk = false;
    applyError = '';
    let spec: GeomSpec;
    try {
      spec = parseInputs(verticesText, circlesText);
    } catch (e) {
      inputError = e instanceof Error ? e.message : String(e);
      return;
    }
    const p: Record<string, unknown> = {};
    if (spec.polygons.length > 0) p.polygons = spec.polygons;
    if (spec.circles.length > 0) p.circles = spec.circles;
    if (logTrack) {
      if (!canUseLog) {
        inputError = '「从当前日志轨迹生成凸包」需要先打开 ArduPilot DataFlash .bin 日志';
        return;
      }
      p.log_track = true;
      const ts = numField(trackStart);
      const te = numField(trackEnd);
      if (ts === 'bad' || te === 'bad') {
        inputError = '轨迹时间窗必须是数字（秒）';
        return;
      }
      if (ts !== null && ts < 0) {
        inputError = '轨迹时间窗起不能为负';
        return;
      }
      if (te !== null && te < 0) {
        inputError = '轨迹时间窗止不能为负';
        return;
      }
      if (ts !== null && te !== null && te <= ts) {
        inputError = '轨迹时间窗止必须大于时间起';
        return;
      }
      if (ts !== null) p.track_start_s = ts;
      if (te !== null) p.track_end_s = te;
    }
    if (spec.polygons.length === 0 && spec.circles.length === 0 && !logTrack) {
      inputError = '请至少输入一个多边形或圆，或勾选「从当前日志 GPS 轨迹生成凸包」';
      return;
    }
    for (const c of spec.circles) {
      const center = c.center;
      const fromLog =
        center === undefined || center === null || center === 'log' || center === 'home' || center === 'auto';
      if (fromLog && !canUseLog) {
        inputError = '圆未给出中心（或中心写成 log）：以日志定位为圆心需要先打开 .bin 日志；请填写 lat,lon 中心';
        return;
      }
    }
    p.simplify = simplify;
    p.legacy_rotation = legacyRotation;
    const at = numField(areaThreshold);
    if (at === 'bad') {
      inputError = '面积阈值必须是数字';
      return;
    }
    if (at !== null) p.area_threshold_m2 = at;
    const mn = intField(minNodes);
    if (mn === 'bad') {
      inputError = '最少节点必须是整数';
      return;
    }
    if (mn !== null) p.min_nodes = mn;
    const mx = intField(maxNodes);
    if (mx === 'bad') {
      inputError = '最多节点必须是整数';
      return;
    }
    if (mx !== null) p.max_nodes = mx;
    if (mn !== null && mx !== null && mx < mn) {
      inputError = '最多节点不能小于最少节点';
      return;
    }
    const cs = intField(circleSegments);
    if (cs === 'bad') {
      inputError = '圆近似边数必须是整数';
      return;
    }
    if (cs !== null) {
      if (cs !== 0 && (cs < 8 || cs > 253)) {
        inputError = '圆近似边数只能为 0（关闭）或 8–253';
        return;
      }
      p.circle_polygon_segments = cs;
    }
    const fn = fileName.trim();
    if (fn !== '') p.file_name = fn;
    if (returnPoint.trim() !== '') {
      try {
        p.return_point = parseLatLonText(returnPoint, '返航点');
      } catch (e) {
        inputError = e instanceof Error ? e.message : String(e);
        return;
      }
    }
    runAnalysis('geofence_generator', p);
  }

  const VERT_PLACEHOLDER = '47.0000,8.0000\n47.0000,8.0020\n47.0020,8.0020\n47.0020,8.0000';
  const CIRCLE_PLACEHOLDER = '47.0010,8.0010,60\n80\n47.0040,8.0040,30,排除';
  const SAMPLE_POLYGON = VERT_PLACEHOLDER;
  function fillSample(): void {
    verticesText = SAMPLE_POLYGON;
    inputError = '';
    note = '已填入示例多边形（约 150 m × 220 m，位于 47°N, 8°E）';
  }
  function fillSampleCircle(): void {
    circlesText = '47.0010, 8.0010, 60';
    inputError = '';
    note = '已填入示例圆（半径 60 m）；只想画圆时请先清空多边形输入';
  }
  function clearInputs(): void {
    verticesText = '';
    circlesText = '';
    inputError = '';
    note = '';
  }

  // ---------- 导出 / 复制 / 下载 ----------
  async function copyWaypoints(): Promise<void> {
    if (!ex?.waypoints_text) return;
    note = (await copyText(ex.waypoints_text)) ? '已复制 .waypoints 文本' : '复制失败：剪贴板不可用';
  }
  function downloadWaypoints(): void {
    if (ex?.waypoints_text) downloadText(ex.waypoints_file_name || 'geofence.waypoints', ex.waypoints_text);
  }
  async function copyRgcs(): Promise<void> {
    if (!ex?.rgcs_polygon) return;
    note = (await copyText(rgcsJson)) ? '已复制 fence.polygon.set JSON' : '复制失败：剪贴板不可用';
  }
  function downloadRgcs(): void {
    if (ex?.rgcs_polygon) downloadText(baseName + '.fence.json', rgcsJson, 'application/json;charset=utf-8');
  }
  async function copyParam(): Promise<void> {
    if (!ex?.param_text) return;
    note = (await copyText(ex.param_text)) ? '已复制 .param' : '复制失败：剪贴板不可用';
  }
  function downloadParam(): void {
    if (ex?.param_text) downloadText(ex.param_file_name || baseName + '.param', ex.param_text);
  }

  async function confirmApply(): Promise<void> {
    if (applying) return;
    applying = true;
    stopRequested = false;
    applyError = '';
    applyOk = false;
    applyDone = 0;
    applyTotal = changedCount;
    const out = await writeParamChanges(
      paramChanges,
      (d, t) => {
        applyDone = d;
        applyTotal = t;
      },
      () => stopRequested
    );
    applyOutcome = out;
    applying = false;
    applyOk = out.ok;
    if (!out.ok) applyError = out.error;
  }
</script>

<div class="xv" id="gf-view">
  <div class="logline">
    {#if canUseLog}
      当前日志 <b>{logPath}</b>（DataFlash .bin）：可勾选「从当前日志 GPS
      轨迹生成凸包」，或让圆只填半径以日志定位为圆心。
    {:else if logPath === ''}
      当前没有打开日志：仍可手动输入坐标生成围栏；日志轨迹凸包 / 日志定位圆心不可用。
    {:else}
      当前日志 <b>{logKind || '未知格式'}</b> 不是 DataFlash .bin：日志轨迹凸包 / 日志定位圆心不可用；仍可手动输入坐标。
    {/if}
  </div>

  <div class="panel inputpanel">
    <div class="ph">围栏几何（多边形 / 圆）</div>
    <div class="fieldrow">
      <label class="fld grow">
        <span class="flabel">多边形顶点 <em>每行 lat,lon；或 JSON / GeoJSON</em></span>
        <textarea id="gf-vertices" rows="6" spellcheck="false" placeholder={VERT_PLACEHOLDER} bind:value={verticesText}
        ></textarea>
      </label>
      <label class="fld grow">
        <span class="flabel">圆（可选） <em>每行 lat,lon,半径m；只写半径=以日志定位为圆心；可加「排除」</em></span>
        <textarea id="gf-circles" rows="6" spellcheck="false" placeholder={CIRCLE_PLACEHOLDER} bind:value={circlesText}
        ></textarea>
      </label>
    </div>
    <div class="crow">
      <button type="button" class="btn" id="gf-fill-sample" onclick={fillSample}>填入示例多边形</button>
      <button type="button" class="btn" id="gf-fill-circle" onclick={fillSampleCircle}>填入示例圆</button>
      <button type="button" class="btn" id="gf-clear" onclick={clearInputs}>清空输入</button>
      <span class="dim small">
        纯文本与 [lat,lon] 数组按 lat,lon；GeoJSON 按标准 [lon,lat]。JSON 对象可用 <code>
          {'{vertices,holes}'}
        </code>、<code>{'{polygons,circles}'}</code> 表达洞/排除/多面/多圆。
      </span>
    </div>

    <details class="adv" id="gf-options">
      <summary>简化与导出选项</summary>
      <div class="crow">
        <label class="chk">
          <input id="gf-simplify" type="checkbox" bind:checked={simplify} />启用简化（Visvalingam–Whyatt）
        </label>
        <label>
          面积阈值 m²<input
            id="gf-area-threshold"
            type="number"
            min="0"
            step="10"
            bind:value={areaThreshold}
            disabled={!simplify}
          />
        </label>
        <label>
          最少节点<input
            id="gf-min-nodes"
            type="number"
            min="3"
            max="253"
            step="1"
            bind:value={minNodes}
            disabled={!simplify}
          />
        </label>
        <label>
          最多节点<input
            id="gf-max-nodes"
            type="number"
            min="3"
            max="253"
            step="1"
            bind:value={maxNodes}
            disabled={!simplify}
          />
        </label>
        <label>
          圆近似边数<input
            id="gf-circle-segments"
            type="number"
            min="0"
            max="253"
            step="1"
            bind:value={circleSegments}
          />
        </label>
        <label class="chk">
          <input
            id="gf-legacy-rotation"
            type="checkbox"
            bind:checked={legacyRotation}
            disabled={!simplify}
          />保持上游简化起点旋转（228 点）
        </label>
        <label>
          文件基名<input id="gf-file-name" class="txt" type="text" bind:value={fileName} placeholder="geofence" />
        </label>
        <label>
          返航点（可选）<input
            id="gf-return-point"
            class="txt"
            type="text"
            bind:value={returnPoint}
            placeholder="lat,lon；留空自动"
          />
        </label>
      </div>
      <div class="dim small">
        关闭简化时按输入顺序与顶点数原样输出（总顶点 ≤2000）。圆近似边数 0 = 不生成 rgcs_polygon；36
        边形面积约为精确圆的 99.49%。简化会改变面积/形状（Visvalingam–Whyatt + 圆形替换），请核对预览后再使用。
      </div>
    </details>

    <div class="crow logtrack">
      <label class="chk">
        <input id="gf-log-track" type="checkbox" bind:checked={logTrack} disabled={!canUseLog} />从当前日志 GPS
        轨迹生成凸包（log_track）
      </label>
      {#if logTrack}
        <label>
          轨迹时间窗起 s<input
            id="gf-track-start"
            type="number"
            min="0"
            step="1"
            placeholder="全部"
            bind:value={trackStart}
          />
        </label>
        <label>
          轨迹时间窗止 s<input
            id="gf-track-end"
            type="number"
            min="0"
            step="1"
            placeholder="全部"
            bind:value={trackEnd}
          />
        </label>
      {/if}
      {#if !canUseLog}<span class="dim small">需要先打开 DataFlash .bin 日志；也能再叠加手动输入的多边形/圆</span>{/if}
    </div>

    <div class="runbar">
      <button type="button" class="btn primary" id="gf-run" onclick={start} disabled={job?.status === 'running'}>
        {job?.status === 'running' ? '生成中…' : job ? '重新生成围栏' : '生成围栏'}
      </button>
      {#if job?.status === 'running'}
        <button type="button" class="btn" id="gf-cancel" onclick={() => cancelAnalysis('geofence_generator')}>
          取消
        </button>
        <div class="prog"><div class="pfill" style="width:{job.pct}%"></div></div>
        <span class="stage">{job.stage} · {job.pct.toFixed(0)}%</span>
      {:else if job?.status === 'done'}
        <span class="ok" id="gf-done">完成 · {job.elapsedMs} ms</span>
      {/if}
      {#if note}<span class="note" id="gf-note">{note}</span>{/if}
    </div>
    {#if inputError}<div class="errbox" id="gf-input-error">输入有误：{inputError}</div>{/if}
    {#if job?.status === 'error'}
      <div class="errbox" id="gf-job-error">生成失败：{job.error} <span class="code">{job.code}</span></div>
    {/if}
  </div>

  {#if data}
    <div id="gf-result">
      <div class="resulthead">
        {#if data.valid}
          <span class="badge okb">几何有效 · 已生成导出</span>
        {:else}
          <span class="badge errb">几何无效 · 未生成导出</span>
        {/if}
        {#if summary?.self_intersection}<span class="badge errb">存在自交</span>{/if}
        <span class="dim small">结果对应上一次运行的输入与选项；修改输入后请重新生成。</span>
      </div>

      {#if data.warnings?.length}
        <div class="warnbox">
          <b>提示</b>
          {#each data.warnings as w, i (i)}<div>· {w}</div>{/each}
        </div>
      {/if}

      {#if summary}
        <div class="cards">
          <div class="card">
            <span class="cl">几何</span>
            <span class="cv">
              {summary.geometry_count ?? 0}
              <i>包含 {summary.inclusion_count ?? 0} · 排除 {summary.exclusion_count ?? 0}</i>
            </span>
          </div>
          <div class="card">
            <span class="cl">输入顶点数</span>
            <span class="cv">
              {summary.input_vertex_count ?? 0}
              <i>多边形 {summary.polygon_count ?? 0} · 圆 {summary.circle_count ?? 0}</i>
            </span>
          </div>
          <div class="card">
            <span class="cl">简化后顶点数</span>
            <span class="cv">
              {#if outputReady}{summary.output_vertex_count ?? 0}{:else}—{/if}
              <i>环 {summary.output_polygon_ring_count ?? 0} · 圆 {summary.output_circle_count ?? 0}</i>
            </span>
          </div>
          <div class="card">
            <span class="cl">输入净面积</span>
            <span class="cv">{fmtNum(summary.input_net_area_m2, 2)} <i>m²</i></span>
          </div>
          <div class="card">
            <span class="cl">简化后净面积</span>
            <span class="cv">
              {#if outputReady}{fmtNum(summary.output_net_area_m2, 2)}{:else}—{/if} <i>m²</i>
            </span>
          </div>
          <div class="card">
            <span class="cl">输入质心（纬度, 经度）</span>
            <span class="cv sm">{latlonText(summary.centroid, 6)}</span>
          </div>
          <div class="card">
            <span class="cl">简化 / 圆形替换</span>
            <span class="cv">
              {summary.simplification_applied ? '已简化' : '未简化'}
              <i>由多边形环识别为圆 {summary.circle_conversion_count ?? 0} 个</i>
            </span>
          </div>
        </div>

        <div class="summary">
          <span>
            <b>选项</b>
            {data.inputs?.simplify ? '简化 开' : '简化 关'}（阈值 {fmtNum(data.inputs?.area_threshold_m2, 0)} m² · 节点
            {data.inputs?.min_nodes ?? '—'}–{data.inputs?.max_nodes ?? '—'}{data.inputs?.legacy_rotation
              ? ' · 上游顶点顺序'
              : ''}）· 圆近似 {data.inputs?.circle_polygon_segments ?? 0} 边 · 文件基名 {data.inputs?.file_name ??
              'geofence'}
          </span>
          {#if data.inputs?.log_track}
            <span>
              <b>日志轨迹</b>
              {data.inputs.log_track.point_count ?? 0} 个有效 GPS 定位 · {fmtSec(
                data.inputs.log_track.first_fix_s
              )}–{fmtSec(data.inputs.log_track.last_fix_s)} s
              {#if data.inputs.log_track.window_start_s !== undefined && data.inputs.log_track.window_end_s !== undefined}
                （窗口 {fmtSec(data.inputs.log_track.window_start_s)}–{fmtSec(data.inputs.log_track.window_end_s)} s）
              {/if}
            </span>
          {/if}
          {#if data.inputs?.log_anchor}
            <span>
              <b>日志定位</b>
              {latlonText({ lat: data.inputs.log_anchor.lat ?? 0, lon: data.inputs.log_anchor.lon ?? 0 }, 7)}
              <em>{ANCHOR_LABEL[data.inputs.log_anchor.source ?? ''] ?? data.inputs.log_anchor.source ?? ''}</em>
            </span>
          {/if}
        </div>
      {/if}

      <div class="panel">
        <div class="ph">几何明细（{geoms.length} 个）</div>
        <div class="tscroll">
          <table class="tbl">
            <thead>
              <tr>
                <th>#</th><th>名称</th><th>角色</th><th>来源</th><th>输入</th><th>输入面积 m²</th><th>简化后</th><th>
                  输出面积 m²
                </th><th>状态</th>
              </tr>
            </thead>
            <tbody>
              {#each geoms as g, i (g.index ?? i)}
                <tr class:bad={g.valid === false}>
                  <td>{(g.index ?? i) + 1}</td>
                  <td class="mono">{g.name ?? '—'}</td>
                  <td>{roleLabel(g.role)}</td>
                  <td>{sourceLabel(g.source)}</td>
                  <td>
                    {typeLabel(g.input?.type)}{#if g.input?.hole_count}
                      · {g.input.hole_count} 洞{/if}{#if g.input?.radius_m !== undefined}
                      · r={fmtNum(g.input.radius_m, 1)} m{/if}
                  </td>
                  <td>{fmtNum(g.input?.area_m2, 2)}</td>
                  <td>{g.simplified ? simplifiedLabel(g.simplified) : '—'}</td>
                  <td>{g.simplified ? fmtNum(g.simplified.area_m2, 2) : '—'}</td>
                  <td class:good={g.valid !== false} class:bad={g.valid === false}>
                    {g.valid === false ? '无效' : '有效'}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
        {#each geoms as g, i (g.index ?? i)}
          {#if g.errors?.length}
            <div class="errbox">
              <b>{g.name ?? '几何 ' + ((g.index ?? i) + 1)}</b>
              {#each g.errors as e, k (k)}<div>· {e}</div>{/each}
            </div>
          {/if}
        {/each}
      </div>

      <div class="panel">
        <div class="ph">
          简化后围栏预览
          <span class="dim small">
            （上北下南；经度按中心纬度修正；{preview.hasData
              ? '蓝=包含，红/虚线=排除或洞，绿点=返航点；' +
                preview.vertexCount +
                ' 个多边形顶点 · ' +
                preview.circleCount +
                ' 个圆'
              : '无有效简化几何'}）
          </span>
        </div>
        {#if preview.hasData}
          <div class="mapwrap" id="gf-preview">
            <svg viewBox={preview.viewBox} preserveAspectRatio="xMidYMid meet" role="img" aria-label="简化后围栏预览">
              {#each preview.shapes as s, i (i)}
                {#if s.kind === 'circle'}
                  <circle cx={s.cx} cy={s.cy} r={s.r} class="shape {s.role}" vector-effect="non-scaling-stroke" />
                {:else}
                  <polygon points={s.points} class="shape {s.role}" vector-effect="non-scaling-stroke" />
                {/if}
              {/each}
              {#if preview.returnPoint}
                <circle
                  cx={preview.returnPoint.x}
                  cy={preview.returnPoint.y}
                  r={preview.returnPoint.r}
                  class="rp"
                  vector-effect="non-scaling-stroke"
                >
                  <title>返航点</title>
                </circle>
              {/if}
            </svg>
          </div>
          <div class="legendrow">
            <span><i class="sw inc"></i>包含几何</span>
            <span><i class="sw exc"></i>排除 / 洞</span>
            <span><i class="sw rpdot"></i>返航点</span>
          </div>
        {:else}
          <div class="hint">
            没有可绘制的简化几何：无效几何（自交/洞越界等）不会生成 simplified 与导出，请先按上方 errors
            修正后重新生成。
          </div>
        {/if}
      </div>

      {#if ex}
        {#if ex.waypoints_text}
          <div class="panel">
            <div class="ph">
              任务项 .waypoints（QGC WPL 110 · {ex.waypoints_item_count ?? 0} 条 · {ex.waypoints_file_name ??
                'geofence.waypoints'}）
            </div>
            <pre class="raw" id="gf-waypoints">{ex.waypoints_text}</pre>
            <div class="acts">
              <button type="button" class="btn" id="gf-copy-waypoints" onclick={() => void copyWaypoints()}>
                复制 .waypoints
              </button>
              <button type="button" class="btn" id="gf-download-waypoints" onclick={downloadWaypoints}>
                下载 .waypoints
              </button>
            </div>
            <div class="dim small">
              5001 包含多边形 · 5002 排除多边形（含洞）· 5003/5004 包含/排除圆（param1=半径
              m，一行；多边形每顶点一行、param1=环顶点数、alt=顶点序号）。可用于 Mission Planner / QGC 围栏导入；RGCS
              目前不直接上传 5001–5004 任务项（单包含多边形请用上方 rgcs_polygon）。
            </div>
          </div>
        {/if}

        <div class="panel">
          <div class="ph">RGCS 围栏定义（fence.polygon.set）</div>
          {#if ex.rgcs_polygon}
            <pre class="raw" id="gf-rgcs">{rgcsJson}</pre>
            <div class="acts">
              <button type="button" class="btn primary" id="gf-copy-rgcs" onclick={() => void copyRgcs()}>
                复制 fence.polygon.set JSON
              </button>
              <button type="button" class="btn" id="gf-download-rgcs" onclick={downloadRgcs}>下载 .json</button>
            </div>
            <div class="dim small">
              已含 type / return_point / vertices：可作 WS 帧内容送入 RGCS
              既有围栏确认/上传流程（FENCE_POINT）；本视图只复制/下载，不直接发送。返航点来源：{returnSourceLabel(
                ex.return_point_source
              )}{ex.return_point_inside === false ? '（不在围栏内）' : ''}。
            </div>
            {#each ex.rgcs_polygon_notes ?? [] as n, i (i)}<div class="dim small">· {n}</div>{/each}
          {:else}
            {#each ex.rgcs_polygon_notes ?? [] as n, i (i)}<div class="warnline">· {n}</div>{/each}
            {#if (ex.rgcs_polygon_notes ?? []).length === 0}<div class="dim small">未生成 rgcs_polygon。</div>{/if}
          {/if}
        </div>

        {#if ex.param_text}
          <div class="panel">
            <div class="ph">
              伴随参数 .param（{ex.param_file_name ?? 'geofence.param'}；仅启用开关与围栏类型，不含顶点）
            </div>
            <div class="two">
              <div>
                <pre class="raw param" id="gf-param">{ex.param_text}</pre>
                <div class="acts">
                  <button type="button" class="btn" id="gf-copy-param" onclick={() => void copyParam()}>
                    复制 .param
                  </button>
                  <button type="button" class="btn" id="gf-download-param" onclick={downloadParam}>下载 .param</button>
                  <button
                    type="button"
                    class="btn"
                    id="gf-apply-toggle"
                    onclick={() => {
                      showApply = !showApply;
                      applyOk = false;
                      applyError = '';
                    }}
                    disabled={changedCount === 0}
                  >
                    送入参数…
                  </button>
                </div>
              </div>
              <div>
                <table class="tbl">
                  <thead><tr><th>参数</th><th>当前</th><th>将写入</th><th></th></tr></thead>
                  <tbody>
                    {#each paramChanges as c (c.name)}
                      <tr class:changed={c.changed}>
                        <td class="mono">{c.name}</td>
                        <td>{fmtParam(c.current)}</td>
                        <td class:new={c.changed}>{fmtParam(c.value)}</td>
                        <td>{c.changed ? '将改' : '一致'}</td>
                      </tr>
                    {/each}
                  </tbody>
                </table>
                {#if paramChanges.length === 0}<div class="dim small">没有可比较的参数项。</div>{/if}
              </div>
            </div>
            {#each ex.param_notes ?? [] as n, i (i)}<div class="dim small">· {n}</div>{/each}

            {#if showApply}
              <div class="applybox" id="gf-apply">
                <div class="ph">
                  确认写入飞控：{changedCount} 项伴随参数（显式确认才写；写入串行走 RGCS 参数通道，以飞控回执为准）
                </div>
                {#if applying}
                  <div class="prog">
                    <div class="pfill" style="width:{(applyDone / Math.max(1, applyTotal)) * 100}%"></div>
                  </div>
                  <div class="dim small">写入中 {applyDone}/{applyTotal} …（请勿断电/断开飞控）</div>
                  <button type="button" class="btn danger" onclick={() => (stopRequested = true)}>
                    在完成当前项后停止
                  </button>
                {:else if applyOk}
                  <div class="ok">
                    已写入 {applyOutcome?.written ?? applyDone} 项（飞控已回执）。请到参数面板核对 FENCE_ENABLE / FENCE_TYPE。
                  </div>
                {:else}
                  {#if applyError}<div class="errbox">{applyError}</div>{/if}
                  <div class="warnbox">
                    注意：FENCE_TYPE=4 只启用「多边形围栏」位（ArduPilot 位定义
                    bit0=高度、bit1=圆、bit2=多边形）。若你原有圆形/高度围栏，写入后会关闭对应位；需要时请到参数面板补选。本步只写伴随参数，围栏顶点/圆项仍需通过
                    rgcs_polygon（fence.polygon.set）或 .waypoints 上传。
                  </div>
                  <div class="dim small">
                    当前值来自参数面板已加载的值；未知显示 —。FENCE_TOTAL 由 fence.polygon.set
                    上传协议自动写入，不在此处写入。
                  </div>
                  <div class="acts">
                    <button type="button" class="btn primary" id="gf-apply-confirm" onclick={() => void confirmApply()}>
                      确认写入 {changedCount} 项
                    </button>
                    <button type="button" class="btn" onclick={() => (showApply = false)}>取消</button>
                  </div>
                {/if}
              </div>
            {/if}
          </div>
        {/if}
      {/if}

      {#if ex && !ex.waypoints_text && !ex.rgcs_polygon && !ex.param_text}
        <div class="hint">
          当前没有导出：{data.valid
            ? '后端未返回导出内容，请检查 warnings。'
            : '请先修正几何错误（自交、洞越界、洞相交等）后重新生成。'}
        </div>
      {/if}
    </div>
  {:else if job?.status !== 'running' && job?.status !== 'error'}
    <div class="hint">
      输入多边形坐标（每行 <code>lat,lon</code>，或 JSON / GeoJSON）和/或圆（每行
      <code>
        lat,lon,半径m
      </code>，只写半径则以当前日志定位为圆心），点「生成围栏」：输出面积/质心/自交校验、简化后的围栏预览、QGC WPL 110
      .waypoints、RGCS <code>fence.polygon.set</code> JSON 与伴随 .param。无日志也可用；勾选「从当前日志 GPS 轨迹生成凸包」需打开
      DataFlash .bin 日志。
    </div>
  {/if}

  <div class="limits">
    <b>限制与提示</b>
    <div>
      · 面积/质心为局部等距圆柱投影平面量（与上游算法口径一致），不是椭球/测地面积；跨 ±180° 经线的 bbox 不保证。
    </div>
    <div>
      · RGCS 的 <code>fence.polygon.set</code> 一次只接受单个包含型多边形（无洞/排除区/多区）；带洞、排除区、多包含区、多圆请用
      .waypoints。单个圆（或简化时被识别成圆的多边形）默认以正多边形近似生成 rgcs_polygon（可复制后送入既有围栏确认/上传流程），.waypoints
      仍保留精确 5003/5004 圆形项。
    </div>
    <div>
      · .param 仅含 FENCE_ENABLE=1 与 FENCE_TYPE=4（Polygon）；不含顶点、不写 FENCE_TOTAL（由上传协议写入），不改
      FENCE_ACTION / FENCE_RADIUS / FENCE_MARGIN。写入飞控仍需在 RGCS 既有确认流程中显式确认。
    </div>
    <div>
      · 简化（默认开启）按上游 Visvalingam–Whyatt（阈值 100 m²、节点
      50–250）会削掉小角点，并可能把近似圆的多边形替换为圆；简化后面积与输入略有差异，请以预览和简化后面积为准。
    </div>
    <div>
      · 从日志生成凸包只使用 GPS 消息中 Status≥2 的有效定位；凸包是保守外包（不保留凹形轨迹）。本工具不联网、不做
      Overpass/OSM 检索。
    </div>
  </div>
</div>

<style>
  .xv {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 8px 10px 16px;
    color: #c9d5e1;
    font-size: 11px;
    display: flex;
    flex-direction: column;
    gap: 7px;
  }
  .logline {
    color: #8ea4b5;
    line-height: 1.6;
    padding: 5px 7px;
    background: #0a1219;
    border: 1px solid #14222d;
    border-radius: 4px;
    word-break: break-all;
  }
  .logline b {
    color: #c9d5e1;
    font-weight: 600;
  }
  code {
    color: #9fd0ff;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 0 4px;
    font-size: 10px;
  }
  .panel {
    min-width: 0;
    padding: 6px 8px;
    background: #0a1219;
    border: 1px solid #14222d;
    border-radius: 4px;
  }
  .inputpanel {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .ph {
    color: #8ea4b5;
    font-size: 10.5px;
    margin-bottom: 3px;
  }
  .fieldrow {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .fld {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  .fld.grow {
    flex: 1 1 240px;
  }
  .flabel {
    color: #b8c7d6;
  }
  .flabel em {
    color: #5d7486;
    font-style: normal;
    font-size: 10px;
  }
  textarea {
    width: 100%;
    box-sizing: border-box;
    resize: vertical;
    min-height: 92px;
    color: #dbe2ee;
    background: #070d13;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 4px 5px;
    font-family: ui-monospace, Consolas, monospace;
    font-size: 10.5px;
    line-height: 1.55;
  }
  textarea:focus {
    outline: none;
    border-color: #2f6fa8;
  }
  .crow {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px 10px;
  }
  .crow label,
  .adv label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: #8ea4b5;
    white-space: nowrap;
  }
  .crow label.chk,
  .adv label.chk {
    gap: 3px;
    color: #b8c7d6;
  }
  input[type='number'] {
    width: 72px;
    font: inherit;
    font-size: 11px;
    color: #dbe2ee;
    background: #070d13;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 4px;
  }
  input[type='number']:disabled {
    opacity: 0.45;
  }
  input.txt {
    width: 116px;
    font: inherit;
    font-size: 11px;
    color: #dbe2ee;
    background: #070d13;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 4px;
  }
  input[type='checkbox'] {
    accent-color: #4aa3ff;
  }
  .adv {
    border-top: 1px solid #14222d;
    padding-top: 4px;
  }
  .adv summary {
    cursor: pointer;
    color: #9db1c2;
    padding: 2px 0;
    user-select: none;
  }
  .adv summary:hover {
    color: #e6eef7;
  }
  .adv .crow {
    padding: 4px 0 2px;
  }
  .logtrack {
    padding-top: 4px;
    border-top: 1px solid #14222d;
  }
  .runbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 3px 2px 0;
  }
  .btn {
    font: inherit;
    font-size: 11px;
    color: #b8c7d6;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 4px;
    padding: 3px 9px;
    cursor: pointer;
    white-space: nowrap;
  }
  .btn:hover:not(:disabled) {
    color: #e6eef7;
    border-color: #2f6fa8;
  }
  .btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .btn.primary {
    color: #06090d;
    background: #4aa3ff;
    border-color: #4aa3ff;
    font-weight: 600;
  }
  .btn.primary:hover:not(:disabled) {
    color: #06090d;
    background: #6bb6ff;
  }
  .btn.danger {
    color: #ffb3b3;
    border-color: #4a1212;
    background: #1a0a0a;
  }
  .prog {
    flex: 0 0 120px;
    height: 6px;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    overflow: hidden;
  }
  .pfill {
    height: 100%;
    background: #4aa3ff;
    transition: width 0.2s;
  }
  .stage {
    color: #8ea4b5;
  }
  .ok {
    color: #35d07f;
  }
  .good {
    color: #35d07f;
  }
  .bad {
    color: #ff6b6b;
  }
  .note {
    color: #ffb020;
  }
  .dim {
    color: #5d7486;
  }
  .small {
    font-size: 10px;
    line-height: 1.6;
  }
  .hint {
    color: #8ea4b5;
    line-height: 1.7;
    padding: 6px 2px;
  }
  .errbox {
    margin: 4px 0;
    padding: 5px 7px;
    color: #ffb3b3;
    background: #1a0a0a;
    border: 1px solid #4a1212;
    border-radius: 4px;
    line-height: 1.6;
  }
  .errbox .code {
    color: #8ea4b5;
    font-size: 10px;
    margin-left: 4px;
  }
  .warnbox {
    margin: 4px 0;
    padding: 5px 7px;
    color: #e3c98e;
    background: #1a1307;
    border: 1px solid #38290f;
    border-radius: 4px;
    line-height: 1.6;
  }
  .warnline {
    color: #e3c98e;
    line-height: 1.6;
    margin-top: 3px;
  }
  .resulthead {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px 8px;
    margin-bottom: 3px;
  }
  .badge {
    font-size: 10px;
    border-radius: 3px;
    padding: 1px 6px;
    border: 1px solid #1b2a36;
  }
  .badge.okb {
    color: #35d07f;
    background: #06180f;
    border-color: #12512f;
  }
  .badge.errb {
    color: #ff6b6b;
    background: #1a0a0a;
    border-color: #4a1212;
  }
  .cards {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    margin-bottom: 5px;
  }
  .card {
    flex: 1 1 130px;
    min-width: 120px;
    padding: 4px 7px;
    background: #0a1219;
    border: 1px solid #14222d;
    border-radius: 4px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .cl {
    color: #5d7486;
    font-size: 10px;
  }
  .cv {
    color: #e6eef7;
    font-size: 13px;
    font-weight: 600;
    line-height: 1.4;
  }
  .cv.sm {
    font-size: 11.5px;
    font-family: ui-monospace, Consolas, monospace;
    word-break: break-all;
  }
  .cv i {
    font-style: normal;
    font-weight: 400;
    font-size: 9px;
    color: #5d7486;
  }
  .summary {
    display: flex;
    flex-wrap: wrap;
    gap: 3px 12px;
    color: #8ea4b5;
    line-height: 1.6;
    margin-bottom: 5px;
  }
  .summary b {
    color: #c9d5e1;
    font-weight: 600;
  }
  .summary em {
    color: #5d7486;
    font-style: normal;
    font-size: 10px;
  }
  .tscroll {
    overflow-x: auto;
  }
  .tbl {
    width: 100%;
    border-collapse: collapse;
    font-size: 10.5px;
  }
  .tbl th {
    text-align: left;
    color: #5d7486;
    font-weight: 400;
    padding: 1px 6px 2px 0;
    border-bottom: 1px solid #14222d;
    white-space: nowrap;
  }
  .tbl td {
    padding: 2px 6px 2px 0;
    border-bottom: 1px solid #0f1c27;
    color: #9db1c2;
    vertical-align: top;
  }
  .tbl tr.bad td {
    color: #ffb3b3;
  }
  .tbl td.good {
    color: #35d07f;
  }
  .tbl td.bad {
    color: #ff6b6b;
  }
  .tbl td.mono {
    color: #b8c7d6;
    font-family: ui-monospace, Consolas, monospace;
  }
  .tbl td.new {
    color: #35d07f;
    font-weight: 600;
  }
  .tbl tr.changed td {
    background: #0d1a24;
  }
  .two {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr);
    gap: 8px;
    align-items: start;
  }
  @media (max-width: 560px) {
    .two {
      grid-template-columns: 1fr;
    }
  }
  .mapwrap {
    background: #071018;
    border: 1px solid #14222d;
    border-radius: 4px;
    padding: 4px;
  }
  .mapwrap svg {
    display: block;
    width: 100%;
    height: 230px;
  }
  .shape {
    stroke-width: 1.6;
    vector-effect: non-scaling-stroke;
  }
  .shape.inclusion {
    fill: rgba(74, 163, 255, 0.16);
    stroke: #4aa3ff;
  }
  .shape.exclusion {
    fill: rgba(255, 107, 107, 0.12);
    stroke: #ff6b6b;
    stroke-dasharray: 4 3;
  }
  .rp {
    fill: #35d07f;
    stroke: #06180f;
    stroke-width: 1.5;
    vector-effect: non-scaling-stroke;
  }
  .legendrow {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 12px;
    color: #8ea4b5;
    font-size: 10px;
    margin-top: 4px;
  }
  .legendrow span {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .sw {
    display: inline-block;
    width: 12px;
    height: 8px;
    border-radius: 2px;
    border: 1px solid #4aa3ff;
  }
  .sw.inc {
    background: rgba(74, 163, 255, 0.2);
  }
  .sw.exc {
    border-color: #ff6b6b;
    background: rgba(255, 107, 107, 0.16);
    border-style: dashed;
  }
  .sw.rpdot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    border-color: #06180f;
    background: #35d07f;
  }
  .raw {
    margin: 0;
    max-height: 180px;
    overflow: auto;
    color: #b8c7d6;
    font-size: 10.5px;
    line-height: 1.55;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: ui-monospace, Consolas, monospace;
    background: #070d13;
    border: 1px solid #101a24;
    border-radius: 3px;
    padding: 4px 5px;
  }
  .raw.param {
    max-height: 80px;
  }
  .acts {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 5px;
  }
  .applybox {
    margin-top: 6px;
    padding: 6px 8px;
    border: 1px solid #5c451b;
    background: #12100a;
    border-radius: 4px;
    line-height: 1.65;
  }
  .applybox .prog {
    margin: 3px 0;
  }
  .limits {
    margin-top: 2px;
    padding: 6px 8px;
    background: #080d13;
    border: 1px dashed #1b2a36;
    border-radius: 4px;
    color: #8ea4b5;
    line-height: 1.65;
    font-size: 10px;
  }
  .limits b {
    color: #c9d5e1;
    font-size: 10.5px;
  }
</style>

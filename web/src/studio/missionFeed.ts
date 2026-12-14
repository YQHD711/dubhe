/**
 * 任务（航点）通道（proto/mission.md §6）。
 *
 * 三条必须记住的事实：
 *   1. **seq=0 是 home**（PITFALLS A7）：飞控会静默丢弃对它的写入但照回 ACCEPTED，
 *      所以后端上传时会自动在 seq=0 插一条 home 占位，真实航点从 seq=1 开始。
 *      下载回来的 items[0] 也是 home —— UI 上要画成 home 图标、**编号从 1 开始**，
 *      否则用户会以为多了一条莫名其妙的航点。
 *   2. **上传前必须先下载**（§7 规则 2）：服务端不强制，但 UI 要挡住，
 *      否则会把别人刚编辑的任务直接覆盖掉。
 *   3. **上传是整体替换**（§7 规则 3），不是增量。
 *
 * 坐标：协议里的 lat/lon 是**浮点度**，int32 换算在服务端做（§6），
 * 前端绝对不能自己 ×1e7——两处换算必然有一处错。
 */

import type { MissionTemplateInfo } from '../lib/decode.ts';

export interface MissionItem {
  seq: number;
  command: number;
  frame: number;
  lat: number;
  lon: number;
  alt: number;
  param1: number;
  param2: number;
  param3: number;
  param4: number;
  current: boolean;
  autocontinue: boolean;
}

export interface MissionHome {
  lat: number;
  lon: number;
  alt: number;
}

export const missionState = {
  /** 飞控上的真实航点（已剔除 home，seq 从 1 开始） */
  remote: [] as MissionItem[],
  /** 飞控上的 home（items[0]，可能为空） */
  remoteHome: null as MissionHome | null,
  /** 本地编辑中的航点（seq 从 1 开始，**不含 home**——后端上传时自己插） */
  local: [] as MissionItem[],
  /** 传输状态 */
  dir: '' as '' | 'download' | 'upload',
  stage: 'idle' as 'idle' | 'running' | 'done' | 'failed',
  received: 0,
  total: 0,
  error: '',
  /** 是否已经成功下载过一次（上传的前置条件） */
  downloadedOnce: false,
  lastDownloadAt: 0,
  lastUploadAt: 0,
  /** 已经有本地编辑（用于"未上传改动"判断） */
  touched: false,
  /** 任务通道是否可用（回放/离线时为 false：没有飞控可写） */
  available: false,
  /** 当前选中的航点 seq（0 = 未选中） */
  selected: 0,
  /** 任务统计（由 Rust mission::stats 计算，null = 还没算/没有航点） */
  stats: null as MissionStatsResult | null,
  /** 统计请求的版本号：每次编辑 +1，用来丢弃过期答复 */
  statsRev: 0,
  /** 任务模板目录（mission.templates.result）与筛选状态 */
  templates: {
    list: [] as MissionTemplateInfo[],
    /** 上次筛选的机型；空串 = 全部 */
    vehicle: '',
    loading: false,
    error: ''
  }
};

/** 任务文件 / KML 的两种格式（proto/mission.md）。 */
export type MissionIoFormat = 'kml' | 'json';

/** 与服务端 mission.stats.result 一一对应（proto/mission.md） */
export interface MissionStatsResult {
  waypoints: number;
  distance_m: number;
  max_home_m: number | null;
  climb_m: number;
  descend_m: number;
  time_s: number | null;
  energy_mah: number | null;
  batteries: number | null;
  note: string;
  /** 这份统计对应的航点数，用来判断是不是过期答复 */
  forCount?: number;
}

export function setMissionAvailable(v: boolean): void {
  missionState.available = v;
  if (!v) {
    missionState.downloadedOnce = false;
  }
}

export const CMD_NAMES: Record<number, string> = {
  16: '航点',
  17: '盘旋(无限)',
  18: '盘旋(N 圈)',
  19: '盘旋(N 秒)',
  20: '返航',
  21: '降落',
  22: '起飞',
  82: '样条航点',
  177: '跳转',
  // ---- 以下是不带坐标的动作（DO_ 系）----
  // 它们与航点共用同一份 mission item 列表，飞控按顺序执行。
  93: '延时',
  112: '延时(直到)',
  178: '改变速',
  181: '设 Relay',
  183: '设舵机',
  200: '拍照',
  206: '设相机模式'
};

/**
 * MAV_FRAME。只列我们真的会写入的几个 —— 其它值飞控行为各不相同，
 * 列出来反而容易选错。
 *
 * **默认 6（GLOBAL_RELATIVE_ALT_INT）**：我们发的是 MISSION_ITEM_INT，
 * 经纬度是 deg×1e7 整数，配 int 系 frame 才对得上；
 * 选 3（非 int 系）时飞控会按 float 系解释，高度基准虽然同样相对 home，
 * 但混用 int/float frame 在部分固件版本上会出告警。
 */
export const FRAME_NAMES: Record<number, string> = {
  6: '相对高度 (int)',
  5: '绝对高度 (int)',
  3: '相对 home (米)',
  2: '相对 home (MISSION 系)'
};

/**
 * 每个动作的 param1..param4 含义。**不同 command 完全不同**——
 * 16 的 param1 是停留秒数，19 的 param1 是盘旋秒数，写错了飞控照收不误。
 * 空字符串表示该位不适用（灰掉）。
 */
export const PARAM_LABELS: Record<number, [string, string, string, string]> = {
  16: ['停留(秒)', '接受半径(m)', '过点朝向(°)', ''],
  17: ['盘旋半径(m)', '', '', ''],
  18: ['圈数', '半径(m)', '', ''],
  19: ['盘旋(秒)', '半径(m)', '', ''],
  20: ['', '', '', ''],
  21: ['', '', '', ''],
  22: ['最小俯仰(°)', '', '', ''],
  82: ['停留(秒)', '接受半径(m)', '过点朝向(°)', ''],
  177: ['跳转目标 seq', '重复次数', '', ''],
  // ---- DO_ 系：param 含义来自 MAV_CMD 定义，写错了飞控照收不误 ----
  93: ['延时(秒)', '', '', ''],
  112: ['延时(秒)', '用时(秒)', '', ''],
  178: ['速度(m/s)', '速度类型(-1=默认 0=空速 1=地速)', '', ''],
  181: ['Relay 号(0 基)', '通断(0/1)', '', ''],
  183: ['通道号(1 基)', 'PWM(800-2200)', '', ''],
  200: ['', '', '', ''],
  206: ['相机模式', '', '', '']
};

export function paramLabels(command: number): [string, string, string, string] {
  return PARAM_LABELS[command] ?? ['', '', '', ''];
}

/**
 * 这个动作到底读不读经纬度 / 高度。
 *
 * 依据 ArduPilot 的 mission 处理逻辑：
 *   20 RTL        用 home，不读本条坐标
 *   21 LAND       在原地降落，不读坐标也不读高度
 *   177 JUMP      只是跳转，不读坐标
 *   22 TAKEOFF    原地起飞：经纬度不读（用当前位置），但**高度要读**
 *   其余（16/17/18/19/82）都读坐标
 *
 * 为什么要在 UI 上禁掉：不禁的话用户会改经纬度、发现飞机没去，
 * 然后怀疑是地面站没写进去 —— 实际是飞控根本不看这两个字段。
 */
/**
 * 动作分组。UI 用两级下拉：先选类别再选具体动作，
 * 一次列出十几种命令用户会挑花眼。
 */
export const ACTION_GROUPS: { label: string; commands: number[] }[] = [
  { label: '飞行', commands: [16, 82, 22, 17, 18, 19, 20, 21] },
  { label: '流程', commands: [93, 112, 177] },
  { label: '载荷', commands: [183, 181, 200, 206] },
  { label: '速度', commands: [178] }
];

/**
 * 动作与「位置」的关系。UI 靠它决定说什么话。
 *
 * 原来只有 `coordsUsed` 一个布尔三件套，把 RTL / LAND / JUMP / 一票 DO_ 命令
 * 统统写成「不参与导航」，太笼统 —— 用户的原话是「有些命令是要到坐标才触发的」。
 * 实际上它们各不相同：
 *
 *   nav      NAV_WAYPOINT / LOITER_* / SPLINE：飞到这条的坐标
 *   after    DO_ 系（延时/设舵机/设 Relay/改变速…）：**到达上一个航点后执行**
 *            （ArduPilot 执行到这一条时，飞机就在上一航点；本条的 lat/lon 它不读）
 *   flow     JUMP：纯流程，不涉及位置
 *   home     RTL：用 home 点
 *   here     LAND：在当前位置降落
 *   takeoff  TAKEOFF：用当前位置起飞，只读高度
 */
export type CoordRole = 'nav' | 'after' | 'flow' | 'home' | 'here' | 'takeoff';

export function coordRole(command: number): CoordRole {
  switch (command) {
    case 20:
      return 'home';
    case 21:
      return 'here';
    case 177:
      return 'flow';
    case 22:
      return 'takeoff';
    // DO_ 系：93 延时 / 112 延时(直到) / 178 改变速 / 181 设 Relay / 183 设舵机 /
    // 200 拍照 / 206 相机模式
    case 93:
    case 112:
    case 178:
    case 181:
    case 183:
    case 200:
    case 206:
      return 'after';
    default:
      return 'nav';
  }
}

export function coordsUsed(command: number): { lat: boolean; lon: boolean; alt: boolean } {
  switch (command) {
    // 这一组都不带坐标。DO_ 系动作（93/112/178/181/183/200/206）
    // **飞控仍会读 item 里的 lat/lon**，所以上传时要填 0，
    // 但界面上不该让用户以为要填坐标。
    case 20:
    case 21:
    case 177:
    case 93:
    case 112:
    case 178:
    case 181:
    case 183:
    case 200:
    case 206: {
      return { lat: false, lon: false, alt: false };
    }
    case 22:
      return { lat: false, lon: false, alt: true };
    default:
      return { lat: true, lon: true, alt: true };
  }
}

let transport: ((text: string) => boolean) | null = null;

export function setMissionTransport(fn: ((text: string) => boolean) | null): void {
  transport = fn;
}

/**
 * 异步计算结果的订阅者。
 *
 * missionState 是普通对象（不是 $state），面板靠 refresh() 把它的快照搬进响应式变量。
 * stats / transform 的答复帧走 App.svelte 的 onControl 进来，不会自动触发面板重渲染，
 * 所以要给面板一个"结果到了，重新取快照"的钩子 —— 纯轮询会让它慢 1.5 秒才更新。
 */
const resultListeners = new Set<() => void>();
export function onMissionResult(fn: () => void): () => void {
  resultListeners.add(fn);
  return () => {
    resultListeners.delete(fn);
  };
}
function notifyResult(): void {
  for (const fn of resultListeners) fn();
}

// ---------------------------------------------------------------------------
// 导出 / 导入：一次只允许一个请求
// ---------------------------------------------------------------------------
//
// 用 Promise 而不是把结果塞进 missionState：文件选择/下载是**一次性动作**，
// 调用方需要拿到文本后立刻落盘。放进全局状态反而要额外处理「上一次的旧结果」。
const IO_TIMEOUT_MS = 8000;

interface PendingIo<T> {
  format: MissionIoFormat;
  resolve: (v: T) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

let pendingExport: PendingIo<string> | null = null;
let pendingImport: PendingIo<{ items: MissionItem[]; note: string }> | null = null;
/** 模板生成（mission.template.apply）的一次性等待，与导出/导入同一套超时与拒绝口径 */
let pendingApply: PendingIo<{ items: MissionItem[] }> | null = null;

function rejectPendingIo(reason: string): void {
  if (pendingExport !== null) {
    const p = pendingExport;
    pendingExport = null;
    clearTimeout(p.timer);
    p.reject(new Error(reason));
  }
  if (pendingImport !== null) {
    const p = pendingImport;
    pendingImport = null;
    clearTimeout(p.timer);
    p.reject(new Error(reason));
  }
  if (pendingApply !== null) {
    const p = pendingApply;
    pendingApply = null;
    clearTimeout(p.timer);
    p.reject(new Error(reason));
  }
}

function send(obj: unknown): boolean {
  if (transport === null) return false;
  return transport(JSON.stringify(obj));
}

export function requestDownload(): boolean {
  missionState.dir = 'download';
  missionState.stage = 'running';
  missionState.received = 0;
  missionState.total = 0;
  missionState.error = '';
  const ok = send({ type: 'mission.download' });
  if (!ok) {
    missionState.stage = 'failed';
    missionState.error = '没有可用的连接（合成源 / 回放 / 离线都没有任务通道）';
  }
  return ok;
}

export function requestCurrent(): void {
  send({ type: 'mission.current' });
}

/**
 * 任务统计：把本地草稿发给 Rust 算（纯计算，不碰飞控）。
 *
 *速度和电量由调用方从飞控参数读出来传进来 —— mission crate 不知道参数系统，
 *这样保持它零依赖。0 = 未知，服务端会用默认值并在 note 里说清楚。
 */
export function requestMissionStats(opts: {
  cruise_mps: number;
  climb_mps: number;
  descend_mps: number;
  capacity_mah: number;
  cruise_a: number;
}): boolean {
  const items = missionState.local.map((it) => ({ ...it, seq: it.seq - 1 }));
  const home = missionState.remoteHome === null ? null : { ...missionState.remoteHome };
  missionState.statsRev++;
  return send({ type: 'mission.stats', items, home, ...opts });
}

/**
 * 几何变换：把本地草稿交给 Rust 算，结果由 ingestMissionFrame 的
 * mission.transform.result 分支写回 missionState.local。
 */
export function requestMissionTransform(op: {
  kind: 'translate' | 'rotate' | 'scale' | 'altitude';
  north_m?: number;
  east_m?: number;
  deg?: number;
  factor?: number;
  mode?: 'set' | 'offset';
  value?: number;
}): boolean {
  if (missionState.local.length === 0) return false;
  const items = missionState.local.map((it) => ({ ...it, seq: it.seq - 1 }));
  const home = missionState.remoteHome === null ? null : { ...missionState.remoteHome };
  return send({ type: 'mission.transform', items, op, home });
}

/** 请求某个机型可用的任务模板目录（vehicle 为空串 = 全部） */
export function requestMissionTemplates(vehicle: string): boolean {
  missionState.templates.loading = true;
  missionState.templates.error = '';
  const ok = send({ type: 'mission.templates', vehicle });
  if (!ok) {
    missionState.templates.loading = false;
    missionState.templates.error = '没有可用的连接';
  }
  return ok;
}

/**
 * 按模板生成一条航线（Rust 算几何；结果由 mission.template.result 写回本地草稿）。
 *
 * 与导出/导入同型：一次性动作，用 Promise 把结果交给调用方；超时 8 s。
 */
export function requestMissionTemplateApply(
  id: string,
  vehicle: string,
  center: { lat: number; lon: number },
  values: Record<string, number>
): Promise<{ items: MissionItem[] }> {
  return new Promise((resolve, reject) => {
    if (pendingApply !== null) {
      reject(new Error('上一次生成还没结束'));
      return;
    }
    const timer = setTimeout(() => {
      if (pendingApply !== null && pendingApply.timer === timer) {
        pendingApply = null;
        reject(new Error('生成超时（服务端没有答复）'));
      }
    }, IO_TIMEOUT_MS);
    pendingApply = { format: 'json', resolve, reject, timer };
    if (!send({ type: 'mission.template.apply', id, vehicle, center, values })) {
      clearTimeout(timer);
      pendingApply = null;
      reject(new Error('没有可用的连接'));
    }
  });
}

/** 导出本地草稿。`kml` 只含几何，`json` 是完整任务文件。 */
export function requestMissionExport(format: MissionIoFormat): Promise<string> {
  return new Promise((resolve, reject) => {
    if (missionState.local.length === 0) {
      reject(new Error('本地没有航点'));
      return;
    }
    if (pendingExport !== null) {
      rejectPendingIo('上一次导出还没结束');
    }
    const timer = setTimeout(() => {
      if (pendingExport !== null && pendingExport.timer === timer) {
        const p = pendingExport;
        pendingExport = null;
        p.reject(new Error('导出超时（服务端没有答复）'));
      }
    }, IO_TIMEOUT_MS);
    pendingExport = { format, resolve, reject, timer };
    const items = missionState.local.map((it) => ({ ...it, seq: it.seq - 1 }));
    if (!send({ type: 'mission.export', format, items })) {
      clearTimeout(timer);
      pendingExport = null;
      reject(new Error('没有可用的连接'));
    }
  });
}

/** 导入任务文件 / KML。成功后直接替换本地草稿（不碰飞控）。 */
export function requestMissionImport(
  format: MissionIoFormat,
  text: string
): Promise<{ items: MissionItem[]; note: string }> {
  return new Promise((resolve, reject) => {
    if (text.trim() === '') {
      reject(new Error('文件是空的'));
      return;
    }
    if (pendingImport !== null) {
      rejectPendingIo('上一次导入还没结束');
    }
    const timer = setTimeout(() => {
      if (pendingImport !== null && pendingImport.timer === timer) {
        const p = pendingImport;
        pendingImport = null;
        p.reject(new Error('导入超时（服务端没有答复）'));
      }
    }, IO_TIMEOUT_MS);
    pendingImport = { format, resolve, reject, timer };
    if (!send({ type: 'mission.import', format, text })) {
      clearTimeout(timer);
      pendingImport = null;
      reject(new Error('没有可用的连接'));
    }
  });
}

export function canUpload(): { ok: boolean; reason: string } {
  if (missionState.local.length === 0) return { ok: false, reason: '本地没有航点' };
  if (!missionState.downloadedOnce) {
    return { ok: false, reason: '上传前必须先下载一次飞控上的任务（避免覆盖别人的编辑）' };
  }
  if (missionState.dir !== '' && missionState.stage === 'running') {
    return { ok: false, reason: '上一次任务传输还没结束（同一时刻只允许一个传输）' };
  }
  return { ok: true, reason: '' };
}

export function submitUpload(): boolean {
  const gate = canUpload();
  if (!gate.ok) {
    missionState.error = gate.reason;
    return false;
  }
  missionState.dir = 'upload';
  missionState.stage = 'running';
  missionState.received = 0;
  missionState.total = missionState.local.length;
  missionState.error = '';
  // 上传**不带 home**：后端会在 seq=0 插占位（PITFALLS A7）
  const items = missionState.local.map((it, i) => ({ ...it, seq: i + 1 }));
  const ok = send({ type: 'mission.upload', items });
  if (!ok) {
    missionState.stage = 'failed';
    missionState.error = '控制帧发送失败';
  }
  return ok;
}

// ---------------------------------------------------------------------------
// 服务端帧
// ---------------------------------------------------------------------------

function num(o: Record<string, unknown>, k: string, d = 0): number {
  const v = o[k];
  return typeof v === 'number' && Number.isFinite(v) ? v : d;
}

function parseItem(o: Record<string, unknown>): MissionItem | null {
  const lat = num(o, 'lat', Number.NaN);
  const lon = num(o, 'lon', Number.NaN);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return {
    seq: num(o, 'seq', 0),
    command: num(o, 'command', 16),
    frame: num(o, 'frame', 6),
    lat,
    lon,
    alt: num(o, 'alt', 0),
    param1: num(o, 'param1', 0),
    param2: num(o, 'param2', 0),
    param3: num(o, 'param3', 0),
    param4: num(o, 'param4', 0),
    current: o.current === true,
    autocontinue: o.autocontinue !== false
  };
}

/** 下载完成：items[0] 若是 home 就单独拿出来，其余重新编号 1..N */
function adoptDownloaded(raw: MissionItem[], home: MissionHome | null): void {
  let items = raw;
  let h = home;
  if (items.length > 0 && items[0]!.seq === 0) {
    const first = items[0]!;
    // items[0] 就是 home（PITFALLS A7）——不能把它当成一条航点画出来
    if (h === null) h = { lat: first.lat, lon: first.lon, alt: first.alt };
    items = items.slice(1);
  }
  missionState.remoteHome = h;
  missionState.remote = items.map((it, i) => ({ ...it, seq: i + 1 }));
  // 下载成功就把本地也重置成飞控的内容（避免"下载了但本地还是旧的"）
  missionState.local = missionState.remote.map((it) => ({ ...it }));
  missionState.downloadedOnce = true;
  missionState.lastDownloadAt = performance.now();
  missionState.touched = false;
}

export function ingestMissionFrame(frame: { type: string } & Record<string, unknown>): boolean {
  switch (frame.type) {
    case 'mission.progress': {
      const st = String(frame.stage ?? 'idle');
      missionState.dir = (frame.dir === 'upload' ? 'upload' : 'download') as 'download' | 'upload';
      missionState.stage = (['idle', 'running', 'done', 'failed'].includes(st) ? st : 'idle') as
        'idle' | 'running' | 'done' | 'failed';
      missionState.received = num(frame, 'received', 0);
      missionState.total = num(frame, 'total', 0);
      if (typeof frame.error === 'string') missionState.error = frame.error;
      if (missionState.dir === 'upload' && missionState.stage === 'done') {
        missionState.lastUploadAt = performance.now();
        missionState.touched = false;
        // 上传完成后自动再下载一次核对（§6 要求）
        window.setTimeout(() => requestDownload(), 150);
      }
      return true;
    }
    case 'mission.items': {
      const raw = Array.isArray(frame.items) ? frame.items : [];
      const items: MissionItem[] = [];
      for (const it of raw) {
        if (it === null || typeof it !== 'object') continue;
        const parsed = parseItem(it as Record<string, unknown>);
        if (parsed !== null) items.push(parsed);
      }
      let home: MissionHome | null = null;
      const h = frame.home;
      if (h !== null && typeof h === 'object') {
        const hr = h as Record<string, unknown>;
        const lat = num(hr, 'lat', Number.NaN);
        const lon = num(hr, 'lon', Number.NaN);
        if (Number.isFinite(lat) && Number.isFinite(lon)) home = { lat, lon, alt: num(hr, 'alt', 0) };
      }
      adoptDownloaded(items, home);
      return true;
    }
    case 'mission.stats.result': {
      const r = frame as unknown as MissionStatsResult;
      // 只认数字字段；缺的按"未知"(null)处理，不拿 0 冒充真值
      const f = (k: string): number | null => {
        const v = (r as unknown as Record<string, unknown>)[k];
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
      };
      missionState.stats = {
        waypoints: Math.max(0, Math.round(f('waypoints') ?? 0)),
        distance_m: f('distance_m') ?? 0,
        max_home_m: f('max_home_m'),
        climb_m: f('climb_m') ?? 0,
        descend_m: f('descend_m') ?? 0,
        time_s: f('time_s'),
        energy_mah: f('energy_mah'),
        batteries: f('batteries'),
        note: typeof r.note === 'string' ? r.note : ''
      };
      notifyResult();
      return true;
    }
    case 'mission.transform.result': {
      const raw = Array.isArray(frame.items) ? frame.items : [];
      const items: MissionItem[] = [];
      for (const it of raw) {
        if (it === null || typeof it !== 'object') continue;
        const parsed = parseItem(it as Record<string, unknown>);
        if (parsed !== null) items.push(parsed);
      }
      // parse_items 把 seq 重编成 0..N-1；本地草稿是 1..N（seq=0 是 home 占位）。
      // 这里 +1 还原，否则选中/编辑会全部错位一格。
      missionState.local = items.map((it, i) => ({ ...it, seq: i + 1 }));
      missionState.touched = true;
      notifyResult();
      return true;
    }
    case 'mission.templates.result': {
      missionState.templates = {
        list: Array.isArray(frame.templates) ? (frame.templates as MissionTemplateInfo[]) : [],
        vehicle: typeof frame.vehicle === 'string' ? frame.vehicle : '',
        loading: false,
        error: ''
      };
      notifyResult();
      return true;
    }
    case 'mission.template.result': {
      const raw = Array.isArray(frame.items) ? frame.items : [];
      const items: MissionItem[] = [];
      for (const it of raw) {
        if (it === null || typeof it !== 'object') continue;
        const parsed = parseItem(it as Record<string, unknown>);
        if (parsed !== null) items.push(parsed);
      }
      // 服务端 seq 是 0..N-1；本地草稿是 1..N（与 transform/import 同一条规则）
      missionState.local = items.map((it, i) => ({ ...it, seq: i + 1 }));
      missionState.touched = true;
      if (pendingApply !== null) {
        const p = pendingApply;
        pendingApply = null;
        clearTimeout(p.timer);
        p.resolve({ items: missionState.local.map((it) => ({ ...it })) });
      }
      notifyResult();
      return true;
    }
    case 'mission.export.result': {
      const format = frame.format === 'kml' ? 'kml' : 'json';
      const text = typeof frame.text === 'string' ? frame.text : '';
      if (pendingExport !== null && pendingExport.format === format) {
        const p = pendingExport;
        pendingExport = null;
        clearTimeout(p.timer);
        p.resolve(text);
      }
      return true;
    }
    case 'mission.import.result': {
      const raw = Array.isArray(frame.items) ? frame.items : [];
      const items: MissionItem[] = [];
      for (const it of raw) {
        if (it === null || typeof it !== 'object') continue;
        const parsed = parseItem(it as Record<string, unknown>);
        if (parsed !== null) items.push(parsed);
      }
      // 服务端统一重编成 0..N-1；本地草稿必须 1..N（seq=0 是 home 占位）。
      missionState.local = items.map((it, i) => ({ ...it, seq: i + 1 }));
      missionState.touched = true;
      const note = typeof frame.note === 'string' ? frame.note : '';
      if (pendingImport !== null) {
        const p = pendingImport;
        pendingImport = null;
        clearTimeout(p.timer);
        p.resolve({ items: missionState.local.map((it) => ({ ...it })), note });
      }
      notifyResult();
      return true;
    }
    case 'mission.error': {
      const msg = String(frame.message ?? frame.code ?? '任务通道错误');
      // 导出/导入在等 Promise：服务端报错时必须 reject，否则调用方会悬到超时。
      rejectPendingIo(msg);
      missionState.error = msg;
      missionState.stage = 'failed';
      return true;
    }
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// 本地编辑
// ---------------------------------------------------------------------------

export function defaultAlt(): number {
  return 50;
}

export function makeItem(lat: number, lon: number, alt = defaultAlt()): MissionItem {
  return {
    seq: 0,
    command: 16,
    // 相对 home 的高度（MAV_FRAME_GLOBAL_RELATIVE_ALT_INT）：换别的 frame 会让飞控飞错高度
    frame: 6,
    lat,
    lon,
    alt,
    param1: 0,
    param2: 0,
    param3: 0,
    param4: 0,
    current: false,
    autocontinue: true
  };
}

function renumber(): void {
  for (let i = 0; i < missionState.local.length; i++) missionState.local[i]!.seq = i + 1;
}

export function addWaypoint(lat: number, lon: number, afterSeq = 0): void {
  const item = makeItem(lat, lon);
  if (afterSeq > 0) {
    const idx = missionState.local.findIndex((x) => x.seq === afterSeq);
    missionState.local.splice(idx >= 0 ? idx + 1 : missionState.local.length, 0, item);
  } else {
    missionState.local.push(item);
  }
  renumber();
  missionState.touched = true;
}

export function moveWaypoint(seq: number, lat: number, lon: number): void {
  const it = missionState.local.find((x) => x.seq === seq);
  if (it === undefined) return;
  it.lat = lat;
  it.lon = lon;
  missionState.touched = true;
}

export function removeWaypoint(seq: number): void {
  const idx = missionState.local.findIndex((x) => x.seq === seq);
  if (idx < 0) return;
  missionState.local.splice(idx, 1);
  renumber();
  missionState.touched = true;
}

export function patchWaypoint(seq: number, patch: Partial<MissionItem>): void {
  const it = missionState.local.find((x) => x.seq === seq);
  if (it === undefined) return;
  Object.assign(it, patch);
  missionState.touched = true;
}

export function clearLocal(): void {
  missionState.local = [];
  missionState.touched = true;
}

// ---------------------------------------------------------------------------
// diff（上传前比对）
// ---------------------------------------------------------------------------

export interface MissionDiff {
  added: number;
  removed: number;
  moved: number;
  total: number;
  same: boolean;
}

/** 坐标按 int32 精度比较（§1：1e-7 度），float 直接 !== 会把"没动的点"算成移动 */
function sameCoord(a: MissionItem, b: MissionItem): boolean {
  return Math.round(a.lat * 1e7) === Math.round(b.lat * 1e7) && Math.round(a.lon * 1e7) === Math.round(b.lon * 1e7);
}

export function diffWithRemote(): MissionDiff {
  const local = missionState.local;
  const remote = missionState.remote;
  let moved = 0;
  const n = Math.min(local.length, remote.length);
  for (let i = 0; i < n; i++) {
    if (!sameCoord(local[i]!, remote[i]!) || Math.abs(local[i]!.alt - remote[i]!.alt) > 0.05) moved++;
  }
  return {
    added: Math.max(0, local.length - remote.length),
    removed: Math.max(0, remote.length - local.length),
    moved,
    total: local.length,
    same: local.length === remote.length && local.every((it, i) => sameCoord(it, remote[i]!))
  };
}

/**
 * 固件刷写的前端状态（proto/firmware.md）。
 *
 * ## 三条设计约束
 *
 * 1. **进度只有一个来源**：`firmware.progress` 同时覆盖「下载」与「刷写」，
 *    面板只画一个进度条。分成两条会让用户在「下载完到开始写」之间看到进度条倒退。
 * 2. **REST 发起、WS 观察**：所有动作都是 REST（POST），结果全部从 WS 帧回来。
 *    这样一次刷写只有一个真相来源——不会出现「POST 返回 ok 但实际失败」。
 * 3. **不做轮询型进度**：状态用 `refresh()` 拉一次 + 帧驱动更新。
 *    1 Hz 拉 status 会与事件流打架（status 是快照，事件是增量）。
 */

import type { ControlFrame } from '../lib/decode.ts';

export interface FirmwarePort {
  name: string;
  desc: string;
  kind: string;
}

export interface FirmwareEntry {
  board_id: number;
  url: string;
  platform: string;
  vehicletype: string;
  version: string;
  latest: boolean;
  brand_name: string;
  label: string;
}

export interface FirmwareUi {
  /** 后端当前阶段（idle / downloading / programming / done / failed …） */
  stage: string;
  /** 最近一次进度事件的阶段（可能比 stage 新；用于「刚刚在做什么」的文案） */
  lastStage: string;
  progress: number;
  detail: string;
  execution: number;
  bytes: number;
  total: number;
  busy: boolean;
  ports: FirmwarePort[];
  linkPhase: string;
  linkEndpoint: string;
  manifestLoaded: boolean;
  manifestEntries: number;
  manifestUrl: string;
  /** 最近一次下载成功的路径（刷写默认用它） */
  filePath: string;
  downloadedBytes: number;
  downloadedFromCache: boolean;
  downloadedSource: string;
  /** 最近一次刷写结果（失败时 message 是给人看的） */
  resultOk: boolean | null;
  resultText: string;
  cancelled: boolean;
  refreshedAt: number;
}

export const fwState: FirmwareUi = {
  stage: 'idle',
  lastStage: '',
  progress: 0,
  detail: '',
  execution: 0,
  bytes: 0,
  total: 0,
  busy: false,
  ports: [],
  linkPhase: '',
  linkEndpoint: '',
  manifestLoaded: false,
  manifestEntries: 0,
  manifestUrl: '',
  filePath: '',
  downloadedBytes: 0,
  downloadedFromCache: false,
  downloadedSource: '',
  resultOk: null,
  resultText: '',
  cancelled: false,
  refreshedAt: 0
};

/** 车型 → 板子 → 条目 的缓存（一次拉，面板内筛选） */
export const manifestCache = {
  vehicles: [] as string[],
  platforms: [] as string[],
  entries: [] as FirmwareEntry[],
  /** 上一次查询的参数，避免重复请求 */
  loadedVehicle: '',
  loadedPlatform: ''
};

function token(): string {
  try {
    return localStorage.getItem('rgcs.token') ?? '';
  } catch {
    return '';
  }
}

function url(path: string, extra?: Record<string, string>): string {
  const p = new URLSearchParams();
  const t = token();
  if (t !== '') p.set('token', t);
  if (extra !== undefined) {
    for (const [k, v] of Object.entries(extra)) p.set(k, v);
  }
  const qs = p.toString();
  return qs === '' ? path : path + '?' + qs;
}

async function postJson(path: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(url(path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return { ok: false, error: text.slice(0, 200) };
  }
}

/** 拉一次状态（端口、链路、索引、当前任务）。 */
export async function refresh(): Promise<void> {
  try {
    const res = await fetch(url('/firmware/status'));
    if (!res.ok) return;
    const v: unknown = await res.json();
    if (v === null || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    fwState.stage = typeof o.stage === 'string' ? o.stage : 'idle';
    fwState.progress = typeof o.progress === 'number' ? o.progress : 0;
    fwState.detail = typeof o.detail === 'string' ? o.detail : '';
    fwState.execution = typeof o.execution === 'number' ? o.execution : 0;
    fwState.busy = o.busy === true;
    const link = o.link;
    if (link !== null && typeof link === 'object') {
      const l = link as Record<string, unknown>;
      fwState.linkPhase = typeof l.phase === 'string' ? l.phase : '';
      fwState.linkEndpoint = typeof l.endpoint === 'string' ? l.endpoint : '';
    }
    const ports = Array.isArray(o.ports) ? o.ports : [];
    const list: FirmwarePort[] = [];
    for (const p of ports) {
      if (p === null || typeof p !== 'object') continue;
      const r = p as Record<string, unknown>;
      list.push({
        name: typeof r.name === 'string' ? r.name : '',
        desc: typeof r.desc === 'string' ? r.desc : '',
        kind: typeof r.kind === 'string' ? r.kind : 'unknown'
      });
    }
    fwState.ports = list;
    const m = o.manifest;
    if (m !== null && typeof m === 'object') {
      const r = m as Record<string, unknown>;
      fwState.manifestLoaded = r.loaded === true;
      fwState.manifestEntries = typeof r.entries === 'number' ? r.entries : 0;
      fwState.manifestUrl = typeof r.url === 'string' ? r.url : '';
    }
    fwState.refreshedAt = Date.now();
  } catch {
    /* 后端没起 / 网络抖动：保持上一次状态，不要把界面清空 */
  }
}

/** 拉机型 / 板子 / 条目。`q` 给定时跨机型模糊搜索。 */
export async function loadManifest(vehicle = '', platform = '', q = ''): Promise<void> {
  const extra: Record<string, string> = {};
  if (vehicle !== '') extra.vehicle = vehicle;
  if (platform !== '') extra.platform = platform;
  if (q !== '') extra.q = q;
  try {
    const res = await fetch(url('/firmware/manifest', extra));
    if (!res.ok) return;
    const v: unknown = await res.json();
    if (v === null || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    if (Array.isArray(o.vehicles)) {
      manifestCache.vehicles = o.vehicles.filter((x): x is string => typeof x === 'string');
    }
    if (Array.isArray(o.platforms)) {
      manifestCache.platforms = o.platforms.filter((x): x is string => typeof x === 'string');
    }
    if (Array.isArray(o.entries)) {
      const list: FirmwareEntry[] = [];
      for (const e of o.entries) {
        if (e === null || typeof e !== 'object') continue;
        const r = e as Record<string, unknown>;
        list.push({
          board_id: typeof r.board_id === 'number' ? r.board_id : 0,
          url: typeof r.url === 'string' ? r.url : '',
          platform: typeof r.platform === 'string' ? r.platform : '',
          vehicletype: typeof r.vehicletype === 'string' ? r.vehicletype : '',
          version: typeof r.version === 'string' ? r.version : '',
          latest: r.latest === true,
          brand_name: typeof r.brand_name === 'string' ? r.brand_name : '',
          label: typeof r.label === 'string' ? r.label : ''
        });
      }
      manifestCache.entries = list;
    }
    manifestCache.loadedVehicle = vehicle;
    manifestCache.loadedPlatform = platform;
    const m = o.loaded === true;
    fwState.manifestLoaded = m;
    fwState.manifestEntries = typeof o.entries_total === 'number' ? o.entries_total : fwState.manifestEntries;
  } catch {
    /* 同上 */
  }
}

/** 让后端刷新官方索引（几 MB，首次会有等待）。 */
export async function refreshManifest(): Promise<void> {
  await postJson('/firmware/manifest/refresh', {});
}

/** 下载一个固件 URL（进度走 WS）。 */
export async function startDownload(u: string): Promise<string> {
  const r = await postJson('/firmware/download', { url: u });
  if (r.ok !== true) return typeof r.error === 'string' ? r.error : '下载没能启动';
  return '';
}

export interface IdentifyInfo {
  board_id: number;
  board_rev: number;
  bl_rev: number;
  flash_size: number;
}

export interface IdentifyResult {
  ok: boolean;
  port: string;
  info: IdentifyInfo | null;
  error: string;
}

/**
 * **只读**识别 bootloader：问它是谁，不写 flash。
 *
 * 存在的意义：Android 上没有 /dev/tty 可试，刷写通道（USB → 127.0.0.1:14551）
 * 到底通不通，只能靠这条"只读握手"来判定。通了再谈写。
 */
export async function identifyBoard(port: string, baud = 115200, enterBootloader = true): Promise<IdentifyResult> {
  const r = await postJson('/firmware/identify', { port, baud, enter_bootloader: enterBootloader });
  const info = r.info;
  const parsed =
    info !== null && typeof info === 'object'
      ? ({
          board_id: Number((info as Record<string, unknown>).board_id ?? 0),
          board_rev: Number((info as Record<string, unknown>).board_rev ?? 0),
          bl_rev: Number((info as Record<string, unknown>).bl_rev ?? 0),
          flash_size: Number((info as Record<string, unknown>).flash_size ?? 0)
        } as IdentifyInfo)
      : null;
  return {
    ok: r.ok === true,
    port: typeof r.port === 'string' ? r.port : port,
    info: parsed,
    error: typeof r.error === 'string' ? r.error : ''
  };
}

export interface FlashOptions {
  port: string;
  baud: number;
  file: string;
  boardId: number | null;
  force: boolean;
  fullErase: boolean;
  restoreLink: boolean;
  /** 断开链路前先发 MAV_CMD 246 param1=3，让飞控自己进 bootloader */
  rebootToBootloader: boolean;
}

/** 开始刷写。**会先断开当前链路**（服务端做），进度走 WS。 */
export async function startFlash(o: FlashOptions): Promise<string> {
  const body: Record<string, unknown> = {
    file: o.file,
    force: o.force,
    full_erase: o.fullErase,
    restore_link: o.restoreLink,
    reboot_to_bootloader: o.rebootToBootloader,
    baud: o.baud
  };
  if (o.port !== '') body.port = o.port;
  if (o.boardId !== null) body.board_id = o.boardId;
  const r = await postJson('/firmware/flash', body);
  if (r.ok !== true) return typeof r.error === 'string' ? r.error : '刷写没能启动';
  fwState.resultOk = null;
  fwState.resultText = '';
  return '';
}

export async function cancel(): Promise<void> {
  await postJson('/firmware/cancel', {});
}

/** 上传本机选的固件文件，返回后端路径。 */
export async function upload(file: File): Promise<{ path: string; error: string }> {
  try {
    const res = await fetch(url('/firmware/upload', { name: file.name }), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file
    });
    const v: unknown = await res.json();
    if (v !== null && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (o.ok === true && typeof o.path === 'string') return { path: o.path, error: '' };
      return { path: '', error: typeof o.error === 'string' ? o.error : '上传失败' };
    }
    return { path: '', error: '上传响应无法解析' };
  } catch (e) {
    return { path: '', error: String(e) };
  }
}

/**
 * 吃掉一帧。返回 true 表示这帧属于固件子系统。
 *
 * 用 `execution` 过滤迟到帧：一次任务的 done 之后，队列里可能还有几帧旧事件，
 * 不过滤的话进度条会「完成之后又往回跳」。
 */
export function ingestFirmwareFrame(frame: ControlFrame): boolean {
  switch (frame.type) {
    case 'firmware.progress': {
      if (frame.execution !== 0 && fwState.execution !== 0 && frame.execution < fwState.execution) {
        return true;
      }
      fwState.execution = frame.execution;
      fwState.stage = frame.stage;
      fwState.lastStage = frame.stage;
      fwState.progress = frame.progress;
      fwState.detail = frame.detail;
      fwState.bytes = frame.bytes;
      fwState.total = frame.total;
      fwState.busy = !['idle' as string, 'done' as string, 'failed' as string, 'cancelled' as string].includes(
        frame.stage
      );
      if (frame.stage === 'failed' || frame.stage === 'cancelled') {
        fwState.resultOk = false;
        fwState.resultText = frame.detail;
        fwState.cancelled = frame.stage === 'cancelled';
      }
      return true;
    }
    case 'firmware.downloaded': {
      fwState.filePath = frame.path;
      fwState.downloadedBytes = frame.bytes;
      fwState.downloadedFromCache = frame.from_cache;
      fwState.downloadedSource = frame.source;
      return true;
    }
    case 'firmware.result': {
      fwState.resultOk = frame.ok;
      if (frame.ok && frame.report !== null) {
        const r = frame.report;
        const parts: string[] = [];
        if (typeof r.board_id === 'number') parts.push('board_id ' + r.board_id);
        if (typeof r.crc === 'number') parts.push('CRC 0x' + (r.crc >>> 0).toString(16));
        if (typeof r.image_bytes === 'number') parts.push((r.image_bytes / 1024).toFixed(1) + ' KB');
        if (typeof r.elapsed_ms === 'number') parts.push((r.elapsed_ms / 1000).toFixed(1) + ' s');
        fwState.resultText = '刷写成功：' + parts.join(' · ');
      } else {
        fwState.resultText = frame.message !== '' ? frame.message : '刷写失败';
      }
      fwState.busy = false;
      return true;
    }
    case 'firmware.error': {
      fwState.resultOk = false;
      fwState.resultText = frame.code + (frame.message !== '' ? '：' + frame.message : '');
      fwState.busy = false;
      return true;
    }
    case 'firmware.manifest': {
      if (frame.state === 'loading') {
        fwState.detail = '正在下载固件索引…';
      } else if (frame.state === 'ready') {
        fwState.manifestLoaded = true;
        fwState.manifestEntries = frame.entries;
        fwState.detail = '固件索引已更新：' + frame.entries + ' 条';
      } else if (frame.state === 'failed') {
        fwState.detail = '索引下载失败：' + frame.message;
      }
      return true;
    }
    default:
      return false;
  }
}

/** 阶段 → 中文（面板与提示共用，避免两处各写一套）。 */
export const STAGE_TEXT: Record<string, string> = {
  idle: '空闲',
  downloading: '下载固件',
  preparing: '读取固件',
  enter_bootloader: '进入 bootloader',
  identifying: '识别设备',
  erasing: '擦除 flash',
  programming: '写入固件',
  verifying: '校验 CRC',
  rebooting: '重启飞控',
  done: '完成',
  failed: '失败',
  cancelled: '已取消'
};

export function stageText(stage: string): string {
  return STAGE_TEXT[stage] ?? stage;
}

/** PX4 官方版本（GitHub Releases）：一条 = 一个 tag 下这块板的一个 .px4 资产 */
export interface Px4Version {
  tag: string;
  channel: string;
  asset: string;
  url: string;
  size: number;
  published: string;
}

/** PX4 版本缓存（按 board_id 拉一次） */
export const px4Cache = {
  boardId: 0,
  boardName: '',
  versions: [] as Px4Version[],
  loaded: false,
  /** 非空 = 这次没拉到，界面直接显示原因（不编造列表） */
  error: ''
};

/**
 * 拉 PX4 官方版本列表。
 *
 * 板名映射在后端（board_id → px4_fmu-v6c 这类），前端只负责渲染。
 * 查不到映射时后端返回 ok:false + error，这里原样透出 —— 「这块板没有 PX4 固件」
 * 与「网络失败」必须能分清。
 */
export async function loadPx4(boardId?: number): Promise<void> {
  const extra: Record<string, string> = {};
  if (boardId !== undefined && boardId > 0) extra.board_id = String(boardId);
  try {
    const res = await fetch(url('/firmware/px4', extra));
    if (!res.ok) {
      px4Cache.error = 'HTTP ' + res.status;
      return;
    }
    const v: unknown = await res.json();
    const o = (v ?? {}) as Record<string, unknown>;
    if (o.ok !== true) {
      px4Cache.error = typeof o.error === 'string' ? o.error : 'PX4 索引不可用';
      px4Cache.versions = [];
      px4Cache.loaded = false;
      return;
    }
    px4Cache.boardId = typeof o.board_id === 'number' ? o.board_id : 0;
    px4Cache.boardName = typeof o.board_name === 'string' ? o.board_name : '';
    const list: Px4Version[] = [];
    if (Array.isArray(o.versions)) {
      for (const e of o.versions) {
        if (e === null || typeof e !== 'object') continue;
        const r = e as Record<string, unknown>;
        list.push({
          tag: typeof r.tag === 'string' ? r.tag : '',
          channel: typeof r.channel === 'string' ? r.channel : '',
          asset: typeof r.asset === 'string' ? r.asset : '',
          url: typeof r.url === 'string' ? r.url : '',
          size: typeof r.size === 'number' ? r.size : 0,
          published: typeof r.published === 'string' ? r.published : ''
        });
      }
    }
    px4Cache.versions = list.filter((x) => x.url !== '');
    px4Cache.loaded = true;
    px4Cache.error = '';
  } catch (e) {
    px4Cache.error = e instanceof Error ? e.message : '请求失败';
  }
}

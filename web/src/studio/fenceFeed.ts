/**
 * 多边形围栏通道（proto/fence.md）。
 *
 * 上传没有逐条回执：服务端先写 FENCE_TOTAL = 顶点数 + 2（含 return point
 * 与闭合点），等回读确认后逐条推 FENCE_POINT。这里只发请求并展示结果。
 */
import type { FencePointRaw } from '../lib/decode';

export interface FencePolygonState {
  /** 飞控里的围栏（null = 没有多边形围栏） */
  returnPoint: FencePointRaw | null;
  vertices: FencePointRaw[];
  dir: '' | 'download' | 'upload';
  stage: 'idle' | 'running' | 'done' | 'failed';
  received: number;
  total: number;
  error: string;
  available: boolean;
}

export const fencePolyState: FencePolygonState = {
  returnPoint: null,
  vertices: [],
  dir: '',
  stage: 'idle',
  received: 0,
  total: 0,
  error: '',
  available: false
};

let transport: ((text: string) => boolean) | null = null;

export function setFenceTransport(fn: ((text: string) => boolean) | null): void {
  transport = fn;
}

export function setFenceAvailable(v: boolean): void {
  fencePolyState.available = v;
}

export function ingestFenceFrame(frame: { type: string } & Record<string, unknown>): boolean {
  switch (frame.type) {
    case 'fence.polygon': {
      const rp = frame.return_point as Record<string, unknown> | null | undefined;
      fencePolyState.returnPoint =
        rp && typeof rp === 'object'
          ? { lat: Number(rp.lat ?? 0), lon: Number(rp.lon ?? 0) }
          : null;
      const raw = Array.isArray(frame.vertices) ? frame.vertices : [];
      fencePolyState.vertices = raw.map((p) => {
        const r = p as Record<string, unknown>;
        return { lat: Number(r.lat ?? 0), lon: Number(r.lon ?? 0) };
      });
      return true;
    }
    case 'fence.progress': {
      fencePolyState.dir = frame.dir === 'upload' ? 'upload' : 'download';
      fencePolyState.stage =
        frame.stage === 'done' ? 'done' : frame.stage === 'failed' ? 'failed' : 'running';
      fencePolyState.received = Number(frame.received ?? 0);
      fencePolyState.total = Number(frame.total ?? 0);
      if (fencePolyState.stage === 'running') fencePolyState.error = '';
      return true;
    }
    case 'fence.error': {
      fencePolyState.error = String(frame.message ?? frame.code ?? '围栏操作失败');
      fencePolyState.stage = 'failed';
      return true;
    }
    default:
      return false;
  }
}

function send(obj: Record<string, unknown>): boolean {
  if (transport === null) {
    fencePolyState.error = '未连接：无法下发围栏命令';
    return false;
  }
  fencePolyState.error = '';
  fencePolyState.dir = obj.type === 'fence.polygon.set' ? 'upload' : 'download';
  fencePolyState.stage = 'running';
  fencePolyState.received = 0;
  fencePolyState.total = 0;
  return transport(JSON.stringify(obj));
}

export function requestFenceGet(): boolean {
  return send({ type: 'fence.polygon.get' });
}

export function requestFenceSet(vertices: FencePointRaw[], return_point?: FencePointRaw | null): boolean {
  const obj: Record<string, unknown> = { type: 'fence.polygon.set', vertices };
  if (return_point) obj.return_point = return_point;
  return send(obj);
}

export function requestFenceClear(): boolean {
  return send({ type: 'fence.polygon.clear' });
}

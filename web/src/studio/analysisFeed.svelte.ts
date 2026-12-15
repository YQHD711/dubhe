/**
 * 原生分析作业的前端状态机（proto/analysis.md）。
 *
 * 和 logFeed 分开：日志的请求/响应用的是普通对象 + 面板镜像；分析结果是多次作业、
 * 每工具一个当前作业，所以这里直接用 Svelte rune（.svelte.ts）让工具视图自动刷新。
 */
import type { ControlFrame } from '../lib/decode';
import { analysisWindowState } from './analysisWindow.svelte.ts';
import { mergeTimeWindowParams } from './analysisWindow.ts';

export interface AnalysisJobView {
  reqId: string;
  tool: string;
  status: 'running' | 'done' | 'error';
  stage: string;
  pct: number;
  result: Record<string, unknown> | null;
  elapsedMs: number;
  code: string;
  error: string;
  startedAt: number;
}

export const analysisState = $state<{
  /** tool id → 当前（最近一次）作业 reqId */
  current: Record<string, string>;
  jobs: Record<string, AnalysisJobView>;
}>({ current: {}, jobs: {} });

let transport: ((text: string) => boolean) | null = null;
let seq = 0;

export function setAnalysisTransport(fn: ((text: string) => boolean) | null): void {
  transport = fn;
  if (fn === null) {
    // 断线：在途作业不会再有结果，明确标红而不是让转圈一直转。
    for (const job of Object.values(analysisState.jobs)) {
      if (job.status === 'running') {
        job.status = 'error';
        job.code = 'disconnected';
        job.error = '连接已断开，分析中断；请重连后重试';
      }
    }
  }
}

export function hasAnalysisTransport(): boolean {
  return transport !== null;
}

function cancelJob(reqId: string): void {
  if (transport !== null) transport(JSON.stringify({ type: 'log.analyze.cancel', req_id: reqId }));
}

/** 取消某工具当前在途的作业（若有）。 */
export function cancelAnalysis(tool: string): void {
  const id = analysisState.current[tool];
  if (!id) return;
  const job = analysisState.jobs[id];
  if (job && job.status === 'running') cancelJob(id);
}

/**
 * 发起一次分析。同一工具先取消旧的在途作业；结果由 `ingestAnalysisFrame` 填入。
 * 返回 reqId（即使发送失败也已建好错误态作业，供视图显示原因）。
 */
export function runAnalysis(tool: string, params: Record<string, unknown> = {}): string {
  const prev = analysisState.current[tool];
  if (prev) {
    const old = analysisState.jobs[prev];
    if (old && old.status === 'running') cancelJob(prev);
  }
  seq += 1;
  const reqId = `${tool}-${Date.now().toString(36)}-${seq}`;
  const job: AnalysisJobView = {
    reqId,
    tool,
    status: 'running',
    stage: '已排队',
    pct: 0,
    result: null,
    elapsedMs: 0,
    code: '',
    error: '',
    startedAt: Date.now()
  };
  analysisState.jobs[reqId] = job;
  analysisState.current[tool] = reqId;
  if (transport === null) {
    job.status = 'error';
    job.code = 'disconnected';
    job.error = '没有可用的连接（gcsd 未连接）';
    return reqId;
  }
  // 框选区间是全局意图，但只对后端支持时间窗的工具生效；表单里显式填写的时间优先。
  const finalParams = mergeTimeWindowParams(tool, params, analysisWindowState.range, analysisWindowState.enabled);
  if (!transport(JSON.stringify({ type: 'log.analyze', req_id: reqId, tool, params: finalParams }))) {
    job.status = 'error';
    job.code = 'send_failed';
    job.error = '控制帧发送失败';
  }
  return reqId;
}

/** 处理 `log.analyze.*` 帧；是这类帧返回 true（App 的分发链据此提前 return）。 */
export function ingestAnalysisFrame(frame: ControlFrame): boolean {
  switch (frame.type) {
    case 'log.analyze.progress': {
      const job = analysisState.jobs[frame.req_id];
      if (job && job.status === 'running') {
        job.stage = frame.stage;
        job.pct = Math.max(0, Math.min(100, frame.pct));
      }
      return true;
    }
    case 'log.analyze.result': {
      const job = analysisState.jobs[frame.req_id];
      if (job) {
        job.status = 'done';
        job.pct = 100;
        job.stage = '完成';
        job.result = frame.data;
        job.elapsedMs = frame.elapsed_ms;
        job.error = '';
        job.code = '';
      }
      return true;
    }
    case 'log.analyze.error': {
      const job = analysisState.jobs[frame.req_id];
      if (job) {
        job.status = 'error';
        job.code = frame.code;
        job.error = frame.message || frame.code;
      }
      return true;
    }
    default:
      return false;
  }
}

/** 测试/探针用：清空状态。 */
export function resetAnalysisForTest(): void {
  analysisState.current = {};
  analysisState.jobs = {};
  transport = null;
  seq = 0;
}

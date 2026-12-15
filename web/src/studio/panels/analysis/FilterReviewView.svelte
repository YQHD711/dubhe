<script lang="ts">
  /** FilterReview 原生视图：陀螺噪声谱（pre / post_logged / estimated_current）、当前滤波、候选预测与参数导出。 */
  import { onDestroy } from 'svelte';
  import { analysisState, runAnalysis, cancelAnalysis } from '../../analysisFeed.svelte.ts';
  import AnalysisChart from './AnalysisChart.svelte';
  import { copyText, downloadText } from './analysisExport';

  let { logPath, logKind }: { logPath: string; logKind: string } = $props();
  let timeStart = $state<string | number>('');
  let timeEnd = $state<string | number>('');
  let sampleSource = $state('auto');
  let windowSize = $state<string | number>(1024);
  let axisIdx = $state(0);
  let note = $state('');

  interface AxisData {
    axis?: string;
    frequency_hz?: number[];
    post_frequency_hz?: number[] | null;
    psd_db?: {
      pre?: (number | null)[];
      post_logged?: (number | null)[] | null;
      estimated_current?: (number | null)[] | null;
    };
    rms?: { pre?: number | null; post_logged?: number | null; estimated_current?: number | null };
    peak_in_band?: Record<string, { hz?: number; psd_db?: number } | null>;
  }
  interface Candidate {
    name?: string;
    valid?: boolean;
    warnings?: string[];
    overall?: {
      band_rms_dps?: number | null;
      delta_db_vs_current?: number | null;
      peak_psd_db?: number | null;
      peak_hz?: number | null;
    };
    param_text?: string;
  }
  interface FRData {
    channels?: {
      sensor?: number;
      axes?: AxisData[];
      sample_rate_hz?: number;
      windows_used?: number;
      windows_total?: number;
    }[];
    time_window?: { start_s?: number; end_s?: number; windows_used?: number; windows_total?: number };
    current_filters?: {
      lowpass?: { hz?: number | null; configured_hz?: number | null; param?: string };
      notches?: {
        slot?: number;
        enabled?: boolean;
        mode_name?: string;
        effective_enabled?: boolean;
        warnings?: string[];
        target_hz?: { min?: number; max?: number; mean?: number };
      }[];
      warnings?: string[];
    };
    comparisons?: Candidate[];
    recommendations?: { name?: string; delta_db_vs_current?: number | null; note?: string }[];
    recommended?: string | null;
    param_export?: { current?: string; candidates?: { name?: string; text?: string }[] };
    warnings?: string[];
  }
  const job = $derived(
    analysisState.current['filter_review'] ? analysisState.jobs[analysisState.current['filter_review']] : undefined
  );
  const data = $derived(job && job.status === 'done' ? (job.result as unknown as FRData) : null);
  const canRun = $derived(logKind === 'dataflash' && logPath !== '');
  const channel = $derived(data?.channels?.[0] ?? null);
  const axes = $derived(channel?.axes ?? []);
  const ax = $derived(axes[axisIdx] ?? axes[0] ?? null);
  const freq = $derived(ax?.frequency_hz ?? []);
  const psdSeries = $derived.by(() => {
    const out: { name: string; x?: number[]; y: (number | null)[] }[] = [];
    if (!ax || freq.length === 0) return out;
    const p = ax.psd_db ?? {};
    if (p.pre) out.push({ name: '滤波前 pre', x: freq, y: p.pre });
    if (p.post_logged) out.push({ name: '记录的后滤波 post', x: freq, y: p.post_logged });
    if (p.estimated_current) out.push({ name: '当前滤波估计', x: freq, y: p.estimated_current });
    return out;
  });

  onDestroy(() => cancelAnalysis('filter_review'));

  function num(v: string | number): number | null {
    if (v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  function start(): void {
    note = '';
    const p: Record<string, unknown> = { sample_source: sampleSource, window_size: num(windowSize) ?? 1024 };
    const ts = num(timeStart),
      te = num(timeEnd);
    if (ts !== null) p.time_start_s = ts;
    if (te !== null) p.time_end_s = te;
    if (ts !== null && te !== null && te <= ts) {
      note = '时间止必须大于时间起';
      return;
    }
    axisIdx = 0;
    runAnalysis('filter_review', p);
  }
  async function copyParam(text: string | undefined, what: string): Promise<void> {
    if (!text) return;
    note = (await copyText(text)) ? `已复制 ${what}` : '复制失败：剪贴板不可用';
  }
</script>

<div class="frv">
  {#if !canRun}
    <div class="hint">
      {logPath === ''
        ? '先在「文件」页打开一份 ArduPilot .bin 日志（需包含 GYR/IMU 数据）。'
        : 'FilterReview 仅支持 ArduPilot DataFlash .bin。'}
    </div>
  {:else}
    <div class="bar">
      <label>时间起 s<input type="number" min="0" step="1" placeholder="自动" bind:value={timeStart} /></label>
      <label>时间止 s<input type="number" min="0" step="1" placeholder="自动" bind:value={timeEnd} /></label>
      <label>
        数据源<select bind:value={sampleSource}>
          <option value="auto">自动</option><option value="raw">raw GYR</option><option value="batch">batch IMU</option>
        </select>
      </label>
      <label>
        FFT 窗口<select bind:value={windowSize}>
          <option value={512}>512</option><option value={1024}>1024</option><option value={2048}>2048</option><option
            value={4096}
          >
            4096
          </option>
        </select>
      </label>
      <button class="btn primary" onclick={start} disabled={job?.status === 'running'}>
        {job?.status === 'running' ? '分析中…' : '分析噪声谱'}
      </button>
      {#if job?.status === 'done'}<span class="ok">完成 · {job.elapsedMs} ms</span>{/if}
      {#if note}<span class="note">{note}</span>{/if}
    </div>
    {#if job?.status === 'running'}<div class="hint">分析中：{job.stage} · {job.pct.toFixed(0)}%</div>{/if}
    {#if job?.status === 'error'}<div class="errbox">
        分析失败：{job.error} <span class="dim">({job.code})</span>
      </div>{/if}
    {#if data}
      {#if data.warnings?.length}<div class="warnbox">
          {#each data.warnings as w, i (i)}<div>· {w}</div>{/each}
        </div>{/if}
      <div class="summary">
        <span>
          <b>窗口</b>
          {data.time_window?.start_s?.toFixed(1) ?? '—'}–{data.time_window?.end_s?.toFixed(1) ?? '—'} s · 有效窗 {channel?.windows_used ??
            0}/{channel?.windows_total ?? 0}
        </span>
        <span><b>当前低通</b> {data.current_filters?.lowpass?.hz ?? '—'} Hz</span>
        <span>
          <b>陷波</b>
          {(data.current_filters?.notches ?? [])
            .filter((n) => n.enabled)
            .map((n) => `#${n.slot ?? '?'} ${n.mode_name ?? ''}`)
            .join('；') || '未启用'}
        </span>
        {#if data.recommended}<span><b>建议候选</b> <em>{data.recommended}</em></span>{/if}
      </div>
      {#if axes.length > 1}
        <div class="tabs">
          {#each axes as a, i (a.axis ?? i)}<button class="tab" class:on={i === axisIdx} onclick={() => (axisIdx = i)}>
              轴 {a.axis ?? i}
            </button>{/each}
        </div>
      {/if}
      {#if ax?.rms}
        <div class="cards">
          <div class="card">
            <span class="cl">滤波前 RMS</span><span class="cv">{ax.rms.pre?.toFixed(5) ?? '—'} <i>rad/s</i></span>
          </div>
          <div class="card">
            <span class="cl">记录的后滤波 RMS</span><span class="cv">
              {ax.rms.post_logged?.toFixed(5) ?? '—'} <i>rad/s</i>
            </span>
          </div>
          <div class="card">
            <span class="cl">当前滤波估计 RMS</span><span class="cv">
              {ax.rms.estimated_current?.toFixed(5) ?? '—'} <i>rad/s</i>
            </span>
          </div>
          <div class="card">
            <span class="cl">估计谱峰值</span><span class="cv">
              {ax.peak_in_band?.estimated_current?.psd_db?.toFixed(1) ?? '—'}
              <i>dB @ {ax.peak_in_band?.estimated_current?.hz?.toFixed(1) ?? '—'} Hz</i>
            </span>
          </div>
        </div>
      {/if}
      <div class="panel">
        <div class="ph">陀螺噪声谱 PSD（dB，轴 {ax?.axis ?? '—'}；对数频率轴）</div>
        <AnalysisChart title="" xLabel="频率 Hz" yLabel="PSD dB" series={psdSeries} height={220} xLog />
      </div>
      {#if data.comparisons?.length}
        <div class="panel">
          <div class="ph">
            候选滤波改动：预测噪声（按 20–1000 Hz 频段 RMS；WebTools 无自动推荐，recommended 为 RGCS 按最低 RMS
            的辅助排序）
          </div>
          <table class="tbl">
            <thead>
              <tr><th>候选</th><th>Δ vs 当前</th><th>频段 RMS</th><th>峰值 dB @ Hz</th><th>有效</th><th></th></tr>
            </thead>
            <tbody>
              {#each data.comparisons as c (c.name ?? '')}
                <tr class:bad={c.valid === false}>
                  <td class="mono">{c.name}</td>
                  <td
                    class:good={typeof c.overall?.delta_db_vs_current === 'number' && c.overall.delta_db_vs_current < 0}
                  >
                    {c.overall?.delta_db_vs_current?.toFixed(3) ?? '—'} dB
                  </td>
                  <td>{c.overall?.band_rms_dps?.toFixed(5) ?? '—'}</td>
                  <td>{c.overall?.peak_psd_db?.toFixed(1) ?? '—'} @ {c.overall?.peak_hz?.toFixed(1) ?? '—'}</td>
                  <td>{c.valid === false ? '否' : '是'}</td>
                  <td>
                    {#if c.param_text}
                      <button class="btn" onclick={() => void copyParam(c.param_text, `${c.name}.param`)}>复制</button>
                      <button
                        class="btn"
                        onclick={() => downloadText(`${c.name ?? 'candidate'}.param`, c.param_text ?? '')}
                      >
                        下载
                      </button>
                    {/if}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
          {#if data.recommendations?.length}
            <div class="dim small">
              辅助排序：{data.recommendations
                .map((r) => `${r.name ?? ''}（${r.delta_db_vs_current?.toFixed(2) ?? '—'} dB）`)
                .join('；')}
            </div>
          {/if}
        </div>
      {/if}
      <div class="panel">
        <div class="ph">当前滤波配置 .param（与 WebTools Save Parameters 逐字节同格式）</div>
        <pre class="raw">{data.param_export?.current ?? '（空）'}</pre>
        <div class="acts">
          <button class="btn" onclick={() => void copyParam(data?.param_export?.current, '当前滤波 .param')}>
            复制
          </button>
          <button class="btn" onclick={() => downloadText('filter.param', data?.param_export?.current ?? '')}>
            下载 filter.param
          </button>
        </div>
      </div>
    {:else if job?.status !== 'running' && job?.status !== 'error'}
      <div class="hint">
        点「分析噪声谱」：读取 raw/batch 陀螺数据，计算 FFT
        噪声谱、当前滤波效果与候选改动的预测噪声（含动态跟踪候选）。需要日志里有原始 GYR 或 batch IMU 数据。
      </div>
    {/if}
  {/if}
</div>

<style>
  .frv {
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
  .bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px 9px;
    padding: 6px 8px;
    background: #0a1219;
    border: 1px solid #14222d;
    border-radius: 5px;
  }
  .bar label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: #8ea4b5;
    white-space: nowrap;
  }
  .bar input[type='number'] {
    width: 70px;
    font: inherit;
    font-size: 11px;
    color: #dbe2ee;
    background: #070d13;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 4px;
  }
  .bar select {
    font: inherit;
    font-size: 11px;
    color: #dbe2ee;
    background: #070d13;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 3px;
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
  .ok {
    color: #35d07f;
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
    padding: 5px 7px;
    color: #ffb3b3;
    background: #1a0a0a;
    border: 1px solid #4a1212;
    border-radius: 4px;
    line-height: 1.6;
  }
  .warnbox {
    padding: 5px 7px;
    color: #e3c98e;
    background: #1a1307;
    border: 1px solid #38290f;
    border-radius: 4px;
    line-height: 1.6;
  }
  .summary {
    display: flex;
    flex-wrap: wrap;
    gap: 3px 12px;
    color: #8ea4b5;
    line-height: 1.6;
  }
  .summary b {
    color: #c9d5e1;
  }
  .summary em {
    font-style: normal;
    color: #ffb020;
  }
  .tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .tab {
    font: inherit;
    font-size: 11px;
    color: #9db1c2;
    background: #071018;
    border: 1px solid #1b2a36;
    border-radius: 4px;
    padding: 3px 8px;
    cursor: pointer;
  }
  .tab.on {
    color: #06090d;
    background: #4aa3ff;
    border-color: #4aa3ff;
  }
  .cards {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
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
  }
  .cv i {
    font-style: normal;
    font-weight: 400;
    font-size: 9px;
    color: #5d7486;
  }
  .panel {
    min-width: 0;
    padding: 6px 8px;
    background: #0a1219;
    border: 1px solid #14222d;
    border-radius: 4px;
  }
  .ph {
    color: #8ea4b5;
    font-size: 10.5px;
    margin-bottom: 3px;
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
    padding: 2px 5px 2px 0;
    border-bottom: 1px solid #14222d;
  }
  .tbl td {
    padding: 2.5px 5px 2.5px 0;
    border-bottom: 1px solid #0f1c27;
    color: #9db1c2;
    white-space: nowrap;
  }
  .tbl tr.bad td {
    color: #a68c66;
  }
  .tbl .mono {
    font-family: ui-monospace, Consolas, monospace;
    color: #b8c7d6;
  }
  .tbl .good {
    color: #35d07f;
  }
  .raw {
    margin: 0;
    max-height: 150px;
    overflow: auto;
    color: #b8c7d6;
    font-size: 10.5px;
    line-height: 1.55;
    white-space: pre-wrap;
    font-family: ui-monospace, Consolas, monospace;
  }
  .acts {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 5px;
  }
</style>

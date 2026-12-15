<script lang="ts">
  /** PIDReview 原生视图：时域 / 频域 / 阶跃响应 / 参数分段。 */
  import { onDestroy } from 'svelte';
  import { analysisState, runAnalysis, cancelAnalysis } from '../../analysisFeed.svelte.ts';
  import AnalysisChart from './AnalysisChart.svelte';

  let { logPath, logKind }: { logPath: string; logKind: string } = $props();
  let axis = $state('roll');
  let source = $state('auto');
  let fftWindow = $state<string | number>(512);
  let timeStart = $state<string | number>('');
  let timeEnd = $state<string | number>('');
  let note = $state('');

  interface StepStats {
    final?: number | null;
    unreliable?: boolean;
    rise_time_s?: number | null;
    peak?: number | null;
    peak_time_s?: number | null;
    overshoot_pct?: number | null;
    settling_time_s?: number | null;
    settled?: boolean;
  }
  interface Series {
    time_s?: number[];
    target?: (number | null)[];
    response?: (number | null)[];
    output?: (number | null)[];
    error?: (number | null)[];
  }
  interface PidData {
    axis?: string;
    id?: string;
    source?: string;
    warnings?: string[];
    time_window?: { start_s?: number; end_s?: number; fft_window?: number; sample_count?: number };
    time_domain?: { sample_count?: number; series?: Series };
    frequency?: {
      available?: boolean;
      fft_window?: number;
      average_sample_rate_hz?: number;
      freq_hz?: number[];
      segments?: {
        segment?: number;
        window_count?: number;
        keys?: Record<string, { amplitude_db?: (number | null)[] }>;
      }[];
    };
    step_response?: {
      available?: boolean;
      time_s?: number[];
      response?: (number | null)[];
      stats?: StepStats | null;
      tests?: { segment?: number; estimate_count?: number; stats?: StepStats | null; unreliable?: boolean }[];
    };
    stats?: StepStats | null;
    segments?: {
      index?: number;
      start_s?: number;
      end_s?: number | null;
      params?: Record<string, number | string | null>;
      sample_count?: number;
      batches?: { start_s?: number; end_s?: number; samples?: number; sample_rate_hz?: number }[];
    }[];
  }
  const job = $derived(
    analysisState.current['pid_review'] ? analysisState.jobs[analysisState.current['pid_review']] : undefined
  );
  const data = $derived(job && job.status === 'done' ? (job.result as unknown as PidData) : null);
  const canRun = $derived(logKind === 'dataflash' && logPath !== '');
  const stats = $derived(data?.step_response?.stats ?? data?.stats ?? null);

  const stepSeries = $derived(
    data?.step_response?.available && data.step_response.time_s?.length
      ? [{ name: '阶跃响应', x: data.step_response.time_s, y: data.step_response.response ?? [] }]
      : []
  );
  const timeSeries = $derived.by(() => {
    const s = data?.time_domain?.series;
    if (!s?.time_s?.length) return [];
    const out: { name: string; x?: number[]; y: (number | null)[] }[] = [];
    if (s.target) out.push({ name: '目标 target', x: s.time_s, y: s.target });
    if (s.response) out.push({ name: '响应 response', x: s.time_s, y: s.response });
    if (s.error) out.push({ name: '误差 error', x: s.time_s, y: s.error });
    return out;
  });
  const freqSeries = $derived.by(() => {
    const f = data?.frequency;
    const keys = f?.segments?.[0]?.keys;
    if (!f?.freq_hz?.length || !keys) return [];
    const out: { name: string; x?: number[]; y: (number | null)[] }[] = [];
    for (const k of ['target', 'response', 'error', 'output']) {
      const arr = keys[k]?.amplitude_db;
      if (arr?.length) out.push({ name: k, x: f.freq_hz, y: arr });
    }
    return out;
  });

  onDestroy(() => cancelAnalysis('pid_review'));

  function num(v: string | number): number | null {
    if (v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  function f(v: number | null | undefined, d = 3): string {
    return v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d);
  }
  function start(): void {
    note = '';
    const p: Record<string, unknown> = { axis, source, fft_window: num(fftWindow) ?? 512 };
    const ts = num(timeStart),
      te = num(timeEnd);
    if (ts !== null) p.time_start_s = ts;
    if (te !== null) p.time_end_s = te;
    if (ts !== null && te !== null && te <= ts) {
      note = '时间止必须大于时间起';
      return;
    }
    runAnalysis('pid_review', p);
  }
</script>

<div class="pv">
  {#if !canRun}
    <div class="hint">
      {logPath === ''
        ? '先在「文件」页打开一份 ArduPilot .bin 日志（需含 RATE/PID 数据），再回来分析。'
        : 'PIDReview 仅支持 ArduPilot DataFlash .bin。'}
    </div>
  {:else}
    <div class="bar">
      <label>
        轴<select bind:value={axis}>
          <option value="roll">Roll</option><option value="pitch">Pitch</option><option value="yaw">Yaw</option>
        </select>
      </label>
      <label>
        消息<select bind:value={source}>
          <option value="auto">自动（优先 RATE）</option><option value="rate">RATE</option><option value="pid">
            PID 消息
          </option>
        </select>
      </label>
      <label>
        FFT 窗口<select bind:value={fftWindow}>
          <option value={256}>256</option><option value={512}>512</option><option value={1024}>1024</option><option
            value={2048}
          >
            2048
          </option><option value={4096}>4096</option>
        </select>
      </label>
      <label>时间起 s<input type="number" min="0" step="1" placeholder="全部" bind:value={timeStart} /></label>
      <label>时间止 s<input type="number" min="0" step="1" placeholder="全部" bind:value={timeEnd} /></label>
      <button class="btn primary" onclick={start} disabled={job?.status === 'running'}>
        {job?.status === 'running' ? '分析中…' : '分析 PID'}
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
        <span><b>轴</b> {data.axis ?? axis}</span>
        <span><b>消息</b> {data.id ?? '—'}（{data.source ?? source}）</span>
        <span>
          <b>窗口</b>
          {f(data.time_window?.start_s, 1)}–{f(data.time_window?.end_s, 1)} s · {data.time_window?.sample_count ?? 0} 样本
        </span>
        {#if data.frequency?.average_sample_rate_hz}<span>
            <b>平均采样率</b>
            {f(data.frequency.average_sample_rate_hz, 2)} Hz
          </span>{/if}
        <span><b>分段</b> {data.segments?.length ?? 0} 段</span>
      </div>
      <div class="cards">
        <div class="card"><span class="cl">阶跃终值</span><span class="cv">{f(stats?.final, 3)}</span></div>
        <div class="card">
          <span class="cl">上升时间</span><span class="cv">{f(stats?.rise_time_s, 3)} <i>s</i></span>
        </div>
        <div class="card">
          <span class="cl">超调</span><span class="cv">{f(stats?.overshoot_pct, 2)} <i>%</i></span>
        </div>
        <div class="card">
          <span class="cl">峰值 / 时刻</span><span class="cv">
            {f(stats?.peak, 3)} <i>@ {f(stats?.peak_time_s, 3)} s</i>
          </span>
        </div>
        <div class="card">
          <span class="cl">调节时间</span><span class="cv">{f(stats?.settling_time_s, 3)} <i>s</i></span>
        </div>
        <div class="card">
          <span class="cl">阶跃估计可信度</span><span class="cv" class:bad={stats?.unreliable}>
            {stats === null || stats === undefined ? '无统计' : stats.unreliable ? '不可靠' : '可靠'}
          </span>
        </div>
      </div>
      <div class="grid">
        <div class="panel">
          <div class="ph">时域：目标 / 响应 / 误差</div>
          <AnalysisChart title="" xLabel="时间 s" yLabel="rad/s" series={timeSeries} height={190} />
        </div>
        <div class="panel">
          <div class="ph">频域幅值（第一个分段，dB）</div>
          {#if freqSeries.length > 0}
            <AnalysisChart title="" xLabel="频率 Hz" yLabel="dB" series={freqSeries} height={190} xLog />
          {:else}<div class="hint">该分段/窗口没有可用频谱（窗口太少或采样率不足）。</div>{/if}
        </div>
        <div class="panel">
          <div class="ph">阶跃响应估计</div>
          {#if stepSeries.length > 0}
            <AnalysisChart title="" xLabel="时间 s" yLabel="响应" series={stepSeries} height={170} />
          {:else}<div class="hint">
              没有可用的阶跃估计（采样率/激励不足）。WebTools 在相同输入下同样为空或 unreliable。
            </div>{/if}
        </div>
      </div>
      {#if data.segments?.length}
        <div class="panel">
          <div class="ph">按参数变化分段</div>
          <table class="tbl">
            <thead>
              <tr>
                <th>#</th><th>起 s</th><th>止 s</th><th>样本</th><th>KP</th><th>KI</th><th>KD</th><th>FF</th><th>
                  D_FF
                </th><th>I_max</th>
              </tr>
            </thead>
            <tbody>
              {#each data.segments as sg (sg.index ?? 0)}
                <tr>
                  <td>{sg.index ?? '—'}</td><td>{f(sg.start_s, 2)}</td><td>
                    {sg.end_s === null || sg.end_s === undefined ? '—' : f(sg.end_s, 2)}
                  </td><td>{sg.sample_count ?? '—'}</td>
                  <td>{sg.params?.KP ?? '—'}</td><td>{sg.params?.KI ?? '—'}</td><td>{sg.params?.KD ?? '—'}</td><td>
                    {sg.params?.FF ?? '—'}
                  </td><td>{sg.params?.D_FF ?? '—'}</td><td>{sg.params?.I_max ?? '—'}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    {:else if job?.status !== 'running' && job?.status !== 'error'}
      <div class="hint">
        点「分析 PID」：读取 RATE/PID 消息，输出时域、频域（FFT 幅值）、阶跃响应估计与按参数变化分段。阶跃指标沿用
        WebTools 口径（低采样率/激励不足时可能判为不可靠）。
      </div>
    {/if}
  {/if}
</div>

<style>
  .pv {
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
    width: 68px;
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
  .btn.primary {
    color: #06090d;
    background: #4aa3ff;
    border-color: #4aa3ff;
    font-weight: 600;
  }
  .btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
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
  .cards {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .card {
    flex: 1 1 115px;
    min-width: 105px;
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
  .cv.bad {
    color: #ffb020;
  }
  .cv i {
    font-style: normal;
    font-weight: 400;
    font-size: 9px;
    color: #5d7486;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
    gap: 7px;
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
    padding: 2px 5px 2px 0;
    border-bottom: 1px solid #0f1c27;
    color: #9db1c2;
    white-space: nowrap;
  }
</style>

<script lang="ts">
  /** 空速拟合（AirspeedFit）原生视图：飞行日志空速比 ARSPD_RATIO 拟合、曲线、导出与送入参数。 */
  import { onDestroy } from 'svelte';
  import { analysisState, runAnalysis, cancelAnalysis } from '../../analysisFeed.svelte.ts';
  import AnalysisChart from './AnalysisChart.svelte';
  import type { AnalysisChartSeries } from './chartTypes';
  import { buildParamChanges, writeParamChanges, type ParamChange, type WriteOutcome } from './analysisParamApply';
  import { copyText, downloadText } from './analysisExport';

  let { logPath, logKind }: { logPath: string; logKind: string } = $props();

  // ---- 与后端 airspeed_fit 参数一致（见 crates/logtools/src/airspeed_fit.rs 头注释） ----
  interface Seed {
    ratio?: number | null;
    k?: number | null;
    ratio_stderr?: number | null;
    wind_ne?: [number | null, number | null];
    residual_rms_ms?: number | null;
    n_samples?: number;
    course_spread_deg?: number | null;
    warnings?: string[];
    non_positive_ratio?: boolean;
    weak_course_variation?: boolean;
    ratio_weakly_determined?: boolean;
  }
  interface SensorSeries {
    u?: (number | null)[];
    pred?: (number | null)[];
    resid?: (number | null)[];
    pred_before?: (number | null)[] | null;
    resid_before?: (number | null)[] | null;
  }
  interface Sensor {
    instance?: number;
    index?: number;
    ratio_name?: string;
    use_name?: string;
    current_ratio?: number | null;
    use?: boolean | null;
    devid?: number | null;
    health_all_one?: boolean;
    is_primary?: boolean;
    start_time_s?: number | null;
    end_time_s?: number | null;
    n_samples?: number;
    diff_press?: { min_pa?: number | null; max_pa?: number | null };
    seed?: Seed | null;
    ratio?: number | null;
    k?: number | null;
    ratio_stderr?: number | null;
    residual_rms_ms?: number | null;
    residual_mean_ms?: number | null;
    rms_before_ms?: number | null;
    mean_before_ms?: number | null;
    ratio_before?: number | null;
    delta_pct?: number | null;
    delta_pct_display?: string | null;
    ratio_round?: number | null;
    ratio_display?: string | null;
    series?: SensorSeries | null;
    warnings?: string[];
  }
  interface Fit {
    iterations?: number;
    n_samples?: number;
    series_points?: number;
    dt_s?: number | null;
    stride?: number;
    target_rate_hz?: number | null;
    q_wind?: number | null;
    r_meas?: number | null;
    wind_drift_ms?: number | null;
    wind_mean_ne?: [number | null, number | null];
    time_s?: (number | null)[];
    wind_n?: (number | null)[];
    wind_e?: (number | null)[];
    wind_sigma_n?: (number | null)[];
    wind_sigma_e?: (number | null)[];
    measured_tas_ms?: (number | null)[];
    ekf_wind_n?: (number | null)[] | null;
    ekf_wind_e?: (number | null)[] | null;
  }
  interface FlightTrace {
    sensor?: number;
    instance?: number;
    name?: string;
    time_s?: (number | null)[];
    airspeed_ms?: (number | null)[];
  }
  interface FlightData {
    airspeed?: FlightTrace[];
    ground_speed?: { time_s?: (number | null)[]; value_ms?: (number | null)[] };
    altitude?: { time_s?: (number | null)[]; value_m?: (number | null)[] };
    roll?: { time_s?: (number | null)[]; value_deg?: (number | null)[] } | null;
  }
  interface VelSource {
    name?: string;
    family?: string;
    core?: number;
    has_ekf_wind?: boolean;
    n_samples?: number;
  }
  interface AirspeedFitData {
    schema?: number;
    kind?: string;
    status?: 'ok' | 'insufficient_samples';
    time_window?: {
      start_s?: number | null;
      end_s?: number | null;
      auto?: boolean;
      auto_start_s?: number | null;
      auto_end_s?: number | null;
      auto_mean_dp_pa?: number | null;
      default_start_s?: number | null;
      default_end_s?: number | null;
    };
    log?: {
      start_time_s?: number | null;
      end_time_s?: number | null;
      flight_lo_s?: number | null;
      flight_hi_s?: number | null;
      field_elevation_m?: number | null;
      field_time_s?: number | null;
      takeoff?: { lat?: number; lng?: number } | null;
      baro_samples?: number;
      pos_samples?: number;
      combined?: {
        n_keep?: number;
        start_s?: number | null;
        end_s?: number | null;
        has_ekf_wind?: boolean;
      };
    };
    temperature?: {
      source?: string;
      ground_temp_c?: number | null;
      isa_ground_temp_c?: number | null;
      isa_display_c?: number | null;
      baro_gnd_temp_c?: number | null;
      field_elevation_m?: number | null;
      density_altitude_m?: number | null;
      avg_eas2tas?: number | null;
      avg_eas2tas_pct?: number | null;
    };
    sources?: VelSource[];
    velocity_source?: VelSource;
    sensors?: Sensor[];
    fit?: Fit | null;
    param_export?: {
      filename?: string;
      text?: string;
      params?: Record<string, number>;
      out_of_typical_range?: string[];
      warnings?: string[];
      available?: boolean;
    };
    flight_data?: FlightData | null;
    warnings?: string[];
  }

  let timeStart = $state<string | number>('');
  let timeEnd = $state<string | number>('');
  let tempMode = $state<'isa' | 'baro' | 'custom'>('isa');
  let groundTemp = $state<string | number>('');
  let velocitySource = $state('');
  let qLog = $state(-1.5);
  let note = $state('');
  let copyMsg = $state('');
  let selectedSensor = $state(0);
  let lastLogPath = $state('');
  let seenLogPath = $state('');

  // ---- 送入参数/写入飞控（显式确认 + 串行回执，同 MAGFit 的 applybox） ----
  let showApply = $state(false);
  let applying = $state(false);
  let applyDone = $state(0);
  let applyTotal = $state(0);
  let applyError = $state('');
  let applyOk = $state(false);
  let stopRequested = $state(false);
  let applyOutcome = $state<WriteOutcome | null>(null);

  const TEMP_LABEL: Record<string, string> = {
    isa: 'ISA 标准大气（离线默认）',
    baro: 'BARO.GndTemp（日志记录）',
    custom: '自定义地面温度'
  };

  const job = $derived(
    analysisState.current['airspeed_fit'] ? analysisState.jobs[analysisState.current['airspeed_fit']] : undefined
  );
  const data = $derived(job && job.status === 'done' ? (job.result as unknown as AirspeedFitData) : null);
  const canRun = $derived(logKind === 'dataflash' && logPath !== '');
  const stale = $derived(!!data && lastLogPath !== '' && lastLogPath !== logPath);
  const sensors = $derived(data?.sensors ?? []);
  const sensor = $derived(sensors[selectedSensor] ?? sensors[0] ?? null);
  const fit = $derived(data?.fit ?? null);
  const fitTime = $derived(xOf(fit?.time_s));
  const sourceOptions = $derived(data?.sources ?? []);
  const paramText = $derived(data?.param_export?.text ?? '');
  const paramFile = $derived(data?.param_export?.filename || 'AirspeedFit.param');
  const paramAvailable = $derived(data?.param_export?.available === true && paramText !== '');
  const qValue = $derived(Math.pow(10, qLog));
  const qLabel = $derived(qValue.toFixed(qValue < 0.01 ? 4 : qValue < 0.1 ? 3 : 2));
  const qHint = $derived(
    qValue <= 0.002
      ? '≈ 常风：风基本不漂移'
      : qValue >= 0.3
        ? '风可快速漂移；可能吸收真实残差，谨慎使用'
        : '默认 0.032：适合大多数飞行'
  );
  const changes = $derived.by((): ParamChange[] => {
    const base = buildParamChanges(data?.param_export?.params ?? null);
    return base.map((ch) => {
      if (ch.current !== null) return ch;
      const s = sensors.find((x) => x.ratio_name === ch.name);
      const cur = s && typeof s.current_ratio === 'number' ? s.current_ratio : null;
      if (cur === null) return ch;
      return { ...ch, current: cur, changed: Math.abs(cur - ch.value) > 1e-9 };
    });
  });
  const changedCount = $derived(changes.filter((c) => c.changed).length);

  const flightSeries = $derived.by((): AnalysisChartSeries[] => {
    const out: AnalysisChartSeries[] = [];
    const fd = data?.flight_data;
    if (!fd) return out;
    for (const a of fd.airspeed ?? []) {
      out.push({
        name: a.name ?? '空速 ' + ((a.instance ?? 0) + 1),
        x: xOf(a.time_s),
        y: a.airspeed_ms ?? []
      });
    }
    if (fd.ground_speed?.time_s?.length) {
      out.push({ name: 'EKF 地速', x: xOf(fd.ground_speed.time_s), y: fd.ground_speed.value_ms ?? [] });
    }
    return out;
  });
  const altitudeSeries = $derived.by((): AnalysisChartSeries[] => {
    const a = data?.flight_data?.altitude;
    if (!a?.time_s?.length) return [];
    return [{ name: '高度 RelHomeAlt', x: xOf(a.time_s), y: a.value_m ?? [], color: '#7ad7f0' }];
  });
  const rollSeries = $derived.by((): AnalysisChartSeries[] => {
    const r = data?.flight_data?.roll;
    if (!r?.time_s?.length) return [];
    return [{ name: '滚转', x: xOf(r.time_s), y: r.value_deg ?? [], color: '#c77dff' }];
  });
  const tasSeries = $derived.by((): AnalysisChartSeries[] => {
    const out: AnalysisChartSeries[] = [];
    const f = fit;
    if (!f || fitTime.length === 0) return out;
    out.push({ name: '测量真空速 |Vg−W|', x: fitTime, y: f.measured_tas_ms ?? [], color: '#e6eef7' });
    const se = sensor?.series;
    if (se?.pred_before?.length) {
      out.push({ name: '校准前（当前 ratio）', x: fitTime, y: se.pred_before, color: '#ffb020' });
    }
    if (se?.pred?.length) {
      out.push({ name: '校准后（建议 ratio）', x: fitTime, y: se.pred, color: '#35d07f' });
    }
    return out;
  });
  const residSeries = $derived.by((): AnalysisChartSeries[] => {
    const out: AnalysisChartSeries[] = [];
    const se = sensor?.series;
    if (!fit || fitTime.length === 0 || !se) return out;
    if (se.resid_before?.length) {
      out.push({ name: '校准前残差', x: fitTime, y: se.resid_before, color: '#ffb020' });
    }
    if (se.resid?.length) {
      out.push({ name: '校准后残差', x: fitTime, y: se.resid, color: '#35d07f' });
    }
    return out;
  });
  const windSeries = $derived.by((): AnalysisChartSeries[] => {
    const out: AnalysisChartSeries[] = [];
    const f = fit;
    if (!f || fitTime.length === 0) return out;
    if (f.wind_n?.length) out.push({ name: '估计 Wn（北）', x: fitTime, y: f.wind_n, color: '#4aa3ff' });
    if (f.wind_e?.length) out.push({ name: '估计 We（东）', x: fitTime, y: f.wind_e, color: '#ffb020' });
    if (f.ekf_wind_n?.length) out.push({ name: '机载 EKF Wn', x: fitTime, y: f.ekf_wind_n, color: '#7ad7f0' });
    if (f.ekf_wind_e?.length) out.push({ name: '机载 EKF We', x: fitTime, y: f.ekf_wind_e, color: '#e3b96e' });
    return out;
  });

  onDestroy(() => {
    cancelAnalysis('airspeed_fit');
  });

  // 切换日志时清掉与旧日志相关的临时 UI 状态（结果是否来自旧日志由 stale 提示）。
  $effect(() => {
    if (seenLogPath !== logPath) {
      seenLogPath = logPath;
      velocitySource = '';
      selectedSensor = 0;
      showApply = false;
      applyOk = false;
      applyError = '';
      copyMsg = '';
      note = '';
    }
  });

  function xOf(a: (number | null | undefined)[] | null | undefined): number[] {
    return (a ?? []).map((v) => (typeof v === 'number' ? v : NaN));
  }
  function fmt(v: number | null | undefined, d = 3): string {
    return v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d);
  }
  function toNum(v: string | number): number | null {
    if (v === '' || v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  function resetApply(): void {
    showApply = false;
    applyOk = false;
    applyError = '';
    applying = false;
    applyDone = 0;
    applyTotal = 0;
    stopRequested = false;
    applyOutcome = null;
  }

  function start(): void {
    note = '';
    copyMsg = '';
    resetApply();
    const p: Record<string, unknown> = {};
    const ts = toNum(timeStart);
    const te = toNum(timeEnd);
    if (ts !== null && ts < 0) {
      note = '时间起不能为负（日志时间轴从 0 开始）';
      return;
    }
    if (te !== null && te < 0) {
      note = '时间止不能为负（日志时间轴从 0 开始）';
      return;
    }
    if (ts !== null) p.time_start_s = ts;
    if (te !== null) p.time_end_s = te;
    if (ts !== null && te !== null && te <= ts) {
      note = '时间止必须大于时间起';
      return;
    }
    if (tempMode === 'custom') {
      const g = toNum(groundTemp);
      if (g === null) {
        note = '自定义温度需填写地面温度（℃）';
        return;
      }
      if (g < -80 || g > 60) {
        note = '地面温度需在 -80..60 ℃ 之间';
        return;
      }
      p.temperature_source = 'custom';
      p.ground_temp_c = g;
    } else if (tempMode === 'baro') {
      p.temperature_source = 'baro';
    }
    p.q_wind = qValue;
    if (velocitySource !== '') p.velocity_source = velocitySource;
    lastLogPath = logPath;
    selectedSensor = 0;
    runAnalysis('airspeed_fit', p);
  }

  async function copyParam(): Promise<void> {
    if (!paramText) return;
    copyMsg = (await copyText(paramText)) ? '已复制 .param 文本' : '复制失败：剪贴板不可用';
  }
  function downloadParam(): void {
    if (!paramText) return;
    downloadText(paramFile, paramText);
  }
  function toggleApply(): void {
    showApply = !showApply;
    applyOk = false;
    applyError = '';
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
      changes,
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

<div class="afv">
  {#if !canRun}
    <div class="hint">
      {#if logPath === ''}
        先在左侧「文件」页签打开一份 ArduPilot DataFlash <code>.bin</code> 日志，再回到「工具」→ 空速拟合。
      {:else}
        当前日志是 <b>{logKind || '未知格式'}</b>：空速拟合只对标 ArduPilot DataFlash <code>.bin</code>
        （需要 ARSP 空速计、XKF1/NKF1 EKF 地速、BARO 静压、POS 高度数据）。
      {/if}
    </div>
  {:else}
    <div class="controls">
      <div class="crow">
        <label>时间起 s<input type="number" min="0" step="1" placeholder="自动" bind:value={timeStart} /></label>
        <label>时间止 s<input type="number" min="0" step="1" placeholder="自动" bind:value={timeEnd} /></label>
        <label>
          温度源<select bind:value={tempMode}>
            <option value="isa">ISA 标准大气（离线默认）</option>
            <option value="baro">BARO.GndTemp（日志记录）</option>
            <option value="custom">自定义地面温度</option>
          </select>
        </label>
        {#if tempMode === 'custom'}
          <label>
            地面温度 ℃<input type="number" step="0.1" min="-80" max="60" placeholder="如 15" bind:value={groundTemp} />
          </label>
        {/if}
        <label>
          速度源<select bind:value={velocitySource}>
            <option value="">自动（首个 EKF 源）</option>
            {#each sourceOptions as s (s.name ?? '')}
              <option value={s.name ?? ''}>{s.name ?? '—'}{s.has_ekf_wind ? ' · 含 EKF 风' : ''}</option>
            {/each}
          </select>
        </label>
      </div>
      <div class="crow">
        <label class="qrow">
          风过程噪声 <code>log10(q)</code>
          <input type="range" min="-3" max="0" step="0.05" bind:value={qLog} />
        </label>
        <span class="qval">q = {qLabel} <i>(m/s)/√s</i></span>
        <span class="dim small">{qHint}</span>
      </div>
    </div>

    <div class="runbar">
      <button class="btn primary" onclick={start} disabled={job?.status === 'running'}>
        {job?.status === 'running' ? '拟合中…' : data ? '重新拟合' : '开始拟合'}
      </button>
      {#if job?.status === 'running'}
        <button class="btn" onclick={() => cancelAnalysis('airspeed_fit')}>取消</button>
        <div class="prog"><div class="pfill" style="width:{job.pct}%"></div></div>
        <span class="stage">{job.stage} · {job.pct.toFixed(0)}%</span>
      {:else if job?.status === 'done'}
        <span class="ok">完成 · {job.elapsedMs} ms</span>
      {/if}
      {#if note}<span class="note">{note}</span>{/if}
    </div>

    {#if job?.status === 'error'}
      <div class="errbox">分析失败：{job.error} <span class="code">{job.code}</span></div>
    {/if}
    {#if stale}
      <div class="warnbox">
        下方结果来自先前打开的日志，不是当前日志 <b>{logPath}</b>；请点「重新拟合」。
      </div>
    {/if}

    {#if job?.status === 'running' && !data}
      <div class="hint">正在读取 ARSP / EKF 速度 / BARO / POS 并拟合风与空速比…</div>
    {:else if !data}
      <div class="hint">
        点击「开始拟合」：默认自动选取飞行中空速较高的时间窗（在 STAT.isFlying 飞行段内，按 Δp 均值 1/4 阈值取首末），用
        EKF 地速与估计风拟合每个空速计的
        <code>ARSPD_RATIO</code>。日志需包含 ARSP、XKF1/NKF1、BARO、POS。可选时间窗、温度源与风过程噪声 q。
      </div>
    {:else}
      <div class="results">
        {#if data.status === 'insufficient_samples'}
          <div class="warnbox">
            <b>有效样本不足，未得到可用拟合。</b>
            窗口内至少需要 4 个空速计 Δp &gt; 0 且数值有效的样本；请调整时间窗（或检查空速计/静压数据）后重试。
            {#if data.warnings?.length}
              {#each data.warnings as w, i (i)}<div>· {w}</div>{/each}
            {/if}
          </div>
        {:else if data.warnings?.length}
          <div class="warnbox">
            <b>提示：</b>{#each data.warnings as w, i (i)}<div>· {w}</div>{/each}
          </div>
        {/if}

        <div class="summary">
          <span>
            <b>窗口</b>
            {fmt(data.time_window?.start_s, 1)}–{fmt(data.time_window?.end_s, 1)} s
            {#if data.time_window?.auto}
              <em>
                （自动检测 {fmt(data.time_window?.auto_start_s, 1)}–{fmt(data.time_window?.auto_end_s, 1)} s → 取整）
              </em>
            {:else}
              <em>（手动指定）</em>
            {/if}
          </span>
          <span>
            <b>有效样本</b>
            {data.log?.combined?.n_keep ?? '—'} → 拟合 {fit?.n_samples ?? '—'} 点
            {#if fit?.stride}<em>（抽稀 ×{fit.stride}，dt {fmt(fit.dt_s, 2)} s）</em>{/if}
          </span>
          <span>
            <b>温度</b>
            {TEMP_LABEL[data.temperature?.source ?? ''] ?? data.temperature?.source ?? '—'} · 地面 {fmt(
              data.temperature?.ground_temp_c,
              1
            )} ℃
            <em>
              （ISA {fmt(data.temperature?.isa_ground_temp_c, 2)} ℃ · 场高 {fmt(data.temperature?.field_elevation_m, 0)} m
              · 密度高度 {fmt(data.temperature?.density_altitude_m, 0)} m · 平均 EAS2TAS
              {#if typeof data.temperature?.avg_eas2tas_pct === 'number'}
                {data.temperature.avg_eas2tas_pct >= 0 ? '+' : ''}{data.temperature.avg_eas2tas_pct.toFixed(1)}%
              {:else}
                —
              {/if}）
            </em>
          </span>
          <span>
            <b>速度源</b>
            {data.velocity_source?.name ?? '—'}
            {#if data.velocity_source?.has_ekf_wind}<em>（含机载 EKF 风叠加）</em>{/if}
          </span>
        </div>

        {#if sensors.length > 1}
          <div class="ctabs" role="tablist" aria-label="空速计">
            {#each sensors as s, i (s.instance ?? i)}
              <button
                type="button"
                class="ctab"
                class:on={(sensor?.instance ?? sensors[0]?.instance ?? -1) === (s.instance ?? -1)}
                onclick={() => (selectedSensor = i)}
              >
                空速计 {(s.instance ?? i) + 1}
              </button>
            {/each}
          </div>
        {/if}

        {#if sensor}
          <div class="cards">
            <div class="card">
              <span class="cl">建议 {sensor.ratio_name ?? 'ARSPD_RATIO'}</span>
              <span class="cv accent">{sensor.ratio_display ?? fmt(sensor.ratio, 3)}</span>
              <span class="cs">
                1σ ±{fmt(sensor.ratio_stderr, 3)}
                {#if sensor.seed}
                  · 常风初值 {fmt(sensor.seed.ratio, 3)}{/if}
              </span>
            </div>
            <div class="card">
              <span class="cl">当前日志值</span>
              <span class="cv">{fmt(sensor.current_ratio, 3)}</span>
              <span class="cs">变化 <b class="note">{sensor.delta_pct_display ?? '—'}%</b></span>
            </div>
            <div class="card">
              <span class="cl">残差 RMS：拟合前 → 拟合后</span>
              <span class="cv">
                {fmt(sensor.rms_before_ms, 2)} → <b class="ok">{fmt(sensor.residual_rms_ms, 2)}</b> <i>m/s</i>
              </span>
              <span class="cs">均值 {fmt(sensor.mean_before_ms, 2)} → {fmt(sensor.residual_mean_ms, 2)} m/s</span>
            </div>
            <div class="card">
              <span class="cl">拟合样本 / 外层迭代</span>
              <span class="cv">{fit?.n_samples ?? '—'} <i>点</i> / {fit?.iterations ?? '—'} <i>轮</i></span>
              <span class="cs">窗口有效 {data.log?.combined?.n_keep ?? '—'} · 抽稀 ×{fit?.stride ?? '—'}</span>
            </div>
            <div class="card">
              <span class="cl">风漂移（窗口内）</span>
              <span class="cv">{fmt(fit?.wind_drift_ms, 2)} <i>m/s</i></span>
              <span class="cs">r_meas {fmt(fit?.r_meas, 2)} m/s · q {qLabel}</span>
            </div>
            <div class="card">
              <span class="cl">传感器状态</span>
              <span class="cv">
                {sensor.use === false ? '未启用' : sensor.use === true ? '已启用' : 'USE 未找到'}
              </span>
              <span class="cs">
                健康 {sensor.health_all_one ? '✓' : '✗'} · 主传感器 {sensor.is_primary ? '是' : '否'} · {sensor.n_samples ??
                  0} 样本
              </span>
            </div>
          </div>
        {/if}

        {#if fit && tasSeries.length > 0}
          <div class="charts">
            <div class="panel">
              <div class="ph">测量真空速 vs 各传感器校准空速（x = 窗口内时间 s）</div>
              <AnalysisChart title="" xLabel="时间 s" yLabel="真空速 m/s" series={tasSeries} height={185} />
            </div>
            {#if residSeries.length > 0}
              <div class="panel">
                <div class="ph">残差 = 测量真空速 − 校准空速（拟合前 / 拟合后，m/s）</div>
                <AnalysisChart title="" xLabel="时间 s" yLabel="残差 m/s" series={residSeries} height={185} />
              </div>
            {/if}
            {#if windSeries.length > 0}
              <div class="panel">
                <div class="ph">
                  风估计（北/东分量）{#if fit.ekf_wind_n?.length}与机载 EKF 风（浅色）{:else}（本日志无 XKF2/NKF2 风，无
                    EKF 叠加）{/if}
                </div>
                <AnalysisChart title="" xLabel="时间 s" yLabel="风速 m/s" series={windSeries} height={185} />
              </div>
            {/if}
          </div>
        {/if}

        {#if flightSeries.length > 0 || altitudeSeries.length > 0 || rollSeries.length > 0}
          <div class="charts">
            {#if flightSeries.length > 0}
              <div class="panel">
                <div class="ph">飞行数据：空速计读数与 EKF 地速（m/s）</div>
                <AnalysisChart title="" xLabel="时间 s" yLabel="速度 m/s" series={flightSeries} height={170} />
              </div>
            {/if}
            {#if altitudeSeries.length > 0}
              <div class="panel">
                <div class="ph">高度（POS.RelHomeAlt，m）</div>
                <AnalysisChart title="" xLabel="时间 s" yLabel="高度 m" series={altitudeSeries} height={140} />
              </div>
            {/if}
            {#if rollSeries.length > 0}
              <div class="panel">
                <div class="ph">滚转（ATT.Roll，°）：转弯/盘旋段更适合分离风与空速比</div>
                <AnalysisChart title="" xLabel="时间 s" yLabel="滚转 °" series={rollSeries} height={140} />
              </div>
            {/if}
          </div>
        {/if}

        {#if sensor?.seed}
          {@const sd = sensor.seed}
          <details class="fold">
            <summary>常风交叉检查与可观测性诊断（初值；最终 ratio 来自时变风联合拟合）</summary>
            <table class="pt">
              <thead>
                <tr>
                  <th>seed ratio</th>
                  <th>1σ</th>
                  <th>常风 Wn / We (m/s)</th>
                  <th>残差 RMS (m/s)</th>
                  <th>航向离散 (°)</th>
                  <th>样本</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td class="new">{fmt(sd.ratio, 4)}</td>
                  <td>{fmt(sd.ratio_stderr, 4)}</td>
                  <td>{fmt(sd.wind_ne?.[0], 2)} / {fmt(sd.wind_ne?.[1], 2)}</td>
                  <td>{fmt(sd.residual_rms_ms, 2)}</td>
                  <td>{fmt(sd.course_spread_deg, 1)}</td>
                  <td>{sd.n_samples ?? '—'}</td>
                </tr>
              </tbody>
            </table>
            <div class="dim small">
              航向变化 &lt; 10° 或 ratio 的 1σ/ratio ≥ 10% 时会告警；常风假设下风与空速比只有在转弯/盘旋时才能可靠分离。
            </div>
          </details>
        {/if}

        {#if paramAvailable}
          <div class="two">
            <div class="panel">
              <div class="ph">建议参数差异（{changes.length} 项；当前值 → 建议值）</div>
              {#if changes.length === 0}
                <div class="dim small">没有可导出的参数。</div>
              {:else}
                <table class="pt">
                  <thead>
                    <tr><th>参数</th><th>当前</th><th>建议</th><th>变化</th></tr>
                  </thead>
                  <tbody>
                    {#each changes as ch (ch.name)}
                      <tr class:chg={ch.changed}>
                        <td class="pn">{ch.name}</td>
                        <td>{fmt(ch.current, 3)}</td>
                        <td class="new">{fmt(ch.value, 3)}</td>
                        <td>
                          {#if ch.changed && ch.current !== null && ch.current !== 0}
                            {((ch.value - ch.current) / ch.current) * 100 >= 0 ? '+' : ''}{(
                              ((ch.value - ch.current) / ch.current) *
                              100
                            ).toFixed(1)}%
                          {:else if ch.changed}
                            变更
                          {:else}
                            <span class="dim">一致</span>
                          {/if}
                        </td>
                      </tr>
                    {/each}
                  </tbody>
                </table>
              {/if}
              {#if data.param_export?.out_of_typical_range?.length}
                <div class="warnbox">
                  超出典型范围 1.0–3.0：{data.param_export.out_of_typical_range.join(
                    '、'
                  )}。请先核对空速管、静压与窗口数据再写入。
                </div>
              {/if}
              <div class="dim small">
                建议值为四舍五入到 3 位小数的 .param
                值（与导出文本一致）；当前值优先取参数面板已加载值，未加载时用日志内记录值。
              </div>
            </div>
            <div class="panel">
              <div class="ph">.param 预览（与页面 Save Parameters 同格式）</div>
              <pre class="raw param">{paramText || '（没有可导出的参数）'}</pre>
              <div class="acts">
                <button class="btn" onclick={() => void copyParam()} disabled={!paramText}>复制</button>
                <button class="btn" onclick={downloadParam} disabled={!paramText}>下载 {paramFile}</button>
                <button
                  class="btn"
                  onclick={toggleApply}
                  disabled={changedCount === 0 || stale || !paramText || applying}
                >
                  送入参数…
                </button>
              </div>
              {#if copyMsg}<span class="dim small">{copyMsg}</span>{/if}
            </div>
          </div>

          {#if showApply}
            <div class="applybox">
              <div class="ph">
                确认写入飞控：{changedCount} 项参数（显式确认才写；写入串行走 RGCS 参数通道，以飞控回执为准）
              </div>
              {#if applying}
                <div class="prog">
                  <div class="pfill" style="width:{(applyDone / Math.max(1, applyTotal)) * 100}%"></div>
                </div>
                <div class="dim small">写入中 {applyDone}/{applyTotal} …（请勿断电/断开飞控）</div>
                <button class="btn danger" onclick={() => (stopRequested = true)}>在完成当前项后停止</button>
              {:else if applyOk}
                <div class="ok">
                  已写入 {applyOutcome?.written ?? applyDone} 项（飞控已回执）。请到参数面板核对参数值，必要时重新上电。
                </div>
              {:else}
                {#if applyError}<div class="errbox">{applyError}</div>{/if}
                <div class="dim small">
                  当前值来自参数面板已加载的值；未知显示 —。本次写入的是空速比（ARSPD_RATIO /
                  ARSPD2_RATIO…）建议值，不会改动其它参数。写入前请再次确认飞控型号、空速计编号与参数含义。
                </div>
                <div class="acts">
                  <button class="btn primary" onclick={() => void confirmApply()}>
                    确认写入 {changedCount} 项
                  </button>
                  <button class="btn" onclick={() => (showApply = false)}>取消</button>
                </div>
              {/if}
            </div>
          {/if}
        {:else if data.status === 'insufficient_samples'}
          <div class="hint">没有可导出的参数；调整时间窗后点「重新拟合」。</div>
        {/if}

        <div class="limits">
          <b>说明与限制</b>
          <div>
            · 仅支持 ArduPilot DataFlash <code>.bin</code>；需要 ARSP（空速计）、XKF1/NKF1（EKF
            地速）、BARO（静压）、POS（高度）。
          </div>
          <div>
            · 温度默认 ISA（离线，不联网查询 Open-Meteo）；也可选 BARO.GndTemp 或自定义地面温度。每 1 ℃ 误差约对应 0.2%
            空速误差。
          </div>
          <div>
            · q 为风随机游走过程噪声（滑块是 log10(q)，默认 -1.5 → 0.032）；q
            越大风越能跟踪真实变化，但也可能吸收残差、给出偏高的空速比。
          </div>
          <div>· 直飞/航向变化小或空速变化不足时，风与空速比难以分离；请关注告警与 ±1σ，优先选含转弯/盘旋的窗口。</div>
          <div>· 结果用于辅助校准，只读分析；写入飞控需在下方「送入参数…」显式确认，不自动写。</div>
        </div>
      </div>
    {/if}
  {/if}
</div>

<style>
  .afv {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 8px 10px 16px;
    color: #c9d5e1;
    font-size: 11px;
  }
  .hint {
    padding: 10px 4px;
    color: #8ea4b5;
    line-height: 1.7;
  }
  code {
    color: #9fd0ff;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 0 4px;
  }
  .controls {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 6px 8px;
    background: #0a1219;
    border: 1px solid #14222d;
    border-radius: 5px;
  }
  .crow {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px 10px;
  }
  .controls label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: #8ea4b5;
    white-space: nowrap;
  }
  .controls input[type='number'] {
    width: 76px;
    font: inherit;
    font-size: 11px;
    color: #dbe2ee;
    background: #070d13;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 4px;
  }
  .controls select {
    font: inherit;
    font-size: 11px;
    color: #dbe2ee;
    background: #070d13;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 3px;
    max-width: 190px;
  }
  .qrow {
    gap: 6px;
  }
  .qrow input[type='range'] {
    width: 170px;
    accent-color: #4aa3ff;
  }
  .qval {
    color: #dbe2ee;
    font-family: ui-monospace, Consolas, monospace;
    font-size: 10.5px;
  }
  .qval i {
    font-style: normal;
    color: #5d7486;
  }
  .runbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 7px 2px 3px;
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
  .errbox {
    margin: 5px 0;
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
  .results {
    display: flex;
    flex-direction: column;
    gap: 6px;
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
    font-weight: 600;
  }
  .summary em {
    color: #5d7486;
    font-style: normal;
    font-size: 10px;
  }
  .ctabs {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .ctab {
    font: inherit;
    font-size: 11px;
    color: #9db1c2;
    background: #071018;
    border: 1px solid #1b2a36;
    border-radius: 4px;
    padding: 3px 8px;
    cursor: pointer;
  }
  .ctab:hover {
    color: #e6eef7;
    border-color: #2f6fa8;
  }
  .ctab.on {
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
    flex: 1 1 150px;
    min-width: 135px;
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
  .cv.accent {
    color: #4aa3ff;
    font-size: 15px;
  }
  .cv i {
    font-style: normal;
    font-weight: 400;
    font-size: 9px;
    color: #5d7486;
  }
  .cv b {
    font-weight: 600;
  }
  .cs {
    color: #8ea4b5;
    font-size: 10px;
    line-height: 1.5;
  }
  .charts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
    gap: 8px;
  }
  .panel {
    min-width: 0;
    padding: 5px 7px;
    background: #0a1219;
    border: 1px solid #14222d;
    border-radius: 4px;
  }
  .ph {
    color: #8ea4b5;
    font-size: 10px;
    margin-bottom: 3px;
    line-height: 1.55;
  }
  .two {
    display: grid;
    grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr);
    gap: 6px;
  }
  @media (max-width: 560px) {
    .two {
      grid-template-columns: 1fr;
    }
  }
  .pt {
    width: 100%;
    border-collapse: collapse;
    font-size: 10.5px;
  }
  .pt th {
    text-align: left;
    color: #5d7486;
    font-weight: 400;
    padding: 1px 4px 2px 0;
    border-bottom: 1px solid #14222d;
    white-space: nowrap;
  }
  .pt td {
    padding: 1.5px 4px 1.5px 0;
    border-bottom: 1px solid #0f1c27;
    color: #9db1c2;
    white-space: nowrap;
  }
  .pt .pn {
    color: #b8c7d6;
    font-family: ui-monospace, Consolas, monospace;
  }
  .pt .new {
    color: #35d07f;
    font-weight: 600;
  }
  .pt tr.chg td {
    color: #c9d5e1;
  }
  .raw {
    margin: 0;
    color: #b8c7d6;
    font-size: 10.5px;
    line-height: 1.55;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: ui-monospace, Consolas, monospace;
  }
  .raw.param {
    max-height: 110px;
    overflow: auto;
  }
  .acts {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 5px;
  }
  .applybox {
    padding: 6px 8px;
    border: 1px solid #5c451b;
    background: #12100a;
    border-radius: 4px;
    line-height: 1.65;
  }
  .fold {
    padding: 5px 7px;
    background: #0a1219;
    border: 1px solid #14222d;
    border-radius: 4px;
  }
  .fold summary {
    cursor: pointer;
    color: #8ea4b5;
    font-size: 10.5px;
  }
  .fold[open] summary {
    margin-bottom: 4px;
  }
  .limits {
    padding: 5px 7px;
    background: #080d13;
    border: 1px solid #14222d;
    border-radius: 4px;
    color: #8ea4b5;
    font-size: 10px;
    line-height: 1.7;
  }
  .limits b {
    color: #c9d5e1;
    font-weight: 600;
    display: block;
    margin-bottom: 2px;
  }
</style>

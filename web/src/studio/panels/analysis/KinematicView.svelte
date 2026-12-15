<script lang="ts">
  /** KinematicTool 原生视图：单轴姿态控制输入整形（Sqrt / SCurve / Ruckig 最小时间）运动学仿真对比。 */
  import { onDestroy } from 'svelte';
  import { analysisState, runAnalysis, cancelAnalysis } from '../../analysisFeed.svelte.ts';
  import AnalysisChart from './AnalysisChart.svelte';
  import type { AnalysisChartSeries } from './chartTypes';
  import { copyText, downloadText } from './analysisExport';

  let { logPath, logKind }: { logPath: string; logKind: string } = $props();

  type Method = 'sqrt' | 'scurve' | 'ruckig';
  const METHODS: Method[] = ['sqrt', 'scurve', 'ruckig'];
  const METHOD_LABEL: Record<Method, string> = {
    sqrt: 'Sqrt（4.7 前）',
    scurve: 'SCurve（4.7+）',
    ruckig: 'Ruckig 最小时间'
  };
  const METHOD_COLOR: Record<Method, string> = { sqrt: '#4aa3ff', scurve: '#35d07f', ruckig: '#ffb020' };
  const MODE_LABEL: Record<string, string> = {
    angle: '角度（angle）',
    rate: '角速率（rate）',
    'angle+rate': '角度 + 角速率（angle+rate）'
  };
  const AXIS_LABEL: Record<string, string> = { R: 'Roll', P: 'Pitch', Y: 'Yaw' };

  interface SeriesData {
    label?: string;
    time_s?: number[];
    pos_deg?: number[];
    vel_dps?: number[];
    accel_dps2?: number[];
    jerk_dps3?: number[];
    jerk_time_s?: number[];
    valid?: boolean;
    trajectory_duration_s?: number;
  }
  type Metric = Record<string, number | null | undefined>;
  interface KinData {
    schema?: number;
    axis?: string;
    axis_label?: string;
    mode?: string;
    inputs?: Record<string, unknown>;
    params?: Record<string, number>;
    target?: { pos_deg?: number; vel_dps?: number; use_pos?: boolean; use_vel?: boolean };
    series?: Partial<Record<Method, SeriesData>>;
    metrics?: Partial<Record<Method, Metric>>;
    warnings?: string[];
  }

  // ---- 表单输入（默认值与页面/后端默认一致；无日志也能用）----
  let axis = $state('R'); // R / P / Y
  let mode = $state('angle'); // angle / rate / angle+rate
  let desiredPos = $state<string | number>(30);
  let desiredVel = $state<string | number>(0);
  let initialPos = $state<string | number>(0);
  let initialVel = $state<string | number>(0);
  let endTime = $state<string | number>(1);
  let rateMax = $state<string | number>(0);
  let accelMax = $state<string | number>(1100);
  let inputTc = $state<string | number>(0.15);
  let rateTc = $state<string | number>(0);
  let useLog = $state(false);
  let note = $state('');
  let exportNote = $state('');

  const canUseLog = $derived(logKind === 'dataflash' && logPath !== '');
  const useLogParams = $derived(useLog && canUseLog);
  const job = $derived(
    analysisState.current['kinematic_tool'] ? analysisState.jobs[analysisState.current['kinematic_tool']] : undefined
  );
  const data = $derived(job && job.status === 'done' ? (job.result as unknown as KinData) : null);

  onDestroy(() => cancelAnalysis('kinematic_tool'));

  function num(v: unknown): number | null {
    if (v === '' || v === null || v === undefined || typeof v === 'boolean' || typeof v === 'object') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  function fmt(v: number | null | undefined, digits: number): string {
    return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '—';
  }

  function setAxis(next: string): void {
    // 切轴时，若加速度上限仍是上一轴的页面默认值，则跟随切到新轴默认（Yaw 270，R/P 1100）；自定义值保留。
    if (!useLogParams) {
      const prevDefault = axis === 'Y' ? 270 : 1100;
      if (num(accelMax) === prevDefault) accelMax = next === 'Y' ? 270 : 1100;
    }
    axis = next;
  }
  function setMode(next: string): void {
    // 进入 rate 模式时若目标角速率仍为 0（默认无指令），给一个典型值 90 deg/s，避免得到零响应而误以为失败。
    if (next === 'rate' && mode !== 'rate' && (num(desiredVel) ?? 0) === 0) desiredVel = 90;
    mode = next;
  }

  function start(): void {
    note = '';
    exportNote = '';
    const needPos = mode !== 'rate';
    const needVel = mode !== 'angle';
    const dpRaw = num(desiredPos);
    const dvRaw = num(desiredVel);
    const ip = num(initialPos);
    const iv = num(initialVel);
    const et = num(endTime);
    let dpos = 30;
    if (needPos) {
      if (dpRaw === null) {
        note = '请填写有效的目标角度';
        return;
      }
      dpos = dpRaw;
    }
    let dvel = 0;
    if (needVel) {
      if (dvRaw === null) {
        note = '请填写有效的目标角速率';
        return;
      }
      dvel = dvRaw;
    }
    if (ip === null || iv === null || et === null) {
      note = '请填写有效的初始角度、初始角速率与最小仿真时长';
      return;
    }
    if (et < 0.1 || et > 10) {
      note = '最小仿真时长需在 0.1–10 s 之间';
      return;
    }
    const p: Record<string, unknown> = {
      axis,
      mode,
      desired_pos_deg: dpos,
      desired_vel_dps: dvel,
      initial_pos_deg: ip,
      initial_vel_dps: iv,
      end_time_s: et
    };
    if (!useLogParams) {
      const rm = num(rateMax);
      const am = num(accelMax);
      const itc = num(inputTc);
      const rtc = num(rateTc);
      if (rm === null || am === null || itc === null || rtc === null) {
        note = '请填写有效的角速率上限、角加速度上限与时间常数';
        return;
      }
      if (am <= 0) {
        note = '角加速度上限必须大于 0';
        return;
      }
      if (rm < 0) {
        note = '角速率上限不能为负（0 表示不限速）';
        return;
      }
      if (itc < 0 || rtc < 0) {
        note = '时间常数不能为负（0 表示 Ruckig 无限 jerk）';
        return;
      }
      if (rm > 0) {
        if (Math.abs(iv) > rm + 1e-9) {
          note = '初始角速率超出角速率上限，请调整';
          return;
        }
        if (needVel && Math.abs(dvel) > rm + 1e-9) {
          note = '目标角速率超出角速率上限，请调整';
          return;
        }
      }
      p.rate_max_dps = rm;
      p.accel_max_dps2 = am;
      p.input_tc_s = itc;
      p.rate_tc_s = rtc;
    }
    runAnalysis('kinematic_tool', p);
  }

  // ---- 结果派生 ----
  const usePos = $derived(data?.target?.use_pos ?? data?.mode !== 'rate');
  const axisLabel = $derived(data?.axis_label ?? AXIS_LABEL[data?.axis ?? axis] ?? axis);

  function chartSeries(field: 'pos_deg' | 'vel_dps' | 'accel_dps2' | 'jerk_dps3'): AnalysisChartSeries[] {
    const out: AnalysisChartSeries[] = [];
    for (const m of METHODS) {
      const s = data?.series?.[m];
      if (!s) continue;
      const y = s[field];
      if (!y || y.length === 0) continue;
      // SCurve 的 jerk 是 accel 差分（x=time+dt/2，长度 n-1）；Ruckig 的 jerk 与 time_s 等长。
      const x = field === 'jerk_dps3' && s.jerk_time_s && s.jerk_time_s.length === y.length ? s.jerk_time_s : s.time_s;
      out.push({ name: METHOD_LABEL[m], x: x ?? undefined, y: y as (number | null)[], color: METHOD_COLOR[m] });
    }
    return out;
  }
  const posSeries = $derived.by(() => chartSeries('pos_deg'));
  const velSeries = $derived.by(() => chartSeries('vel_dps'));
  const accelSeries = $derived.by(() => chartSeries('accel_dps2'));
  const jerkSeries = $derived.by(() => chartSeries('jerk_dps3'));

  const metricRows = $derived.by(() => {
    const mets = data?.metrics;
    if (!mets) return [] as { label: string; unit: string; cells: string[] }[];
    const u = usePos ? 'deg' : 'deg/s';
    const val = (m: Method, key: string): number | null | undefined => mets[m]?.[key];
    const cell = (key: string, digits: number): string[] => METHODS.map((m) => fmt(val(m, key), digits));
    const rows: { label: string; unit: string; cells: string[] }[] = [
      { label: '样本数', unit: '点', cells: cell('n_samples', 0) },
      { label: '运动时长', unit: 's', cells: cell('trajectory_duration_s', 3) },
      { label: usePos ? '末角' : '末角速率', unit: u, cells: cell(usePos ? 'end_pos_deg' : 'end_vel_dps', 3) },
      { label: '峰值角速率', unit: 'deg/s', cells: cell('peak_abs_vel_dps', 2) },
      { label: '峰值角加速度', unit: 'deg/s²', cells: cell('peak_abs_accel_dps2', 2) },
      { label: '峰值 jerk', unit: 'deg/s³', cells: cell('peak_abs_jerk_dps3', 1) },
      { label: '超调量', unit: u, cells: cell(usePos ? 'overshoot_deg' : 'overshoot_dps', 3) },
      { label: '超调比例', unit: '%', cells: cell('overshoot_pct', 1) },
      { label: '稳态误差', unit: u, cells: cell(usePos ? 'steady_state_error_deg' : 'steady_state_error_dps', 3) },
      { label: '10% 延迟', unit: 's', cells: cell('delay_10pct_s', 3) },
      { label: '上升时间 10–90%', unit: 's', cells: cell('rise_time_s', 3) },
      { label: '调节时间', unit: 's', cells: cell('settling_time_s', 3) },
      { label: '跟踪 RMSE', unit: u, cells: cell(usePos ? 'tracking_rmse_deg' : 'tracking_rmse_dps', 3) }
    ];
    return rows;
  });

  const targetText = $derived.by(() => {
    const t = data?.target;
    if (!t) return '—';
    const parts: string[] = [];
    if (t.use_pos) parts.push(`角度 ${fmt(t.pos_deg, 2)}°`);
    if (t.use_vel) parts.push(`角速率 ${fmt(t.vel_dps, 2)}°/s`);
    return parts.length > 0 ? parts.join(' · ') : '—';
  });
  const limitsText = $derived.by(() => {
    const inp = data?.inputs;
    if (!inp) return '—';
    const rm = num(inp.rate_max_dps);
    const am = num(inp.accel_max_dps2);
    return `角速率 ${rm !== null && rm > 0 ? `${fmt(rm, 0)}°/s` : '不限'} · 角加速度 ${fmt(am, 0)}°/s²`;
  });
  const tcText = $derived.by(() => {
    const inp = data?.inputs;
    if (!inp) return '—';
    if (data?.mode === 'rate') return `速率时间常数 ${fmt(num(inp.rate_tc_s), 3)} s`;
    return `输入整形时间常数 ${fmt(num(inp.input_tc_s), 3)} s`;
  });
  const ruckigDur = $derived(data?.metrics?.ruckig?.trajectory_duration_s ?? null);

  const paramText = $derived.by(() => {
    const p = data?.params;
    if (!p) return '';
    const lines = Object.entries(p)
      .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
      .map(([k, v]) => `${k},${v}`);
    return lines.length > 0 ? lines.join('\n') + '\n' : '';
  });
  const exportJson = $derived.by(() => {
    if (!data) return '';
    return (
      JSON.stringify(
        {
          tool: 'kinematic_tool',
          schema: data.schema ?? 1,
          axis: data.axis,
          mode: data.mode,
          inputs: data.inputs,
          target: data.target,
          params: data.params,
          metrics: data.metrics,
          warnings: data.warnings ?? []
        },
        null,
        2
      ) + '\n'
    );
  });

  async function copyExport(text: string, what: string): Promise<void> {
    if (!text) return;
    exportNote = (await copyText(text)) ? `已复制${what}` : '复制失败：剪贴板不可用';
  }
  function downloadJson(): void {
    if (exportJson) downloadText('kinematic_tool_result.json', exportJson, 'application/json;charset=utf-8');
  }
  function downloadParam(): void {
    if (paramText) downloadText('kinematic_params.param', paramText);
  }
</script>

<div class="kv">
  <div class="bar">
    <label>
      轴<select value={axis} onchange={(e) => setAxis(e.currentTarget.value)}>
        <option value="R">Roll（R）</option>
        <option value="P">Pitch（P）</option>
        <option value="Y">Yaw（Y）</option>
      </select>
    </label>
    <label>
      模式<select value={mode} onchange={(e) => setMode(e.currentTarget.value)}>
        <option value="angle">角度 angle</option>
        <option value="rate">角速率 rate</option>
        <option value="angle+rate">角度 + 角速率</option>
      </select>
    </label>
    {#if mode !== 'rate'}
      <label>目标角度 °<input type="number" step="1" bind:value={desiredPos} /></label>
    {/if}
    {#if mode !== 'angle'}
      <label>目标角速率 °/s<input type="number" step="1" bind:value={desiredVel} /></label>
    {/if}
    <label>初始角度 °<input type="number" step="1" bind:value={initialPos} /></label>
    <label>初始角速率 °/s<input type="number" step="1" bind:value={initialVel} /></label>
    <label title="最小仿真时长；完成后还会再跑 0.5 s 以观察稳态">
      最小仿真时长 s<input type="number" min="0.1" max="10" step="0.1" bind:value={endTime} />
    </label>
    <label class="chk" title="从当前 .bin 日志的 PARM 记录读取 ATC_* 限幅与时间常数">
      <input type="checkbox" bind:checked={useLog} disabled={!canUseLog} />用日志 ATC 参数
    </label>
    {#if !useLogParams}
      <label title="0 表示不限制角速率">
        角速率上限 °/s<input type="number" min="0" step="10" bind:value={rateMax} />
      </label>
      <label title="必须大于 0">角加速度上限 °/s²<input type="number" min="1" step="10" bind:value={accelMax} /></label>
      {#if mode !== 'rate'}
        <label title="输入整形时间常数；0 表示 Ruckig 无限 jerk">
          整形时间常数 s<input type="number" min="0" step="0.05" bind:value={inputTc} />
        </label>
      {:else}
        <label title="rate 模式时间常数；0 表示 Ruckig 无限 jerk">
          速率时间常数 s<input type="number" min="0" step="0.05" bind:value={rateTc} />
        </label>
      {/if}
    {:else}
      <span class="dim">限幅/时间常数取自日志参数，缺失项用默认值；生效值见下方结果</span>
    {/if}
    <button class="btn primary" onclick={start} disabled={job?.status === 'running'}>
      {job?.status === 'running' ? '仿真中…' : '运行仿真'}
    </button>
    {#if job?.status === 'running'}<button class="btn" onclick={() => cancelAnalysis('kinematic_tool')}>
        取消
      </button>{/if}
    {#if job?.status === 'done'}<span class="ok">完成 · {job.elapsedMs} ms</span>{/if}
    {#if note}<span class="note">{note}</span>{/if}
  </div>

  {#if !canUseLog}
    <div class="hint small">
      未打开 ArduPilot .bin 日志：仍可直接用表单参数运行；勾选「用日志 ATC 参数」需先打开一份 .bin 日志。
      {#if logPath !== ''}当前日志格式：{logKind || '未知'}。{/if}
    </div>
  {/if}
  {#if mode === 'angle+rate' && (num(desiredVel) ?? 0) !== 0}
    <div class="warnbox">
      提示：angle+rate 模式把目标角当作固定值、目标角速率当作前馈；两者不一致时 Sqrt/SCurve 不会收敛，会持续运动到 20 s
      被截断并抽稀（与 ArduPilot 控制器语义一致）。想观察阶跃响应请把目标角速率设为 0。
    </div>
  {/if}
  {#if job?.status === 'running'}
    <div class="hint">
      <div class="prog"><div class="pfill" style="width:{Math.max(0, Math.min(100, job.pct))}%"></div></div>
      仿真中：{job.stage} · {job.pct.toFixed(0)}%
    </div>
  {/if}
  {#if job?.status === 'error'}
    <div class="errbox">运行失败：{job.error} <span class="dim">({job.code})</span></div>
  {/if}

  {#if data}
    {#if data.warnings?.length}
      <div class="warnbox">
        {#each data.warnings as w, i (i)}<div>· {w}</div>{/each}
      </div>
    {/if}
    <div class="cards">
      <div class="card">
        <span class="cl">轴 / 模式</span>
        <span class="cv">{axisLabel} · {MODE_LABEL[data.mode ?? mode] ?? data.mode ?? mode}</span>
      </div>
      <div class="card"><span class="cl">指令目标</span><span class="cv">{targetText}</span></div>
      <div class="card"><span class="cl">限幅（生效）</span><span class="cv smallv">{limitsText}</span></div>
      <div class="card"><span class="cl">时间常数（生效）</span><span class="cv smallv">{tcText}</span></div>
      <div class="card">
        <span class="cl">Ruckig 最短运动时长</span><span class="cv">{fmt(ruckigDur, 3)} <i>s</i></span>
      </div>
    </div>

    <div class="charts">
      <div class="panel">
        <div class="ph">
          角位置响应
          <span class="dim">
            （deg；{(data.mode ?? mode) === 'rate' ? 'rate 模式下为积分量，仅参考' : '目标为角度'}）
          </span>
        </div>
        <AnalysisChart title="" xLabel="时间 s" yLabel="角位置 deg" series={posSeries} height={190} xLog={false} />
      </div>
      <div class="panel">
        <div class="ph">角速率响应 <span class="dim">（deg/s）</span></div>
        <AnalysisChart title="" xLabel="时间 s" yLabel="角速率 deg/s" series={velSeries} height={190} xLog={false} />
      </div>
      <div class="panel">
        <div class="ph">角加速度响应 <span class="dim">（deg/s²）</span></div>
        <AnalysisChart
          title=""
          xLabel="时间 s"
          yLabel="角加速度 deg/s²"
          series={accelSeries}
          height={175}
          xLog={false}
        />
      </div>
      <div class="panel">
        <div class="ph">Jerk 响应 <span class="dim">（deg/s³；Sqrt 未做 jerk 限制故不绘制）</span></div>
        <AnalysisChart title="" xLabel="时间 s" yLabel="jerk deg/s³" series={jerkSeries} height={175} xLog={false} />
      </div>
    </div>

    <div class="panel">
      <div class="ph">
        关键指标对比
        <span class="dim">
          （在 1/400 s 全分辨率序列上计算；Ruckig 指标按 1/400 s 采样序列统计，末样本可能略早于精确终点）
        </span>
      </div>
      <div class="tablewrap">
        <table class="tbl">
          <thead>
            <tr>
              <th>指标</th>
              <th>单位</th>
              {#each METHODS as m (m)}<th>
                  <i class="dot" style="background:{METHOD_COLOR[m]}"></i>{METHOD_LABEL[m]}
                </th>{/each}
            </tr>
          </thead>
          <tbody>
            {#each metricRows as row (row.label)}
              <tr>
                <td>{row.label}</td>
                <td class="dim">{row.unit}</td>
                {#each row.cells as c, i (i)}<td class="mono num">{c}</td>{/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      <div class="dim small">
        超调 / 稳态误差 / 上升 / 调节 / RMSE 口径：角度模式按最短角差；调节带 ±max(2% 指令幅度, 0.05 单位)；Ruckig 的
        jerk 为剖面 jerk，无限 jerk 时记 0；Sqrt 的 jerk 按页面口径留空（—）。
      </div>
    </div>

    <div class="panel">
      <div class="ph">
        导出
        <span class="dim">（本工具只做运动学仿真对照，不产生飞控调参建议；.param 为本次仿真生效参数记录）</span>
      </div>
      <div class="acts">
        <button class="btn" onclick={() => void copyExport(exportJson, '结果摘要 JSON')}>复制结果摘要 JSON</button>
        <button class="btn" onclick={downloadJson} disabled={!exportJson}>下载结果摘要 JSON</button>
        <button class="btn" onclick={() => void copyExport(paramText, '生效参数 .param')} disabled={!paramText}>
          复制生效参数 .param
        </button>
        <button class="btn" onclick={downloadParam} disabled={!paramText}>下载 kinematic_params.param</button>
        {#if exportNote}<span class="note">{exportNote}</span>{/if}
      </div>
      <pre class="raw">{paramText || '（无参数）'}</pre>
    </div>
  {:else if job?.status !== 'running' && job?.status !== 'error'}
    <div class="hint">
      选择轴与模式，填写目标角 / 目标角速率、初始状态与限幅，点「运行仿真」。RGCS 用同一组参数分别仿真三种方法：
      <b>Sqrt</b>（ArduPilot 4.7 前的 sqrt-controller 输入整形）、<b>SCurve</b>（4.7+ 的 shape_angle_vel_accel，jerk
      受限）、<b>Ruckig 最小时间</b>（1-DoF 时间最优轨迹，仅作理论下界对照）。不需要日志；勾选「用日志 ATC
      参数」可从已打开的 .bin 日志读取 ATC_RATE_*_MAX / ATC_ACC_*_MAX / ACRO_RP_RATE_TC / PILOT_Y_RATE_TC /
      ATC_INPUT_TC。
    </div>
  {/if}

  <div class="panel notes">
    <div class="ph">口径与限制</div>
    <ul>
      <li>
        仅单轴角运动学输入整形（Roll / Pitch / Yaw 分别对应参数），不是六自由度或位置控制；结果按 ArduPilot
        控制器语义复现。
      </li>
      <li>
        固定步长 1/400 s、最大仿真 20 s；完成判据 0.1° / 0.1°/s，完成后至少再跑 0.5 s 或到最小仿真时长；超过 2000
        点的序列均匀抽稀（保留首尾），指标在全分辨率上计算。
      </li>
      <li>
        Sqrt 为旧版 sqrt-controller（角加速度直接限幅，jerk 不设限）；SCurve 为 4.7+ 输入整形；Ruckig
        仅用于展示时间最优下界，不是控制器实际输出。
      </li>
      <li>
        Ruckig 为 1-DoF UDDU 时间最优：整形时间常数（或 rate 模式的速率时间常数）为 0 时 jerk 视为无限（jerk 采样为
        0）；初值/目标角速率必须不超过有限的角速率上限。
      </li>
      <li>
        角度按最短角差 wrap 到 (−180°, 180°]；angle+rate 且目标角速率非零时目标角固定、速率前馈不匹配，Sqrt/SCurve
        不收敛并跑到 20 s 截断——这是控制器语义，不是计算错误。
      </li>
    </ul>
  </div>
</div>

<style>
  .kv {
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
  .bar label.chk {
    color: #b8c7d6;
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
  .hint b {
    color: #c9d5e1;
    font-weight: 600;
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
  .prog {
    height: 4px;
    background: #0a1219;
    border: 1px solid #14222d;
    border-radius: 3px;
    overflow: hidden;
    margin-bottom: 4px;
  }
  .pfill {
    height: 100%;
    background: #4aa3ff;
    transition: width 0.15s linear;
  }
  .cards {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .card {
    flex: 1 1 140px;
    min-width: 130px;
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
  .cv.smallv {
    font-size: 11.5px;
    line-height: 1.5;
  }
  .cv i {
    font-style: normal;
    font-weight: 400;
    font-size: 9px;
    color: #5d7486;
  }
  .charts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(310px, 1fr));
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
    line-height: 1.55;
  }
  .tablewrap {
    overflow-x: auto;
  }
  .tbl {
    width: 100%;
    border-collapse: collapse;
    font-size: 10.5px;
  }
  .tbl th {
    text-align: left;
    color: #8ea4b5;
    font-weight: 400;
    padding: 3px 8px 3px 0;
    border-bottom: 1px solid #14222d;
    white-space: nowrap;
  }
  .tbl td {
    padding: 2.5px 8px 2.5px 0;
    border-bottom: 1px solid #0f1c27;
    color: #9db1c2;
    white-space: nowrap;
  }
  .tbl td.mono {
    font-family: ui-monospace, Consolas, monospace;
    color: #dbe2ee;
  }
  .tbl td.num {
    text-align: right;
    padding-right: 12px;
  }
  .tbl th:last-child,
  .tbl td:last-child {
    padding-right: 0;
  }
  .dot {
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    margin-right: 4px;
    vertical-align: middle;
  }
  .acts {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    margin-bottom: 5px;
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
  .notes ul {
    margin: 0;
    padding-left: 16px;
    color: #8ea4b5;
    line-height: 1.7;
    font-size: 10.5px;
  }
  .notes li {
    margin-bottom: 2px;
  }
</style>

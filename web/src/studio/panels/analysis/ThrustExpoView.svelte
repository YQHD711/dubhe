<script lang="ts">
  /**
   * ThrustExpo 原生视图：由台架 pwm–thrust 数据拟合 MOT_THST_EXPO、估计 MOT_THST_HOVER 并导出 .param。
   *
   * 对应后端 `log.analyze {tool:'thrust_expo'}`（schema 见 crates/logtools/src/thrust_expo.rs 头注释）。
   * 本工具是参数/表格型：没有打开 .bin 日志也能直接运行；勾选「用当前日志 MOT_* 参数」时才从当前
   * DataFlash 日志的 log.params 读取 MOT_SPIN_*、MOT_PWM_*、MOT_THST_EXPO、MOTOR_COUNT、COPTER_AUW 作为基础层。
   *
   * 输入：推力表文本（留空 = 内置 Example 76 行；支持 TSV/CSV/空格分隔，pwm/thrust 必需，voltage/current 仅参考）、
   * `.param` 文本（可粘贴或读取文件）、AUW/电机数、自动优化或固定 expo，以及可选的 SPIN/PWM 覆盖。
   * 输出：建议 MOT_THST_EXPO、梯度均值/标准差、悬停估计、建议参数表（当前值→建议值，可送入参数）、
   * 曲线（实测 vs 线性化、梯度、原始 PWM–推力）与可复制/下载的 .param。
   */
  import { onDestroy } from 'svelte';
  import { analysisState, runAnalysis, cancelAnalysis } from '../../analysisFeed.svelte.ts';
  import AnalysisChart from './AnalysisChart.svelte';
  import type { AnalysisChartSeries } from './chartTypes';
  import { buildParamChanges, writeParamChanges, type WriteOutcome } from './analysisParamApply';
  import { copyText, downloadText } from './analysisExport';

  let { logPath, logKind }: { logPath: string; logKind: string } = $props();

  /** 内置 Example（同上游 loadExample 的 76 行台架数据；数值未改，单位：pwm µs、thrust 与 AUW 同单位）。 */
  const EXAMPLE_TABLE = `pwm thrust voltage current
1000 0.196 21.72 0.042
1001 0.196 21.72 0.042
1012 0.196 21.72 0.041
1024 0.196 21.72 0.041
1038 0.196 21.72 0.042
1051 0.196 21.72 0.042
1065 0.196 21.72 0.042
1078 0.197 21.72 0.046
1092 0.204 21.71 0.315
1105 0.237 21.72 0.23
1118 0.245 21.72 0.178
1130 0.25 21.72 0.187
1145 0.261 21.72 0.217
1158 0.271 21.72 0.238
1172 0.287 21.72 0.297
1186 0.303 21.72 0.311
1198 0.314 21.71 0.354
1212 0.335 21.71 0.428
1225 0.358 21.71 0.482
1239 0.378 21.71 0.547
1252 0.398 21.71 0.608
1266 0.418 21.71 0.665
1279 0.439 21.71 0.722
1292 0.451 21.71 0.771
1306 0.472 21.71 0.849
1319 0.514 21.7 1.025
1332 0.546 21.7 1.11
1346 0.574 21.7 1.191
1360 0.6 21.7 1.302
1373 0.624 21.7 1.391
1386 0.647 21.7 1.493
1400 0.672 21.7 1.584
1414 0.699 21.69 1.704
1429 0.726 21.69 1.796
1443 0.748 21.69 1.919
1457 0.774 21.69 2.05
1470 0.804 21.69 2.192
1484 0.838 21.69 2.369
1498 0.872 21.69 2.513
1512 0.915 21.68 2.788
1526 0.964 21.67 3.025
1540 1.001 21.67 3.215
1555 1.039 21.68 3.482
1568 1.082 21.67 3.699
1583 1.113 21.67 3.851
1596 1.15 21.66 4.103
1609 1.184 21.66 4.386
1623 1.224 21.65 4.57
1636 1.261 21.65 4.808
1650 1.289 21.65 5
1664 1.321 21.64 5.245
1676 1.352 21.65 5.509
1690 1.388 21.64 5.748
1704 1.428 21.63 6.026
1717 1.463 21.63 6.275
1730 1.493 21.62 6.564
1746 1.519 21.62 6.887
1759 1.554 21.62 7.172
1773 1.596 21.61 7.481
1786 1.637 21.61 7.821
1800 1.674 21.6 8.143
1814 1.711 21.6 8.469
1827 1.742 21.59 8.812
1840 1.774 21.59 9.125
1854 1.809 21.58 9.423
1867 1.846 21.58 9.784
1881 1.882 21.57 10.161
1895 1.936 21.56 10.602
1909 1.987 21.56 10.993
1923 2.028 21.55 11.387
1937 2.07 21.55 11.823
1950 2.107 21.54 12.235
1963 2.152 21.53 12.671
1977 2.195 21.53 13.078
1989 2.233 21.52 13.511
2000 2.254 21.52 13.854`;

  interface ThrustExpoData {
    schema?: number;
    kind?: string;
    inputs?: {
      sources?: string[];
      from_log?: boolean;
      params?: Record<string, number | null>;
      fixed_expo?: number | null;
      optimize?: boolean;
      table?: {
        rows_valid?: number;
        rows_input?: number;
        rows_skipped_empty?: number;
        rows_skipped_zero?: number;
        rows_ignored?: number;
        reordered?: boolean;
        pwm_first?: number;
        pwm_last?: number;
        thrust_min?: number;
        thrust_max?: number;
      };
      options?: {
        max_points?: number;
        grid_points?: number;
        gradient_points?: number;
        use_log_params?: boolean;
      };
    };
    fit?: {
      expo?: number;
      expo_display?: string;
      mot_thst_expo?: number;
      optimized?: boolean;
      mean_gradient?: number;
      std_deviation?: number;
      tested_expos?: number;
      gradient_points?: number;
    };
    suggested?: Record<string, number | null>;
    hover?: {
      auw?: number;
      motor_count?: number;
      required_thrust?: number;
      throttle_pct?: number;
      hover_thrust?: number;
      in_range?: boolean;
      measured_thrust_min?: number;
      measured_thrust_max?: number;
    } | null;
    curves?: {
      throttle_pct?: number[];
      measured_thrust?: (number | null)[];
      linearized_thrust?: (number | null)[];
      gradient_pct?: number[];
      gradient?: (number | null)[];
      hover_point?: { throttle_pct?: number; thrust?: number } | null;
      points?: number;
      gradient_points?: number;
      decimated?: boolean;
    };
    measured?: {
      pwm?: number[];
      thrust?: number[];
      voltage?: (number | null)[];
      current?: (number | null)[];
      actuator?: number[];
      pwm_points?: [number, number][];
    };
    export?: {
      param_file_name?: string;
      param_text?: string;
      params?: { name?: string; value?: number; text?: string }[];
    };
    warnings?: string[];
  }

  // ---- 输入状态（核心：表格文本 / AUW / 电机数 / expo 模式 / .param 文本） ----
  let tableText = $state('');
  let paramText = $state('');
  // 内置 Example 的 AUW 为 2.5（同上游 loadExample）；留空则不做悬停估计。
  let auw = $state<string | number>(2.5);
  let motorCount = $state<string | number>(4);
  let expoMode = $state('optimize');
  let expoFixed = $state<string | number>(0.65);
  let useLog = $state(false);
  let spinArm = $state<string | number>('');
  let spinMin = $state<string | number>('');
  let spinMax = $state<string | number>('');
  let pwmMin = $state<string | number>('');
  let pwmMax = $state<string | number>('');
  let note = $state('');
  let exportNote = $state('');
  let fileInput: HTMLInputElement | undefined = $state();

  // ---- 送入参数/写入飞控（显式确认 + 串行回执；状态与界面同 MagfitView applybox） ----
  let showApply = $state(false);
  let applying = $state(false);
  let applyDone = $state(0);
  let applyTotal = $state(0);
  let applyError = $state('');
  let applyOk = $state(false);
  let stopRequested = $state(false);
  let applyOutcome = $state<WriteOutcome | null>(null);

  const job = $derived(
    analysisState.current['thrust_expo'] ? analysisState.jobs[analysisState.current['thrust_expo']] : undefined
  );
  const data = $derived(job && job.status === 'done' ? (job.result as unknown as ThrustExpoData) : null);
  const canUseLog = $derived(logKind === 'dataflash' && logPath !== '');
  const fit = $derived(data?.fit ?? {});
  const hover = $derived(data?.hover ?? null);
  const tableInfo = $derived(data?.inputs?.table ?? {});
  const suggested = $derived(data?.suggested ?? {});
  const changes = $derived(buildParamChanges(suggested));
  const changedCount = $derived(changes.filter((c) => c.changed).length);
  const sourceLabels: Record<string, string> = {
    defaults: '默认值',
    log_params: '日志 MOT_*',
    param_text: '.param 文本',
    params: '参数覆盖',
    flat_params: '顶层参数',
    auw: 'AUW 覆盖',
    motor_count: '电机数覆盖'
  };
  const sourcesText = $derived((data?.inputs?.sources ?? []).map((s) => sourceLabels[s] ?? s).join(' → ') || '默认值');
  const paramEntries = $derived(Object.entries(data?.inputs?.params ?? {}));

  const thrustSeries = $derived.by(() => {
    const c = data?.curves;
    const out: AnalysisChartSeries[] = [];
    if (c?.throttle_pct && c.measured_thrust) out.push({ name: '实测推力', x: c.throttle_pct, y: c.measured_thrust });
    if (c?.throttle_pct && c.linearized_thrust)
      out.push({ name: '线性化推力', x: c.throttle_pct, y: c.linearized_thrust, color: '#35d07f' });
    if (hover && hover.throttle_pct !== undefined && hover.required_thrust !== undefined) {
      out.push({
        name: '悬停点',
        x: [hover.throttle_pct],
        y: [hover.required_thrust],
        color: '#ffb020',
        kind: 'dots'
      });
    }
    return out;
  });
  const gradientSeries = $derived.by(() => {
    const c = data?.curves;
    const out: AnalysisChartSeries[] = [];
    if (c?.gradient_pct && c.gradient) out.push({ name: '梯度', x: c.gradient_pct, y: c.gradient });
    const mean = fit.mean_gradient;
    if (mean !== undefined && Number.isFinite(mean)) {
      out.push({ name: '梯度均值', x: [0, 100], y: [mean, mean], color: '#ffb020' });
    }
    return out;
  });
  const pwmSeries = $derived.by(() => {
    const pts = data?.measured?.pwm_points;
    if (!pts || pts.length === 0) return [];
    return [{ name: '实测 PWM–推力', x: pts.map((p) => p[0]), y: pts.map((p) => p[1]) }];
  });

  onDestroy(() => {
    cancelAnalysis('thrust_expo');
  });

  function isBlank(v: string | number | null | undefined): boolean {
    return v === '' || v === null || v === undefined;
  }
  function toNum(v: string | number | null | undefined): number | null {
    if (isBlank(v)) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  function fmt(v: number | null | undefined, d = 3): string {
    return v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d);
  }

  function start(): void {
    note = '';
    exportNote = '';
    showApply = false;
    applyOk = false;
    applyError = '';
    const p: Record<string, unknown> = {};
    // 表格：留空使用内置 Example（76 行）。
    p.table_text = tableText.trim() === '' ? EXAMPLE_TABLE : tableText;
    // 必须显式发送 use_log_params：后端默认 true，会在传了日志时自动读 log.params；未勾选时不能让它生效。
    if (useLog && !canUseLog) {
      note = '当前没有可用的 DataFlash .bin 日志，不能使用日志 MOT_* 参数';
      return;
    }
    p.use_log_params = useLog;

    if (!isBlank(auw)) {
      const a = toNum(auw);
      if (a === null) {
        note = 'AUW 必须是数字';
        return;
      }
      if (a < 0) {
        note = 'AUW 不能为负';
        return;
      }
      p.auw = a;
    }
    if (!isBlank(motorCount)) {
      const mc = toNum(motorCount);
      if (mc === null) {
        note = '电机数必须是数字';
        return;
      }
      if (!Number.isInteger(mc) || mc < 1 || mc > 64) {
        note = '电机数必须是 1–64 的整数';
        return;
      }
      p.motor_count = mc;
    }
    if (expoMode === 'fixed') {
      const e = toNum(expoFixed);
      if (e === null) {
        note = '固定 MOT_THST_EXPO 必须是数字';
        return;
      }
      if (e < -1 || e > 1) {
        note = '固定 MOT_THST_EXPO 必须在 -1 到 1 之间';
        return;
      }
      p.expo = e;
    }
    if (paramText.trim() !== '') p.param_text = paramText;

    // 可选 SPIN/PWM 覆盖（优先于 .param 文本/默认值）。
    const overrides: Record<string, number> = {};
    const optional: [string, string | number, number, number][] = [
      ['MOT_SPIN_ARM', spinArm, 0, 1],
      ['MOT_SPIN_MIN', spinMin, 0, 1],
      ['MOT_SPIN_MAX', spinMax, 0, 1],
      ['MOT_PWM_MIN', pwmMin, 0, 10000],
      ['MOT_PWM_MAX', pwmMax, 0, 10000]
    ];
    for (const [name, raw, lo, hi] of optional) {
      if (isBlank(raw)) continue;
      const x = toNum(raw);
      if (x === null) {
        note = `${name} 不是有效数字`;
        return;
      }
      if (x < lo || x > hi) {
        note = `${name} 超出允许范围（${lo}–${hi}）`;
        return;
      }
      overrides[name] = x;
    }
    if (Object.keys(overrides).length > 0) p.params = overrides;
    runAnalysis('thrust_expo', p);
  }

  async function onPick(ev: Event): Promise<void> {
    const input = ev.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      paramText = await file.text();
      note = `已读取 ${file.name} 到参数文本（${file.size} 字节）`;
    } catch (e) {
      note = '读取 .param 文件失败：' + (e instanceof Error ? e.message : String(e));
    } finally {
      if (fileInput) fileInput.value = '';
    }
  }
  function fillExample(): void {
    tableText = EXAMPLE_TABLE;
    note = '已填入内置 Example（76 行）';
  }
  function clearTable(): void {
    tableText = '';
    note = '表格已清空：将使用内置 Example';
  }

  async function copyParam(): Promise<void> {
    const text = data?.export?.param_text;
    if (!text) return;
    exportNote = (await copyText(text)) ? '已复制 ThrustExpo.param' : '复制失败：剪贴板不可用';
  }
  function downloadParam(): void {
    const text = data?.export?.param_text;
    if (!text) return;
    downloadText(data.export?.param_file_name ?? 'ThrustExpo.param', text);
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

<div class="xv">
  <div class="controls">
    <div class="crow">
      <label>
        全重 AUW
        <input type="number" min="0" step="0.1" placeholder="留空=不估悬停" bind:value={auw} />
      </label>
      <label>
        电机数
        <input type="number" min="1" max="64" step="1" bind:value={motorCount} />
      </label>
      <label>
        MOT_THST_EXPO
        <select bind:value={expoMode}>
          <option value="optimize">自动优化（-1…1）</option>
          <option value="fixed">固定为指定值</option>
        </select>
      </label>
      {#if expoMode === 'fixed'}
        <label>
          固定值
          <input type="number" min="-1" max="1" step="0.005" bind:value={expoFixed} />
        </label>
      {/if}
      <label
        class="chk"
        title="从当前 DataFlash 日志的 log.params 读取 MOT_SPIN_* / MOT_PWM_* / MOT_THST_EXPO / MOTOR_COUNT / COPTER_AUW"
      >
        <input type="checkbox" bind:checked={useLog} disabled={!canUseLog} />用当前日志 MOT_* 参数
      </label>
    </div>
    <div class="tip">
      由台架 <b>pwm–thrust</b> 数据拟合 MOT_THST_EXPO；<b>MOT_THST_HOVER</b> 由 AUW ÷ 电机数 估计（AUW 单位须与推力表
      thrust 一致，例如 kg；内置 Example 默认 AUW 2.5）。无日志也可直接使用。
      {#if !canUseLog}
        <span class="dim">
          当前没有打开的 DataFlash .bin 日志，「用当前日志 MOT_* 参数」不可用；仍可手填/粘贴表格与 .param。
        </span>
      {/if}
    </div>
    <div class="two">
      <div class="panel">
        <div class="ph">推力台架数据（pwm、thrust 必需；voltage、current 可选，仅供参考，不参与拟合）</div>
        <textarea
          class="ta"
          rows="8"
          spellcheck="false"
          bind:value={tableText}
          placeholder="留空 = 使用内置 Example（76 行台架数据）。也可粘贴每行 pwm thrust [voltage] [current]：制表符 / 逗号 / 空格分隔，首行可为表头。"
        ></textarea>
        <div class="acts">
          <button class="btn" onclick={fillExample}>填入内置 Example</button>
          <button class="btn" onclick={clearTable}>清空（用内置 Example）</button>
          <span class="dim small">留空时自动使用内置 76 行台架数据。</span>
        </div>
      </div>
      <div class="panel">
        <div class="ph">
          .param 参数文本（可选：粘贴或读取 .param 文件；识别 MOT_SPIN_*、MOT_PWM_*、MOT_THST_EXPO 等）
        </div>
        <textarea
          class="ta"
          rows="8"
          spellcheck="false"
          bind:value={paramText}
          placeholder="可选，例如：&#10;MOT_SPIN_ARM,0.1&#10;MOT_SPIN_MIN,0.15&#10;MOT_PWM_MIN,1000&#10;MOT_PWM_MAX,2000&#10;也可直接粘贴整份飞控参数文件（其余参数忽略）。"
        ></textarea>
        <div class="acts">
          <input
            bind:this={fileInput}
            type="file"
            accept=".param,.parm,.txt"
            style="display:none"
            onchange={(e) => void onPick(e)}
          />
          <button class="btn" onclick={() => fileInput?.click()}>读取 .param 文件…</button>
          <button class="btn" onclick={() => (paramText = '')} disabled={paramText === ''}>清空参数文本</button>
        </div>
      </div>
    </div>
    <details class="adv">
      <summary>电机输出参数覆盖（可选：MOT_SPIN_* / MOT_PWM_*；留空沿用 .param 或默认值）</summary>
      <div class="crow">
        <label>
          SPIN_ARM<input type="number" min="0" max="1" step="0.01" placeholder="0.1" bind:value={spinArm} />
        </label>
        <label>
          SPIN_MIN<input type="number" min="0" max="1" step="0.01" placeholder="0.15" bind:value={spinMin} />
        </label>
        <label>
          SPIN_MAX<input type="number" min="0" max="1" step="0.01" placeholder="0.95" bind:value={spinMax} />
        </label>
        <label>PWM_MIN µs<input type="number" min="0" step="1" placeholder="1000" bind:value={pwmMin} /></label>
        <label>PWM_MAX µs<input type="number" min="0" step="1" placeholder="2000" bind:value={pwmMax} /></label>
      </div>
      <div class="dim small">
        需满足 0 ≤ SPIN_ARM ≤ SPIN_MIN &lt; SPIN_MAX ≤ 1 且 PWM_MIN &lt; PWM_MAX；这些覆盖优先于 .param 文本与默认值。
      </div>
    </details>
  </div>

  <div class="runbar">
    <button class="btn primary" onclick={start} disabled={job?.status === 'running'}>
      {job?.status === 'running' ? '拟合中…' : data ? '重新拟合' : '开始拟合'}
    </button>
    {#if job?.status === 'running'}
      <button class="btn" onclick={() => cancelAnalysis('thrust_expo')}>取消</button>
      <div class="prog"><div class="pfill" style="width:{job.pct}%"></div></div>
      <span class="stage">{job.stage} · {job.pct.toFixed(0)}%</span>
    {:else if job?.status === 'done'}
      <span class="ok">完成 · {job.elapsedMs} ms</span>
    {/if}
    {#if note}<span class="note">{note}</span>{/if}
  </div>

  {#if job?.status === 'error'}
    <div class="errbox">计算失败：{job.error} <span class="dim">({job.code})</span></div>
  {/if}

  {#if job?.status === 'running' && !data}
    <div class="hint">正在解析参数与推力表、拟合 MOT_THST_EXPO…</div>
  {:else if !data}
    <div class="hint">
      点击「开始拟合」：使用推力表（留空即内置 Example）与可选参数，搜索让线性化推力梯度最平稳的
      <b>MOT_THST_EXPO</b>（-1…1，步长 0.005）；填了 AUW 与电机数时同时估计 <b>MOT_THST_HOVER</b>，并生成可保存的
      .param。也可以切换到「固定为指定值」检查某个 expo 的线性化效果。
    </div>
  {/if}

  {#if data}
    <div class="results">
      {#if data.warnings?.length}
        <div class="warnbox">
          <b>提示：</b>{#each data.warnings as w, i (i)}<div>· {w}</div>{/each}
        </div>
      {/if}

      <div class="summary">
        <span>
          <b>拟合</b>
          {fit.optimized ? `自动优化（${fit.tested_expos ?? 400} 个候选）` : '固定 MOT_THST_EXPO'}
        </span>
        <span>
          <b>表格</b>
          {tableInfo.rows_valid ?? 0} 行有效 · PWM {fmt(tableInfo.pwm_first, 0)}–{fmt(tableInfo.pwm_last, 0)} · 推力 {fmt(
            tableInfo.thrust_min,
            2
          )}–{fmt(tableInfo.thrust_max, 2)}
        </span>
        <span><b>来源</b> {sourcesText}</span>
        <span>
          <b>网格</b>
          {data.inputs?.options?.grid_points ?? 1001} 点{data.curves?.decimated ? '（已抽稀）' : ''}
        </span>
        {#if (tableInfo.rows_ignored ?? 0) > 0}
          <span class="warn">已忽略 {tableInfo.rows_ignored} 行（空行/0 值）</span>
        {/if}
        {#if tableInfo.reordered}<span class="warn">原表已按 PWM 升序重排</span>{/if}
      </div>

      <div class="cards">
        <div class="card hl">
          <span class="cl">建议 MOT_THST_EXPO</span>
          <span class="cv">{fit.expo_display ?? fmt(fit.expo, 3)}</span>
          <span class="cs">
            {fit.optimized ? '梯度标准差最小的 expo' : '固定值'} · 写入 .param 的 f32 值 {fmt(fit.mot_thst_expo, 3)}
          </span>
        </div>
        <div class="card">
          <span class="cl">线性化梯度标准差</span>
          <span class="cv">{fmt(fit.std_deviation, 4)}</span>
          <span class="cs">越低越接近线性；拟合目标（总体标准差）</span>
        </div>
        <div class="card">
          <span class="cl">线性化梯度均值</span>
          <span class="cv">{fmt(fit.mean_gradient, 4)}</span>
          <span class="cs">d推力 / d作动器（油门 0–100%，满量程=1）</span>
        </div>
        <div class="card">
          <span class="cl">悬停推力 MOT_THST_HOVER</span>
          {#if hover}
            <span class="cv">{fmt(hover.hover_thrust, 4)}</span>
            <span class="cs">
              悬停油门 {fmt(hover.throttle_pct, 2)}% · 单电机所需推力 {fmt(hover.required_thrust, 4)}（= AUW ÷ {fmt(
                hover.motor_count,
                0
              )}）
            </span>
          {:else}
            <span class="cv">—</span>
            <span class="cs">填 AUW 且所需推力落在曲线范围内时估计（否则不导出 HOVER）</span>
          {/if}
        </div>
      </div>

      <div class="charts">
        <div class="panel wide">
          <div class="ph">推力曲线：实测 vs 线性化（横轴为作动器油门 0–100%；悬停点以橙点标出）</div>
          <AnalysisChart
            title=""
            xLabel="油门 / 作动器 (%)"
            yLabel="推力（与 AUW 同单位）"
            series={thrustSeries}
            height={215}
          />
        </div>
        <div class="panel">
          <div class="ph">线性化梯度（d推力 / d油门；应接近水平均值线）</div>
          <AnalysisChart title="" xLabel="油门 (%)" yLabel="梯度" series={gradientSeries} height={180} />
        </div>
        <div class="panel">
          <div class="ph">原始台架数据（PWM → 推力）</div>
          <AnalysisChart title="" xLabel="PWM (µs)" yLabel="推力" series={pwmSeries} height={180} />
        </div>
      </div>

      <div class="two">
        <div class="panel">
          <div class="ph">建议参数（当前值来自参数面板；未加载时显示 —）</div>
          <table class="pt">
            <thead>
              <tr><th>参数</th><th>当前</th><th>建议</th><th>状态</th></tr>
            </thead>
            <tbody>
              {#each changes as c (c.name)}
                <tr class:chg={c.changed}>
                  <td class="pn">{c.name}</td>
                  <td>{c.current === null ? '—' : fmt(c.current, 4)}</td>
                  <td class="new">{fmt(c.value, 4)}</td>
                  <td>{c.changed ? (c.current === null ? '未知' : '变更') : '不变'}</td>
                </tr>
              {/each}
            </tbody>
          </table>
          <div class="dim small">
            共 {changes.length} 项；{changedCount} 项与当前参数不同。MOT_THST_HOVER 仅在 AUW 可估计时给出，其余参数原样沿用输入值。
          </div>
        </div>
        <div class="panel">
          <div class="ph">.param 预览（{data.export?.param_file_name ?? 'ThrustExpo.param'}，可直接保存）</div>
          <pre class="raw param">{data.export?.param_text || '（空）'}</pre>
          <div class="acts">
            <button class="btn" onclick={() => void copyParam()} disabled={!data.export?.param_text}>复制</button>
            <button class="btn" onclick={downloadParam} disabled={!data.export?.param_text}>
              下载 {data.export?.param_file_name ?? 'ThrustExpo.param'}
            </button>
            <button class="btn" onclick={toggleApply} disabled={changedCount === 0 || applying}>送入参数…</button>
            {#if exportNote}<span class="note">{exportNote}</span>{/if}
          </div>
          <div class="dim small">
            写入前请确认 MOT_SPIN_ARM ≤ MOT_SPIN_MIN &lt; MOT_SPIN_MAX，且 PWM
            范围与实际电调一致；修改参数不会自动生效，请重新上电或按飞控流程保存。
          </div>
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
              当前值来自参数面板已加载的值；未知显示 —。仍会按建议值写入。写入前请再次确认飞控型号、电机数量与参数含义。
            </div>
            <div class="acts">
              <button class="btn primary" onclick={() => void confirmApply()}>确认写入 {changedCount} 项</button>
              <button class="btn" onclick={() => (showApply = false)}>取消</button>
            </div>
          {/if}
        </div>
      {/if}

      <details class="adv">
        <summary>本次生效输入参数（拟合前，共 {paramEntries.length} 项）与口径说明</summary>
        <div class="paramgrid">
          {#each paramEntries as [name, value] (name)}
            <div class="pitem">
              <span class="pk">{name}</span><span class="pv">{value === null ? '—' : fmt(value, 5)}</span>
            </div>
          {/each}
        </div>
        <div class="dim small">
          固定 expo 时不做优化；未填 AUW 或所需推力高于曲线最大推力时不估计 MOT_THST_HOVER；低于最小推力时取端点得 0。仅
          pwm/thrust 参与拟合；乱序表会按 PWM 升序重排；模型假定电池电压恒定（使用 rested voltage
          口径）。结果用于辅助设置 ArduPilot 推力线性化参数，不替代台架安全操作。
        </div>
      </details>

      <div class="hint">
        提示：若曲线在极端油门处匹配较差，不要追求完美拟合，优先关注中段油门的线性度（与 ArduPilot 调参建议一致）。
      </div>
    </div>
  {/if}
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
  .controls label.chk {
    gap: 3px;
    color: #b8c7d6;
  }
  .controls input[type='number'] {
    width: 86px;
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
  }
  .tip {
    color: #8ea4b5;
    font-size: 10.5px;
    line-height: 1.65;
  }
  .tip b {
    color: #c9d5e1;
    font-weight: 600;
  }
  .two {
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
    line-height: 1.5;
  }
  .ta {
    width: 100%;
    box-sizing: border-box;
    min-height: 118px;
    resize: vertical;
    color: #dbe2ee;
    background: #070d13;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 5px 6px;
    font:
      10.5px/1.55 ui-monospace,
      Consolas,
      monospace;
    outline: none;
  }
  .ta:focus {
    border-color: #2f6fa8;
  }
  .ta::placeholder {
    color: #5d7486;
  }
  .adv {
    border: 1px solid #14222d;
    border-radius: 4px;
    padding: 4px 7px;
    background: #080f15;
  }
  .adv summary {
    cursor: pointer;
    color: #8ea4b5;
    font-size: 10.5px;
    outline: none;
  }
  .adv summary:hover {
    color: #c9d5e1;
  }
  .adv .crow {
    margin-top: 5px;
  }
  .runbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 2px 2px 0;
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
  .warn {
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
  .cards {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 6px;
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 6px 8px;
    background: #0a1219;
    border: 1px solid #14222d;
    border-radius: 4px;
    min-width: 0;
  }
  .card.hl {
    border-color: #1e3a52;
    background: #0b1722;
  }
  .cl {
    color: #8ea4b5;
    font-size: 10px;
  }
  .cv {
    color: #e6eef7;
    font-size: 19px;
    font-weight: 600;
    line-height: 1.25;
    font-variant-numeric: tabular-nums;
  }
  .card.hl .cv {
    color: #6bb6ff;
  }
  .cs {
    color: #5d7486;
    font-size: 10px;
    line-height: 1.5;
  }
  .charts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
    gap: 7px;
  }
  .charts .wide {
    grid-column: 1 / -1;
  }
  .pt {
    width: 100%;
    border-collapse: collapse;
    font-size: 10.5px;
    margin: 2px 0 4px;
  }
  .pt th {
    text-align: left;
    color: #5d7486;
    font-weight: 500;
    padding: 2px 5px;
    border-bottom: 1px solid #14222d;
    white-space: nowrap;
  }
  .pt td {
    padding: 2px 5px;
    border-bottom: 1px solid #0f1b24;
    color: #b8c7d6;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .pt tr.chg td {
    color: #e6eef7;
  }
  .pt td.pn {
    color: #9db1c2;
    font-family: ui-monospace, Consolas, monospace;
  }
  .pt td.new {
    color: #6bb6ff;
  }
  .pt tr.chg td.new {
    font-weight: 600;
  }
  .raw {
    margin: 0;
    max-height: 180px;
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
    align-items: center;
    gap: 4px;
    margin-top: 5px;
  }
  .applybox {
    padding: 6px 8px;
    background: #0b1722;
    border: 1px solid #1e3a52;
    border-radius: 4px;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .paramgrid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 0 14px;
    margin: 5px 0;
  }
  .pitem {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    padding: 1px 0;
    border-bottom: 1px solid #0f1b24;
  }
  .pk {
    color: #8ea4b5;
    font-family: ui-monospace, Consolas, monospace;
    font-size: 10px;
  }
  .pv {
    color: #dbe2ee;
    font-variant-numeric: tabular-nums;
    font-size: 10px;
  }
</style>

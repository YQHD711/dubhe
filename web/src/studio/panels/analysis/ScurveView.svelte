<script lang="ts">
  /**
   * SCurveTool 原生视图：ArduPilot 航点 S 曲线速度规划（AC_WPNav / SCurve 的 Rust 原生移植）。
   *
   * 纯参数型（无需日志）：编辑 4 个航点与运动学限幅 → 运行 → 3D 目标轨迹、每段 1D S 曲线
   * （位移/速度/加速度/jerk/snap）、指标卡片与航段表 → 导出 JSON / CSV / 摘要。
   * 400 Hz 仿真（默认约 7 万步）通常需要几百毫秒；上限 1000 s。
   */
  import { onDestroy } from 'svelte';
  import { analysisState, runAnalysis, cancelAnalysis } from '../../analysisFeed.svelte.ts';
  import AnalysisChart from './AnalysisChart.svelte';
  import type { AnalysisChartSeries } from './chartTypes';
  import { copyText, downloadText } from './analysisExport';

  let { logPath, logKind }: { logPath: string; logKind: string } = $props();

  // ---------------- 结果类型（与 crates/logtools/src/scurve_tool.rs 的 schema=1 对应） ----------------
  interface WpEcho {
    name?: string;
    north_m?: number;
    east_m?: number;
    up_m?: number;
    down_m?: number;
  }
  interface Kinematics {
    wp_speed_mps?: number;
    wp_radius_m?: number;
    snap_max_mps4?: number;
    jerk_max_mps3?: number;
    att_rate_limit_jerk_mps3?: number | null;
    att_accel_limit_snap_mps4?: number | null;
    accel_max_mps2?: number;
    accel_z_mps2?: number;
    corner_accel_mps2?: number;
    wp_acc_fallback_used?: boolean;
    wp_acc_cnr_fallback_used?: boolean;
    jerk_limited_by_attitude?: boolean;
    snap_limited_by_attitude?: boolean;
  }
  interface InputsEcho {
    waypoints?: WpEcho[];
    params?: Record<string, number>;
    dt_s?: number;
    max_sim_time_s?: number;
    max_points?: number;
  }
  interface Peaks {
    speed_mps?: number;
    accel_mps2?: number;
    jerk_mps3?: number;
    snap_mps4?: number;
  }
  interface LegCurve {
    t_s?: number[];
    pos_m?: number[];
    vel_mps?: number[];
    accel_mps2?: number[];
    jerk_mps3?: number[];
    snap_mps4?: number[];
  }
  interface Leg {
    index?: number;
    from?: number[];
    to?: number[];
    distance_m?: number;
    duration_s?: number;
    t0_s?: number;
    samples_1d?: number;
    peaks?: Peaks;
    curve?: LegCurve;
  }
  interface Trajectory {
    samples?: number;
    t_s?: number[];
    pos_n_m?: number[];
    pos_e_m?: number[];
    pos_up_m?: number[];
    pos_d_m?: number[];
    vel_n_mps?: number[];
    vel_e_mps?: number[];
    vel_d_mps?: number[];
    vel_mps?: number[];
    accel_n_mps2?: number[];
    accel_e_mps2?: number[];
    accel_d_mps2?: number[];
    accel_mps2?: number[];
    jerk_mps3?: number[];
    leg?: number[];
  }
  interface Metrics {
    legs?: number;
    legs_completed?: number;
    hit_time_limit?: boolean;
    total_time_s?: number;
    mission_distance_m?: number;
    trajectory_distance_m?: number;
    path_time_sum_s?: number;
    peak_speed_mps?: number;
    peak_accel_mps2?: number;
    peak_jerk_mps3?: number;
    peak_climb_mps?: number;
    peak_descent_mps?: number;
    peak_horizontal_speed_mps?: number;
    reached_steps?: number[];
    leg_switch_steps?: number[];
  }
  interface ScurveData {
    schema?: number;
    kind?: string;
    log_used?: boolean;
    model?: string;
    inputs?: InputsEcho;
    kinematics?: Kinematics;
    legs?: Leg[];
    trajectory?: Trajectory;
    metrics?: Metrics;
    warnings?: string[];
  }

  // ---------------- 表单状态 ----------------
  type NumInput = string | number;
  interface WpInput {
    n: NumInput;
    e: NumInput;
    u: NumInput;
  }
  interface FormState {
    WP_SPD: NumInput;
    WP_SPD_UP: NumInput;
    WP_SPD_DN: NumInput;
    WP_RADIUS_M: NumInput;
    WP_ACC: NumInput;
    WP_ACC_CNR: NumInput;
    WP_ACC_Z: NumInput;
    WP_JERK: NumInput;
    ATC_RATE_R_MAX: NumInput;
    ATC_RATE_P_MAX: NumInput;
    ATC_ACC_R_MAX: NumInput;
    ATC_ACC_P_MAX: NumInput;
    ATC_INPUT_TC: NumInput;
  }
  interface AdvState {
    PSC_JERK_NE: NumInput;
    PSC_JERK_D: NumInput;
    PSC_NE_POS_P: NumInput;
    PSC_D_ACC_FLTT: NumInput;
    PSC_D_ACC_FLTE: NumInput;
  }

  const DEF_WPS: WpInput[] = [
    { n: 0, e: 0, u: 300 },
    { n: 300, e: 300, u: 150 },
    { n: 70, e: 35, u: 80 },
    { n: 100, e: 250, u: 80 }
  ];
  const DEF_FORM: FormState = {
    WP_SPD: 10,
    WP_SPD_UP: 2.5,
    WP_SPD_DN: 1.5,
    WP_RADIUS_M: 50,
    WP_ACC: 2.5,
    WP_ACC_CNR: 0,
    WP_ACC_Z: 1.0,
    WP_JERK: 1.0,
    ATC_RATE_R_MAX: 0,
    ATC_RATE_P_MAX: 0,
    ATC_ACC_R_MAX: 1100,
    ATC_ACC_P_MAX: 1100,
    ATC_INPUT_TC: 0.15
  };
  const DEF_ADV: AdvState = {
    PSC_JERK_NE: 5.0,
    PSC_JERK_D: 5.0,
    PSC_NE_POS_P: 1.0,
    PSC_D_ACC_FLTT: 0,
    PSC_D_ACC_FLTE: 20.0
  };

  interface Preset {
    id: string;
    label: string;
    hint: string;
    form?: Partial<FormState>;
    wps?: { n: number; e: number; u: number }[];
  }
  const PRESETS: Preset[] = [
    { id: 'default', label: '默认', hint: '上游默认航点与默认参数' },
    {
      id: 'fast_cruise',
      label: '高速巡航',
      hint: 'WP_SPD=15, WP_ACC=4, WP_JERK=2, WP_RADIUS_M=30',
      form: { WP_SPD: 15, WP_ACC: 4.0, WP_JERK: 2.0, WP_RADIUS_M: 30 }
    },
    {
      id: 'corner_limit',
      label: '转角约束',
      hint: 'WP_SPD=8, WP_ACC=2, WP_ACC_CNR=3, WP_JERK=1.5, WP_ACC_Z=1.5, WP_SPD_UP=3, WP_SPD_DN=2, WP_RADIUS_M=80',
      form: {
        WP_SPD: 8,
        WP_ACC: 2.0,
        WP_ACC_CNR: 3.0,
        WP_JERK: 1.5,
        WP_ACC_Z: 1.5,
        WP_SPD_UP: 3.0,
        WP_SPD_DN: 2.0,
        WP_RADIUS_M: 80
      }
    },
    {
      id: 'att_limited',
      label: '姿态限幅',
      hint: 'ATC_RATE_R/P_MAX=30, ATC_ACC_R/P_MAX=500, ATC_INPUT_TC=0.25, WP_JERK=10, WP_ACC=3, WP_SPD=12',
      form: {
        ATC_RATE_R_MAX: 30,
        ATC_RATE_P_MAX: 30,
        ATC_ACC_R_MAX: 500,
        ATC_ACC_P_MAX: 500,
        ATC_INPUT_TC: 0.25,
        WP_JERK: 10.0,
        WP_ACC: 3.0,
        WP_SPD: 12
      }
    },
    {
      id: 'straight_horiz',
      label: '纯水平',
      hint: '纯水平直线 + 90° 转角航点（高度均为 50 m）',
      wps: [
        { n: 0, e: 0, u: 50 },
        { n: 100, e: 0, u: 50 },
        { n: 200, e: 0, u: 50 },
        { n: 200, e: 100, u: 50 }
      ]
    },
    {
      id: 'vertical_climb',
      label: '垂直爬升',
      hint: '含纯垂直爬升段与 90° 转角（P1→P2 垂直上升 60 m）',
      wps: [
        { n: 0, e: 0, u: 20 },
        { n: 0, e: 0, u: 80 },
        { n: 60, e: 0, u: 80 },
        { n: 60, e: 60, u: 60 }
      ]
    }
  ];

  let form = $state<FormState>({ ...DEF_FORM });
  let adv = $state<AdvState>({ ...DEF_ADV });
  let wps = $state<WpInput[]>(DEF_WPS.map((w) => ({ ...w })));
  let rateFf = $state(true);
  let preset = $state('default');
  let note = $state('');

  const job = $derived(
    analysisState.current['scurve_tool'] ? analysisState.jobs[analysisState.current['scurve_tool']] : undefined
  );
  const data = $derived(job && job.status === 'done' ? (job.result as unknown as ScurveData) : null);
  const pct = $derived(Math.max(0, Math.min(100, job?.pct ?? 0)));
  const logNote = $derived(
    logKind === 'dataflash' && logPath !== ''
      ? '当前已打开日志 ' + logPath + '（本工具为纯参数规划，不读取日志数据）'
      : '未打开 .bin 日志（本工具为纯参数规划，不需要日志，可直接使用）'
  );

  onDestroy(() => cancelAnalysis('scurve_tool'));

  // ---------------- 小工具 ----------------
  function num(v: NumInput | null | undefined): number | null {
    if (v === '' || v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  function fmt(v: number | null | undefined, digits = 3): string {
    return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '—';
  }
  function fmtCoord(v: number | null | undefined): string {
    return typeof v === 'number' && Number.isFinite(v) ? String(Math.round(v * 100) / 100) : '—';
  }
  /** NED [N,E,D] → "N / E / Up"（Up = -Down）。 */
  function fmtWp(a: number[] | undefined): string {
    if (!a || a.length < 3) return '—';
    return fmtCoord(a[0]) + ' / ' + fmtCoord(a[1]) + ' / ' + fmtCoord(-a[2]);
  }

  // ---------------- 预设 / 运行 ----------------
  function applyPreset(id: string): void {
    const p = PRESETS.find((x) => x.id === id) ?? PRESETS[0];
    form = { ...DEF_FORM, ...(p.form ?? {}) };
    wps = (p.wps ?? DEF_WPS).map((w) => ({ ...w }));
    adv = { ...DEF_ADV };
    rateFf = true;
    preset = p.id;
    note = '已载入预设「' + p.label + '」：' + p.hint + '；点「运行规划」查看曲线与指标';
  }

  function start(): void {
    note = '';
    const p: Record<string, unknown> = {};
    for (const key of Object.keys(form) as (keyof FormState)[]) {
      const v = num(form[key]);
      if (v === null) {
        note = '参数 ' + key + ' 不是有效数字';
        return;
      }
      p[key] = v;
    }
    const wpKeys: [string, string, string][] = [
      ['first_wp_x', 'first_wp_y', 'first_wp_z'],
      ['curr_wp_x', 'curr_wp_y', 'curr_wp_z'],
      ['next_wp_x', 'next_wp_y', 'next_wp_z'],
      ['last_wp_x', 'last_wp_y', 'last_wp_z']
    ];
    for (let i = 0; i < 4; i++) {
      const w = wps[i];
      const vals: NumInput[] = [w.n, w.e, w.u];
      for (let j = 0; j < 3; j++) {
        const x = num(vals[j]);
        if (x === null) {
          note = '航点 P' + (i + 1) + ' 的坐标不完整或不是有效数字';
          return;
        }
        p[wpKeys[i][j]] = x;
      }
    }
    for (const key of Object.keys(adv) as (keyof AdvState)[]) {
      const v = num(adv[key]);
      if (v === null) {
        note = '高级参数 ' + key + ' 不是有效数字';
        return;
      }
      p[key] = v;
    }
    p.ATC_RATE_FF_ENAB = rateFf ? 1 : 0;
    runAnalysis('scurve_tool', p);
  }

  // ---------------- 图表序列 ----------------
  const LEG_COLORS = ['#4aa3ff', '#35d07f', '#ffb020'];

  const horizSeries = $derived.by<AnalysisChartSeries[]>(() => {
    const out: AnalysisChartSeries[] = [];
    const tr = data?.trajectory;
    if (tr?.pos_e_m && tr?.pos_n_m) out.push({ name: '目标轨迹', x: tr.pos_e_m, y: tr.pos_n_m, color: '#4aa3ff' });
    const wpEcho = data?.inputs?.waypoints;
    if (wpEcho?.length) {
      out.push({
        name: '航点',
        x: wpEcho.map((w) => w.east_m ?? 0),
        y: wpEcho.map((w) => w.north_m ?? 0),
        color: '#ffb020',
        kind: 'dots'
      });
    }
    return out;
  });

  const altSeries = $derived.by<AnalysisChartSeries[]>(() => {
    const tr = data?.trajectory;
    if (!tr?.t_s || !tr.pos_up_m) return [];
    return [{ name: '高度 Up', x: tr.t_s, y: tr.pos_up_m, color: '#35d07f' }];
  });

  const velSeries = $derived.by<AnalysisChartSeries[]>(() => {
    const tr = data?.trajectory;
    const out: AnalysisChartSeries[] = [];
    if (!tr?.t_s) return out;
    if (tr.vel_mps) out.push({ name: '速度模长', x: tr.t_s, y: tr.vel_mps, color: '#4aa3ff' });
    if (tr.vel_n_mps && tr.vel_e_mps) {
      out.push({
        name: '水平速度',
        x: tr.t_s,
        y: tr.vel_n_mps.map((vn, i) => Math.hypot(vn, tr.vel_e_mps?.[i] ?? 0)),
        color: '#35d07f'
      });
    }
    if (tr.vel_d_mps) {
      out.push({ name: '垂直速度（Up）', x: tr.t_s, y: tr.vel_d_mps.map((vd) => -vd), color: '#ffb020' });
    }
    return out;
  });

  const accSeries = $derived.by<AnalysisChartSeries[]>(() => {
    const tr = data?.trajectory;
    const out: AnalysisChartSeries[] = [];
    if (!tr?.t_s) return out;
    if (tr.accel_mps2) out.push({ name: '加速度模长', x: tr.t_s, y: tr.accel_mps2, color: '#ff6b6b' });
    if (tr.accel_d_mps2) {
      out.push({ name: '垂直加速度（Up）', x: tr.t_s, y: tr.accel_d_mps2.map((ad) => -ad), color: '#ffb020' });
    }
    return out;
  });

  const jerk3dSeries = $derived.by<AnalysisChartSeries[]>(() => {
    const tr = data?.trajectory;
    if (!tr?.t_s || !tr.jerk_mps3) return [];
    return [{ name: 'Jerk 模长（accel 后向差分）', x: tr.t_s, y: tr.jerk_mps3, color: '#c77dff' }];
  });

  function legSeries(pick: (c: LegCurve) => number[] | undefined): AnalysisChartSeries[] {
    const out: AnalysisChartSeries[] = [];
    for (const [i, leg] of (data?.legs ?? []).entries()) {
      const c = leg.curve;
      const y = c ? pick(c) : undefined;
      if (c?.t_s && y) {
        out.push({
          name: 'Leg ' + (leg.index ?? i + 1),
          x: c.t_s,
          y,
          color: LEG_COLORS[i % LEG_COLORS.length]
        });
      }
    }
    return out;
  }
  const pos1dSeries = $derived(legSeries((c) => c.pos_m));
  const vel1dSeries = $derived(legSeries((c) => c.vel_mps));
  const acc1dSeries = $derived(legSeries((c) => c.accel_mps2));
  const jerk1dSeries = $derived(legSeries((c) => c.jerk_mps3));
  const snap1dSeries = $derived(legSeries((c) => c.snap_mps4));

  // ---------------- 摘要 / 导出 ----------------
  const summaryText = $derived.by(() => {
    if (!data) return '';
    const m = data.metrics ?? {};
    const k = data.kinematics ?? {};
    const lines: string[] = ['RGCS S 曲线规划结果摘要'];
    lines.push('模型: ArduPilot AC_WPNav / SCurve（Rust 原生移植），400 Hz 仿真');
    const iw = data.inputs?.waypoints ?? [];
    if (iw.length) {
      lines.push(
        '航点: ' +
          iw
            .map(
              (w) => (w.name ?? 'P') + ' N=' + fmt(w.north_m, 1) + ' E=' + fmt(w.east_m, 1) + ' Up=' + fmt(w.up_m, 1)
            )
            .join('; ')
      );
    }
    const ip = data.inputs?.params ?? {};
    lines.push(
      '输入参数: ' +
        Object.entries(ip)
          .map(([key, val]) => key + '=' + val)
          .join(', ')
    );
    lines.push(
      '生效限幅: 巡航 ' +
        fmt(k.wp_speed_mps, 2) +
        ' m/s, 半径 ' +
        fmt(k.wp_radius_m, 2) +
        ' m, jerk ' +
        fmt(k.jerk_max_mps3, 3) +
        ' m/s³, snap ' +
        fmt(k.snap_max_mps4, 3) +
        ' m/s⁴, 加速度 ' +
        fmt(k.accel_max_mps2, 2) +
        ' m/s², 转角 ' +
        fmt(k.corner_accel_mps2, 2) +
        ' m/s²'
    );
    lines.push(
      '指标: 总时长 ' +
        fmt(m.total_time_s, 3) +
        ' s, 任务航程 ' +
        fmt(m.mission_distance_m, 2) +
        ' m, 轨迹折线 ' +
        fmt(m.trajectory_distance_m, 2) +
        ' m, 峰值速度 ' +
        fmt(m.peak_speed_mps, 3) +
        ' m/s, 峰值加速度 ' +
        fmt(m.peak_accel_mps2, 3) +
        ' m/s², 峰值 jerk ' +
        fmt(m.peak_jerk_mps3, 3) +
        ' m/s³, 到达 ' +
        (m.legs_completed ?? 0) +
        '/' +
        (m.legs ?? 3) +
        ', 采样 ' +
        (data.trajectory?.samples ?? 0) +
        ', 到达步 [' +
        (m.reached_steps ?? []).join(', ') +
        ']'
    );
    for (const [i, leg] of (data.legs ?? []).entries()) {
      const pk = leg.peaks ?? {};
      lines.push(
        '航段 ' +
          (leg.index ?? i + 1) +
          ': ' +
          fmtWp(leg.from) +
          ' → ' +
          fmtWp(leg.to) +
          '; 距离 ' +
          fmt(leg.distance_m, 2) +
          ' m, 计划时长 ' +
          fmt(leg.duration_s, 3) +
          ' s, 起始 ' +
          fmt(leg.t0_s, 3) +
          ' s, 1D 采样 ' +
          (leg.samples_1d ?? 0) +
          ', 峰值 v=' +
          fmt(pk.speed_mps, 3) +
          ' a=' +
          fmt(pk.accel_mps2, 3) +
          ' j=' +
          fmt(pk.jerk_mps3, 3) +
          ' s=' +
          fmt(pk.snap_mps4, 3)
      );
    }
    if (data.warnings?.length) lines.push('提示: ' + data.warnings.join(' | '));
    return lines.join('\n');
  });

  async function copySummary(): Promise<void> {
    if (summaryText === '') return;
    note = (await copyText(summaryText)) ? '已复制结果摘要' : '复制失败：剪贴板不可用';
  }
  function downloadSummaryTxt(): void {
    if (summaryText === '') return;
    downloadText('scurve-summary.txt', summaryText);
    note = '已下载 scurve-summary.txt';
  }
  function downloadJson(): void {
    if (!data) return;
    downloadText('scurve-result.json', JSON.stringify(data));
    note = '已下载 scurve-result.json';
  }
  function trajCsv(): string {
    const tr = data?.trajectory;
    const n = tr?.t_s?.length ?? 0;
    if (!tr || n === 0) return '';
    const cols: [string, number[] | undefined][] = [
      ['t_s', tr.t_s],
      ['pos_n_m', tr.pos_n_m],
      ['pos_e_m', tr.pos_e_m],
      ['pos_up_m', tr.pos_up_m],
      ['vel_n_mps', tr.vel_n_mps],
      ['vel_e_mps', tr.vel_e_mps],
      ['vel_d_mps', tr.vel_d_mps],
      ['vel_mps', tr.vel_mps],
      ['accel_n_mps2', tr.accel_n_mps2],
      ['accel_e_mps2', tr.accel_e_mps2],
      ['accel_d_mps2', tr.accel_d_mps2],
      ['accel_mps2', tr.accel_mps2],
      ['jerk_mps3', tr.jerk_mps3],
      ['leg', tr.leg]
    ];
    const rows: string[] = [cols.map(([name]) => name).join(',')];
    for (let i = 0; i < n; i++) rows.push(cols.map(([, a]) => a?.[i] ?? '').join(','));
    return rows.join('\n');
  }
  function downloadTrajCsv(): void {
    const text = trajCsv();
    if (text === '') return;
    downloadText('scurve-trajectory.csv', text);
    note = '已下载 scurve-trajectory.csv（3D 目标轨迹）';
  }
  function curvesCsv(): string {
    const legs = data?.legs ?? [];
    if (legs.length === 0) return '';
    const rows: string[] = ['leg,t_s,pos_m,vel_mps,accel_mps2,jerk_mps3,snap_mps4'];
    for (const [i, leg] of legs.entries()) {
      const c = leg.curve;
      const n = c?.t_s?.length ?? 0;
      const cols: (number[] | undefined)[] = [c?.t_s, c?.pos_m, c?.vel_mps, c?.accel_mps2, c?.jerk_mps3, c?.snap_mps4];
      for (let j = 0; j < n; j++) rows.push([leg.index ?? i + 1, ...cols.map((a) => a?.[j] ?? '')].join(','));
    }
    return rows.join('\n');
  }
  function downloadCurvesCsv(): void {
    const text = curvesCsv();
    if (text === '') return;
    downloadText('scurve-1d-curves.csv', text);
    note = '已下载 scurve-1d-curves.csv（每段 1D S 曲线）';
  }
</script>

<div class="scv">
  <div class="bar">
    <span class="plabel">预设</span>
    {#each PRESETS as p (p.id)}
      <button class="btn" class:on={preset === p.id} title={p.hint} onclick={() => applyPreset(p.id)}>{p.label}</button>
    {/each}
    <span class="sp"></span>
    <button class="btn primary" onclick={start} disabled={job?.status === 'running'}>
      {job?.status === 'running' ? '规划中…' : '运行规划'}
    </button>
    {#if job?.status === 'running'}
      <button class="btn" onclick={() => cancelAnalysis('scurve_tool')}>取消</button>
    {/if}
    {#if job?.status === 'done'}<span class="ok">完成 · {job.elapsedMs} ms</span>{/if}
    {#if note}<span class="note">{note}</span>{/if}
  </div>
  <div class="logline dim">{logNote}</div>

  <div class="panel">
    <div class="ph">航点与运动学限幅（航点单位 m；N = 北，E = 东，Up = 高度，内部按 NED 计算）</div>
    <div class="wpgrid">
      <table class="tbl wptbl">
        <thead>
          <tr><th>航点</th><th>North (m)</th><th>East (m)</th><th>Up (m)</th></tr>
        </thead>
        <tbody>
          {#each wps as w, i (i)}
            <tr>
              <td class="mono">P{i + 1}</td>
              <td><input class="wpn" type="number" step="10" bind:value={w.n} /></td>
              <td><input class="wpn" type="number" step="10" bind:value={w.e} /></td>
              <td><input class="wpn" type="number" step="10" bind:value={w.u} /></td>
            </tr>
          {/each}
        </tbody>
      </table>
      <div class="pgrid">
        <label>WP_SPD 巡航速度 m/s<input type="number" step="0.5" bind:value={form.WP_SPD} /></label>
        <label>WP_SPD_UP 爬升速度 m/s<input type="number" step="0.5" bind:value={form.WP_SPD_UP} /></label>
        <label>WP_SPD_DN 下降速度 m/s<input type="number" step="0.5" bind:value={form.WP_SPD_DN} /></label>
        <label>WP_RADIUS_M 航点半径 m<input type="number" step="1" bind:value={form.WP_RADIUS_M} /></label>
        <label>WP_ACC 水平加速度 m/s²<input type="number" step="0.1" bind:value={form.WP_ACC} /></label>
        <label>WP_ACC_Z 垂直加速度 m/s²<input type="number" step="0.1" bind:value={form.WP_ACC_Z} /></label>
        <label>WP_JERK 水平 jerk m/s³<input type="number" step="0.1" bind:value={form.WP_JERK} /></label>
        <label>WP_ACC_CNR 转角加速度 m/s²<input type="number" step="0.1" bind:value={form.WP_ACC_CNR} /></label>
        <label>ATC_RATE_R_MAX 横滚角速率 °/s<input type="number" step="5" bind:value={form.ATC_RATE_R_MAX} /></label>
        <label>ATC_RATE_P_MAX 俯仰角速率 °/s<input type="number" step="5" bind:value={form.ATC_RATE_P_MAX} /></label>
        <label>ATC_ACC_R_MAX 横滚角加速度 °/s²<input type="number" step="10" bind:value={form.ATC_ACC_R_MAX} /></label>
        <label>ATC_ACC_P_MAX 俯仰角加速度 °/s²<input type="number" step="10" bind:value={form.ATC_ACC_P_MAX} /></label>
        <label>ATC_INPUT_TC 输入时间常数 s<input type="number" step="0.01" bind:value={form.ATC_INPUT_TC} /></label>
      </div>
    </div>
    <details class="adv">
      <summary>高级 / 兼容参数：ATC_RATE_FF_ENAB 与 PSC_*（上游桩中不参与 S 曲线与目标轨迹计算，仅回显）</summary>
      <div class="pgrid">
        <label class="chk"><input type="checkbox" bind:checked={rateFf} />ATC_RATE_FF_ENAB 前馈使能</label>
        <label>PSC_JERK_NE<input type="number" step="0.5" bind:value={adv.PSC_JERK_NE} /></label>
        <label>PSC_JERK_D<input type="number" step="0.5" bind:value={adv.PSC_JERK_D} /></label>
        <label>PSC_NE_POS_P<input type="number" step="0.1" bind:value={adv.PSC_NE_POS_P} /></label>
        <label>PSC_D_ACC_FLTT<input type="number" step="1" bind:value={adv.PSC_D_ACC_FLTT} /></label>
        <label>PSC_D_ACC_FLTE<input type="number" step="1" bind:value={adv.PSC_D_ACC_FLTE} /></label>
      </div>
      <div class="dim small">
        这些字段会原样发送给后端以对齐上游表单；结果中的输入回显以实际提交值为准。改动默认值时后端会写一条提示。
      </div>
    </details>
    <div class="hint small">
      默认值即上游页面的默认参数与航点。WP_SPD/WP_RADIUS_M 过小会被夹紧；WP_ACC=0 回退 2.5 m/s²；WP_ACC_CNR=0
      表示转角加速度取 2×WP_ACC；ATC_RATE_*_MAX=0 表示不启用角速率限幅（jerk 取 WP_JERK）。400 Hz 仿真（默认约 7
      万步）通常需要几百毫秒；仿真上限 1000 s。
    </div>
  </div>

  {#if job?.status === 'running'}
    <div class="hint">
      仿真中：{job.stage} · {job.pct.toFixed(0)}%（400 Hz 目标轨迹与 1D S 曲线，可能需要几百毫秒）
      <div class="prog"><i style="width:{pct}%"></i></div>
    </div>
  {/if}
  {#if job?.status === 'error'}
    <div class="errbox">
      规划失败：{job.error} <span class="dim">({job.code})</span>
    </div>
  {/if}

  {#if data}
    {#if data.warnings?.length}
      <div class="warnbox">
        {#each data.warnings as w, i (i)}<div>· {w}</div>{/each}
      </div>
    {/if}
    {#if data.metrics?.hit_time_limit}
      <div class="errbox">仿真在 1000 s 上限内未到达末航点，轨迹已截断；可增大 WP_SPD 或缩短航段后重试。</div>
    {/if}
    <div class="summary">
      <span>
        <b>生效限幅</b>
        巡航 {fmt(data.kinematics?.wp_speed_mps, 2)} m/s · 半径 {fmt(data.kinematics?.wp_radius_m, 2)} m · jerk {fmt(
          data.kinematics?.jerk_max_mps3,
          3
        )} m/s³ · snap {fmt(data.kinematics?.snap_max_mps4, 3)} m/s⁴ · 加速度 {fmt(data.kinematics?.accel_max_mps2, 2)} m/s²
        · 垂直 {fmt(data.kinematics?.accel_z_mps2, 2)} m/s² · 转角 {fmt(data.kinematics?.corner_accel_mps2, 2)} m/s²
      </span>
      {#if data.kinematics?.jerk_limited_by_attitude || data.kinematics?.snap_limited_by_attitude}
        <span>
          <b>姿态限幅</b>
          {data.kinematics?.jerk_limited_by_attitude ? 'jerk 受 ATC_RATE_*_MAX 限制' : ''}{data.kinematics
            ?.jerk_limited_by_attitude && data.kinematics?.snap_limited_by_attitude
            ? '；'
            : ''}{data.kinematics?.snap_limited_by_attitude ? 'snap 受 ATC_ACC_*_MAX 限制' : ''}
        </span>
      {/if}
    </div>

    <div class="cards">
      <div class="card">
        <span class="cl">总时长</span><span class="cv">{fmt(data.metrics?.total_time_s, 3)} <i>s</i></span>
      </div>
      <div class="card">
        <span class="cl">航点到达</span><span class="cv">
          {data.metrics?.legs_completed ?? 0} / {data.metrics?.legs ?? 3} <i>3D 采样 {data.trajectory?.samples ?? 0}</i>
        </span>
      </div>
      <div class="card">
        <span class="cl">任务航程（航点弦长和）</span><span class="cv">
          {fmt(data.metrics?.mission_distance_m, 2)} <i>m</i>
        </span>
      </div>
      <div class="card">
        <span class="cl">轨迹折线长</span><span class="cv">{fmt(data.metrics?.trajectory_distance_m, 2)} <i>m</i></span>
      </div>
      <div class="card">
        <span class="cl">峰值速度</span><span class="cv">
          {fmt(data.metrics?.peak_speed_mps, 3)} <i>m/s · 水平 {fmt(data.metrics?.peak_horizontal_speed_mps, 2)} m/s</i>
        </span>
      </div>
      <div class="card">
        <span class="cl">峰值加速度</span><span class="cv">{fmt(data.metrics?.peak_accel_mps2, 3)} <i>m/s²</i></span>
      </div>
      <div class="card">
        <span class="cl">峰值 jerk（3D 差分）</span><span class="cv">
          {fmt(data.metrics?.peak_jerk_mps3, 3)} <i>m/s³</i>
        </span>
      </div>
      <div class="card">
        <span class="cl">最大爬升 / 下降</span><span class="cv">
          {fmt(data.metrics?.peak_climb_mps, 2)} / {fmt(data.metrics?.peak_descent_mps, 2)} <i>m/s</i>
        </span>
      </div>
    </div>

    <div class="panel">
      <div class="ph">3D 目标轨迹 · 水平投影（东–北；蓝线为规划目标轨迹，橙点为航点）</div>
      <AnalysisChart title="" xLabel="East (m)" yLabel="North (m)" series={horizSeries} height={230} />
    </div>
    <div class="grid">
      <div class="panel">
        <div class="ph">高度–时间（Up = −Down）</div>
        <AnalysisChart title="" xLabel="时间 s" yLabel="Up (m)" series={altSeries} height={160} />
      </div>
      <div class="panel">
        <div class="ph">速度–时间（3D 目标轨迹）</div>
        <AnalysisChart title="" xLabel="时间 s" yLabel="m/s" series={velSeries} height={160} />
      </div>
      <div class="panel">
        <div class="ph">加速度–时间（3D 目标轨迹）</div>
        <AnalysisChart title="" xLabel="时间 s" yLabel="m/s²" series={accSeries} height={160} />
      </div>
      <div class="panel">
        <div class="ph">Jerk–时间（3D 加速度后向差分模长）</div>
        <AnalysisChart title="" xLabel="时间 s" yLabel="m/s³" series={jerk3dSeries} height={160} />
      </div>
    </div>

    <div class="panel">
      <div class="ph">1D S 曲线（每段独立规划；按任务绝对时间叠加，x 轴与 3D 轨迹对齐）</div>
      <div class="grid">
        <div class="panel inner">
          <div class="ph">位移 pos（m）</div>
          <AnalysisChart title="" xLabel="时间 s" yLabel="m" series={pos1dSeries} height={150} />
        </div>
        <div class="panel inner">
          <div class="ph">速度 vel（m/s）</div>
          <AnalysisChart title="" xLabel="时间 s" yLabel="m/s" series={vel1dSeries} height={150} />
        </div>
        <div class="panel inner">
          <div class="ph">加速度 accel（m/s²）</div>
          <AnalysisChart title="" xLabel="时间 s" yLabel="m/s²" series={acc1dSeries} height={150} />
        </div>
        <div class="panel inner">
          <div class="ph">Jerk（m/s³）</div>
          <AnalysisChart title="" xLabel="时间 s" yLabel="m/s³" series={jerk1dSeries} height={150} />
        </div>
        <div class="panel inner">
          <div class="ph">Snap（m/s⁴，Jerk 差分）</div>
          <AnalysisChart title="" xLabel="时间 s" yLabel="m/s⁴" series={snap1dSeries} height={150} />
        </div>
      </div>
    </div>

    <div class="panel">
      <div class="ph">
        航段（距离为 3D 弦长；计划时长/峰值为各段 1D S 曲线在抽稀前完整数据上统计；3D 轨迹含转弯混合，故与 1D
        峰值可不同）
      </div>
      <div class="tblwrap">
        <table class="tbl">
          <thead>
            <tr>
              <th>段</th><th>起点 N / E / Up (m)</th><th>终点 N / E / Up (m)</th><th>距离 m</th><th>计划时长 s</th><th>
                起始 t s
              </th><th>1D 采样</th><th>峰值速度 m/s</th><th>峰值加速度 m/s²</th><th>峰值 jerk m/s³</th><th>
                峰值 snap m/s⁴
              </th>
            </tr>
          </thead>
          <tbody>
            {#each data.legs ?? [] as leg, i (i)}
              <tr>
                <td class="mono">Leg {leg.index ?? i + 1}</td>
                <td class="mono">{fmtWp(leg.from)}</td>
                <td class="mono">{fmtWp(leg.to)}</td>
                <td>{fmt(leg.distance_m, 2)}</td>
                <td>{fmt(leg.duration_s, 3)}</td>
                <td>{fmt(leg.t0_s, 3)}</td>
                <td>{leg.samples_1d ?? '—'}</td>
                <td>{fmt(leg.peaks?.speed_mps, 3)}</td>
                <td>{fmt(leg.peaks?.accel_mps2, 3)}</td>
                <td>{fmt(leg.peaks?.jerk_mps3, 3)}</td>
                <td>{fmt(leg.peaks?.snap_mps4, 3)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      <div class="dim small">
        到达事件（3D 采样下标）：{(data.metrics?.reached_steps ?? []).join(', ') ||
          '—'}；轨迹折线长、峰值速度/加速度/jerk 取自 3D 目标轨迹（含航点转弯混合），航段表峰值为各段 1D 规划曲线。
      </div>
    </div>

    <div class="panel">
      <div class="ph">
        导出（本工具为规划/评估，不产生 .param 参数差异；可导出结果 JSON、轨迹 CSV、1D 曲线 CSV 与摘要文本）
      </div>
      <div class="acts">
        <button class="btn" onclick={() => void copySummary()}>复制摘要</button>
        <button class="btn" onclick={downloadJson}>下载 JSON</button>
        <button class="btn" onclick={downloadTrajCsv}>下载轨迹 CSV</button>
        <button class="btn" onclick={downloadCurvesCsv}>下载 1D 曲线 CSV</button>
        <button class="btn" onclick={downloadSummaryTxt}>下载摘要 TXT</button>
      </div>
    </div>
  {:else if job?.status !== 'running' && job?.status !== 'error'}
    <div class="hint">
      点「运行规划」：按 ArduPilot AC_WPNav / SCurve 的 S 曲线速度规划（23 段 raised-cosine
      jerk、三点转弯混合、航点半径到达判定）生成 3D 目标轨迹与每段 1D 位移/速度/加速度/jerk/snap
      曲线，并给出总时长、航程、峰值与到达步。先选一个预设可快速查看典型场景；默认约为 7 万步 400 Hz
      仿真，通常几百毫秒出结果。限制：圆弧航段（ARC_WAYPOINT）未实现；PSC_* 与 ATC_RATE_FF_ENAB
      不参与计算；极端限幅/极短航段会被上游算法回退并给出提示。
    </div>
  {/if}
</div>

<style>
  .scv {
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
    gap: 5px 7px;
    padding: 6px 8px;
    background: #0a1219;
    border: 1px solid #14222d;
    border-radius: 5px;
  }
  .plabel {
    color: #8ea4b5;
    white-space: nowrap;
  }
  .sp {
    flex: 1 1 auto;
  }
  .logline {
    font-size: 10px;
    line-height: 1.5;
    padding: 0 2px;
    word-break: break-all;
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
  .btn.on {
    color: #9fd0ff;
    border-color: #2f6fa8;
    background: #0e1d2b;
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
  .prog {
    height: 4px;
    background: #0e1a24;
    border: 1px solid #1b2a36;
    border-radius: 2px;
    margin-top: 4px;
    overflow: hidden;
  }
  .prog i {
    display: block;
    height: 100%;
    background: #4aa3ff;
    transition: width 0.12s linear;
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
  .panel.inner {
    background: #080d13;
    border-color: #101a24;
    padding: 4px 6px;
  }
  .ph {
    color: #8ea4b5;
    font-size: 10.5px;
    margin-bottom: 3px;
    line-height: 1.5;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
    gap: 7px;
  }
  .wpgrid {
    display: flex;
    flex-wrap: wrap;
    gap: 7px 12px;
    align-items: flex-start;
  }
  .wptbl {
    width: auto;
    flex: 0 1 auto;
  }
  .wptbl th {
    white-space: nowrap;
  }
  .wpn {
    width: 72px;
    font: inherit;
    font-size: 11px;
    color: #dbe2ee;
    background: #070d13;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 4px;
  }
  .pgrid {
    flex: 1 1 260px;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(168px, 1fr));
    gap: 4px 9px;
  }
  .pgrid label {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 3px 4px;
    color: #8ea4b5;
    line-height: 1.4;
  }
  .pgrid label.chk {
    color: #b8c7d6;
  }
  .pgrid input[type='number'] {
    width: 68px;
    font: inherit;
    font-size: 11px;
    color: #dbe2ee;
    background: #070d13;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 4px;
  }
  .adv {
    margin-top: 6px;
    padding-top: 4px;
    border-top: 1px dashed #14222d;
  }
  .adv summary {
    cursor: pointer;
    color: #8ea4b5;
    line-height: 1.6;
    margin-bottom: 4px;
  }
  .adv .small {
    margin-top: 4px;
  }
  .tblwrap {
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
    padding: 2px 7px 2px 0;
    border-bottom: 1px solid #14222d;
    white-space: nowrap;
  }
  .tbl td {
    padding: 2.5px 7px 2.5px 0;
    border-bottom: 1px solid #0f1c27;
    color: #9db1c2;
    white-space: nowrap;
  }
  .tbl .mono {
    font-family: ui-monospace, Consolas, monospace;
    color: #b8c7d6;
  }
  .acts {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 5px;
  }
</style>

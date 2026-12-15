<script lang="ts">
  /**
   * StreamStats 原生视图：DataFlash 消息流统计（条数 / 平均 Hz / 带宽 B/s / 总量占比 + 分窗速率曲线）。
   *
   * 数据来自 log.analyze("stream_stats") 的 Rust 模块（crates/logtools/src/stream_stats.rs）：
   * - rows：每个消息名一行（含 FMT 定义行与零记录定义；min_hz 过滤后），count/msg_size/total_bytes/hz/bytes_per_s/占比；
   * - composition：按 bits 或 messages 的构成（全量，不受 min_hz 影响）；
   * - rate：按 window_s 分箱的速率序列（总曲线 + 每条含 TimeUS 的消息），每序列 ≤2000 点（超过则等距抽稀）；
   * - warnings：解析不完整、时间窗排除 FMT/无时间戳记录、抽稀、无 TimeUS 等说明。
   *
   * 本视图只做参数输入、结果表格/卡片/曲线展示与 JSON/CSV 导出；不产生飞控参数，不提供“送入参数”。
   */
  import { onDestroy } from 'svelte';
  import { analysisState, runAnalysis, cancelAnalysis } from '../../analysisFeed.svelte.ts';
  import AnalysisChart from './AnalysisChart.svelte';
  import { copyText, downloadText } from './analysisExport';

  let { logPath, logKind }: { logPath: string; logKind: string } = $props();

  interface RateSeries {
    name: string;
    time: number[];
    values: number[];
    raw_bins: number;
    decimated: boolean;
  }
  interface RateData {
    window_s: number;
    unit: string;
    max_points: number;
    total: RateSeries | null;
    messages: RateSeries[];
  }
  interface StatsRow {
    type_id: number;
    name: string;
    is_fmt: boolean;
    count: number;
    msg_size: number;
    total_bytes: number;
    total_bits: number;
    hz: number | null;
    bytes_per_s: number | null;
    bits_per_s: number | null;
    share_bytes_pct: number;
    share_count_pct: number;
    has_time: boolean;
    rate_eligible: boolean;
    first_time_s: number | null;
    last_time_s: number | null;
    span_s: number | null;
  }
  interface CompItem {
    name: string;
    value: number;
    pct: number;
  }
  interface StatsData {
    schema: number;
    kind: string;
    params: {
      window_s: number;
      unit: string;
      time_start_s: number | null;
      time_end_s: number | null;
      min_hz: number;
      include_series: boolean;
    };
    summary: {
      duration_s: number;
      data_start_s: number | null;
      data_end_s: number | null;
      window_start_s: number | null;
      window_end_s: number | null;
      windowed: boolean;
      total_messages: number;
      total_bytes: number;
      total_bits: number;
      data_records: number;
      records_in_window: number;
      fmt_records: number;
      format_count: number;
      row_count: number;
      excluded_by_min_hz: number;
      rate_message_count: number;
    };
    rows: StatsRow[];
    composition: { unit: string; total: number; items: CompItem[] };
    rate: RateData | null;
    warnings: string[];
  }

  const COMP_TOP = 12;

  let windowS = $state<string | number>(10);
  let unit = $state('bits');
  let timeStart = $state<string | number>('');
  let timeEnd = $state<string | number>('');
  let minHz = $state<string | number>(0);
  let includeSeries = $state(true);
  let note = $state('');
  let expNote = $state('');
  let nameFilter = $state('');
  let sortKey = $state('bytes_per_s');
  let sortDir = $state<'asc' | 'desc'>('desc');
  let selectedName = $state('');
  let showAllComp = $state(false);

  const job = $derived(
    analysisState.current['stream_stats'] ? analysisState.jobs[analysisState.current['stream_stats']] : undefined
  );
  const data = $derived(job && job.status === 'done' ? (job.result as unknown as StatsData) : null);
  const canRun = $derived(logKind === 'dataflash' && logPath !== '');
  const running = $derived(job?.status === 'running');

  const rate = $derived(data?.rate ?? null);
  const rateMessages = $derived(rate?.messages ?? []);
  const rateNameSet = $derived(new Set(rateMessages.map((m) => m.name)));
  const rowMap = $derived(new Map((data?.rows ?? []).map((r) => [r.name, r])));

  const defaultRateName = $derived.by(() => {
    let best = '';
    let bestSum = -Infinity;
    for (const m of rateMessages) {
      const sum = m.values.reduce((a, b) => a + b, 0);
      if (sum > bestSum) {
        bestSum = sum;
        best = m.name;
      }
    }
    return best;
  });
  const activeName = $derived(
    selectedName !== '' && rateMessages.some((m) => m.name === selectedName) ? selectedName : defaultRateName
  );
  const activeSeries = $derived(rateMessages.find((m) => m.name === activeName) ?? null);

  const unitText = $derived(data?.params.unit === 'messages' ? 'messages/s' : 'bits/s');
  const totalSeries = $derived.by(() => {
    const t = rate?.total;
    if (!t || t.time.length === 0) return [];
    return [{ name: '总速率 Total', x: t.time, y: t.values as (number | null)[] }];
  });
  const msgSeries = $derived.by(() => {
    if (!activeSeries || activeSeries.time.length === 0) return [];
    return [{ name: activeSeries.name, x: activeSeries.time, y: activeSeries.values as (number | null)[] }];
  });

  const compSorted = $derived.by(() =>
    [...(data?.composition.items ?? [])].filter((i) => i.value > 0).sort((a, b) => b.value - a.value)
  );
  const compShown = $derived(showAllComp ? compSorted : compSorted.slice(0, COMP_TOP));
  const compRest = $derived.by(() => {
    if (showAllComp || compSorted.length <= COMP_TOP) return null;
    const rest = compSorted.slice(COMP_TOP);
    return {
      count: rest.length,
      value: rest.reduce((a, b) => a + b.value, 0),
      pct: rest.reduce((a, b) => a + b.pct, 0)
    };
  });
  const compMaxPct = $derived(compShown.length > 0 ? Math.max(...compShown.map((i) => i.pct)) : 0);
  const zeroCompCount = $derived((data?.composition.items ?? []).filter((i) => i.value === 0).length);

  const rowsView = $derived.by(() => {
    const all = data?.rows ?? [];
    const q = nameFilter.trim().toLowerCase();
    const filtered = q === '' ? all : all.filter((r) => r.name.toLowerCase().includes(q));
    const dir = sortDir === 'asc' ? 1 : -1;
    const out = [...filtered];
    out.sort((a, b) => {
      const c = compareRows(a, b, sortKey);
      return c !== 0 ? c * dir : a.type_id - b.type_id;
    });
    return out;
  });

  onDestroy(() => cancelAnalysis('stream_stats'));

  function num(v: string | number): number | null {
    if (v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  function fmtInt(v: number | null | undefined): string {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    return Math.round(v).toLocaleString('en-US');
  }
  function fmtNum(v: number | null | undefined, d = 2): string {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  function fmtHz(v: number | null | undefined): string {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    const a = Math.abs(v);
    const d = a >= 100 ? 1 : a >= 1 ? 2 : 3;
    return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  function fmtBps(v: number | null | undefined): string {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    return v.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  }
  function fmtBytesShort(v: number): string {
    if (!Number.isFinite(v)) return '—';
    if (v >= 1024 * 1024 * 1024) return (v / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(2) + ' MB';
    if (v >= 1024) return (v / 1024).toFixed(1) + ' kB';
    return fmtInt(v) + ' B';
  }
  function fmtCompValue(value: number): string {
    if (data?.composition.unit === 'messages') return fmtInt(value) + ' 条';
    return fmtInt(value) + ' bits';
  }
  function sortValue(r: StatsRow, key: string): number {
    switch (key) {
      case 'count':
        return r.count;
      case 'msg_size':
        return r.msg_size;
      case 'total_bytes':
        return r.total_bytes;
      case 'hz':
        return r.hz ?? -1;
      case 'bytes_per_s':
        return r.bytes_per_s ?? -1;
      case 'share_bytes_pct':
        return r.share_bytes_pct;
      case 'share_count_pct':
        return r.share_count_pct;
      default:
        return r.type_id;
    }
  }
  function compareRows(a: StatsRow, b: StatsRow, key: string): number {
    if (key === 'name') return a.name.localeCompare(b.name);
    return sortValue(a, key) - sortValue(b, key);
  }
  function sortBy(key: string): void {
    if (sortKey === key) {
      sortDir = sortDir === 'asc' ? 'desc' : 'asc';
    } else {
      sortKey = key;
      sortDir = key === 'name' ? 'asc' : 'desc';
    }
  }
  function arrow(key: string): string {
    return sortKey === key ? (sortDir === 'asc' ? ' ▲' : ' ▼') : '';
  }
  function pickRow(r: StatsRow): void {
    if (rateNameSet.has(r.name)) selectedName = r.name;
  }
  function resetParams(): void {
    windowS = 10;
    unit = 'bits';
    timeStart = '';
    timeEnd = '';
    minHz = 0;
    includeSeries = true;
    note = '';
  }
  function start(): void {
    note = '';
    expNote = '';
    const w = num(windowS);
    if (w === null || w < 0.1 || w > 3600) {
      note = '窗口秒需在 0.1–3600 之间';
      return;
    }
    const ts = num(timeStart);
    const te = num(timeEnd);
    if (ts !== null && ts < 0) {
      note = '时间起不能为负';
      return;
    }
    if (te !== null && te < 0) {
      note = '时间止不能为负';
      return;
    }
    if (ts !== null && te !== null && te <= ts) {
      note = '时间止必须大于时间起';
      return;
    }
    const mh = num(minHz);
    if (mh !== null && mh < 0) {
      note = '最小频率不能为负';
      return;
    }
    const p: Record<string, unknown> = { window_s: w, unit, min_hz: mh ?? 0, include_series: includeSeries };
    if (ts !== null) p.time_start_s = ts;
    if (te !== null) p.time_end_s = te;
    selectedName = '';
    showAllComp = false;
    runAnalysis('stream_stats', p);
  }

  function jsonText(): string {
    return data ? JSON.stringify(data, null, 2) : '';
  }
  function csvCell(v: string | number): string {
    const s = String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function rawNum(v: number | null | undefined): string {
    return v === null || v === undefined || !Number.isFinite(v) ? '' : String(v);
  }
  function rowsCsv(): string {
    const header = [
      '消息',
      'type_id',
      '是否FMT',
      '条数',
      '单条字节',
      '总字节',
      '总比特',
      '平均Hz',
      '字节每秒',
      '比特每秒',
      '字节占比%',
      '条数占比%',
      '有TimeUS',
      '可进速率序列',
      '首时间s',
      '末时间s'
    ];
    const lines = [header.join(',')];
    for (const r of data?.rows ?? []) {
      lines.push(
        [
          csvCell(r.name),
          r.type_id,
          r.is_fmt ? 1 : 0,
          r.count,
          r.msg_size,
          r.total_bytes,
          r.total_bits,
          rawNum(r.hz),
          rawNum(r.bytes_per_s),
          rawNum(r.bits_per_s),
          rawNum(r.share_bytes_pct),
          rawNum(r.share_count_pct),
          r.rate_eligible ? 1 : 0,
          r.rate_eligible ? 1 : 0,
          rawNum(r.first_time_s),
          rawNum(r.last_time_s)
        ].join(',')
      );
    }
    return '\ufeff' + lines.join('\r\n') + '\r\n';
  }
  async function copyJson(): Promise<void> {
    if (!data) return;
    expNote = (await copyText(jsonText())) ? '已复制结果 JSON' : '复制失败：剪贴板不可用';
  }
  function downloadJson(): void {
    if (!data) return;
    downloadText('stream_stats.json', jsonText(), 'application/json;charset=utf-8');
    expNote = '已下载 stream_stats.json';
  }
  async function copyCsv(): Promise<void> {
    if (!data) return;
    expNote = (await copyText(rowsCsv())) ? '已复制 rows CSV' : '复制失败：剪贴板不可用';
  }
  function downloadCsv(): void {
    if (!data) return;
    downloadText('stream_stats_rows.csv', rowsCsv(), 'text/csv;charset=utf-8');
    expNote = '已下载 stream_stats_rows.csv';
  }
</script>

<div class="xv">
  {#if !canRun}
    <div class="hint">
      {logPath === ''
        ? '先在「文件」页打开一份 ArduPilot DataFlash .bin 日志，再回来统计消息流。'
        : 'StreamStats 仅支持 ArduPilot DataFlash .bin（当前日志类型：' + (logKind || '未知') + '）。'}
    </div>
    <div class="hint dim small">
      本工具按消息类型统计条数、平均频率（Hz）、带宽（B/s）与总量占比，并按窗口生成速率曲线。
    </div>
  {:else}
    <div class="bar">
      <label>窗口 s<input type="number" min="0.1" max="3600" step="1" bind:value={windowS} /></label>
      <label>
        单位<select bind:value={unit} aria-label="速率单位">
          <option value="bits">bits/s</option><option value="messages">messages/s</option>
        </select>
      </label>
      <label>时间起 s<input type="number" min="0" step="1" placeholder="数据起点" bind:value={timeStart} /></label>
      <label>时间止 s<input type="number" min="0" step="1" placeholder="数据终点" bind:value={timeEnd} /></label>
      <label>最小频率 Hz<input type="number" min="0" step="0.1" placeholder="0" bind:value={minHz} /></label>
      <label class="chk"><input type="checkbox" bind:checked={includeSeries} />含曲线</label>
      <button class="btn primary" onclick={start} disabled={running}>
        {running ? '统计中…' : '运行统计'}
      </button>
      <button class="btn" onclick={resetParams} disabled={running}>重置</button>
      {#if job?.status === 'done'}<span class="ok">完成 · {job.elapsedMs} ms</span>{/if}
      {#if note}<span class="note">{note}</span>{/if}
    </div>

    {#if running}
      <div class="runline">
        <span class="stage">分析中：{job?.stage ?? '已排队'} · {(job?.pct ?? 0).toFixed(0)}%</span>
        <div class="prog"><div class="pfill" style="width:{Math.max(2, job?.pct ?? 0)}%"></div></div>
      </div>
    {/if}

    {#if job?.status === 'error'}
      <div class="errbox">分析失败：{job.error || '未知错误'} <span class="dim">({job.code || 'error'})</span></div>
    {/if}

    {#if data}
      <div class="summary">
        <span><b>日志</b> {logPath}</span>
        <span><b>窗口</b> {fmtNum(data.params.window_s, 1)} s</span>
        <span><b>单位</b> {unitText}</span>
        {#if data.params.min_hz > 0}<span><b>最小频率</b> ≥ {fmtNum(data.params.min_hz, 2)} Hz</span>{/if}
        {#if data.summary.windowed}<span><b>分析时间窗</b> 已启用</span>{/if}
        <span><b>耗时</b> {job?.elapsedMs ?? 0} ms</span>
      </div>

      {#if data.warnings?.length}
        <div class="warnbox">
          {#each data.warnings as w, i (i)}<div>· {w}</div>{/each}
        </div>
      {/if}

      <div class="cards">
        <div class="card">
          <span class="cl">分析区间</span>
          <span class="cv">
            {fmtNum(data.summary.window_start_s, 2)}–{fmtNum(data.summary.window_end_s, 2)} <i>s</i>
          </span>
          <span class="cs">
            时长 {fmtNum(data.summary.duration_s, 3)} s · {data.summary.windowed ? '时间窗内' : '全量日志'}
          </span>
        </div>
        <div class="card">
          <span class="cl">记录总数</span>
          <span class="cv">{fmtInt(data.summary.total_messages)} <i>条</i></span>
          <span class="cs">
            数据 {fmtInt(data.summary.records_in_window)} · FMT {fmtInt(data.summary.fmt_records)}
          </span>
        </div>
        <div class="card">
          <span class="cl">总流量</span>
          <span class="cv">{fmtBytesShort(data.summary.total_bytes)}</span>
          <span class="cs">
            {fmtInt(data.summary.total_bytes)} B · {fmtInt(data.summary.total_bits)} bits · 共 {fmtInt(
              data.summary.data_records
            )} 条数据记录
          </span>
        </div>
        <div class="card">
          <span class="cl">消息流</span>
          <span class="cv">{fmtInt(data.summary.row_count)} <i>行</i></span>
          <span class="cs">
            速率曲线 {fmtInt(data.summary.rate_message_count)} 条 · 最小频率隐藏 {fmtInt(
              data.summary.excluded_by_min_hz
            )} 行
          </span>
        </div>
      </div>

      <div class="acts export">
        <button class="btn" onclick={() => void copyJson()}>复制 JSON</button>
        <button class="btn" onclick={downloadJson}>下载 JSON</button>
        <button class="btn" onclick={() => void copyCsv()}>复制 rows CSV</button>
        <button class="btn" onclick={downloadCsv}>下载 rows.csv</button>
        {#if expNote}<span class="ok small">{expNote}</span>{/if}
      </div>

      <div class="panel">
        <div class="phrow">
          <span class="ph">
            总流量速率（{fmtNum(data.params.window_s, 1)} s 窗 · {unitText} · 分箱中心为绝对日志时间）
          </span>
          {#if rate}
            <span class="dim small">
              {rate.messages.length} 条消息序列 · 每序列 ≤ {rate.max_points} 点{rate.total?.decimated
                ? ' · 已抽稀'
                : ''}
            </span>
          {/if}
        </div>
        {#if rate && rate.total && totalSeries.length > 0}
          <AnalysisChart title="" xLabel="时间 s" yLabel={unitText} series={totalSeries} height={200} />
          {#if rate.total.decimated}
            <div class="dim small">
              原始分箱 {fmtInt(rate.total.raw_bins)} 个，超过 {rate.max_points} 点，已等距抽稀（保留首末点）。
            </div>
          {/if}
        {:else if !data.params.include_series}
          <div class="dim small">本次未计算时间序列（“含曲线”未勾选）；勾选后重新运行可查看总速率与分消息速率。</div>
        {:else}
          <div class="dim small">没有可用的 TimeUS 消息流，未生成总速率曲线（详见上方提示）。</div>
        {/if}
      </div>

      {#if rate && rate.messages.length > 0}
        <div class="panel">
          <div class="phrow">
            <span class="ph">单条消息速率（点击下方表格行切换）</span>
            <label class="sel">
              消息
              <select
                value={activeName}
                onchange={(e) => (selectedName = e.currentTarget.value)}
                aria-label="选择速率曲线消息"
              >
                {#each rate.messages as m (m.name)}<option value={m.name}>{m.name}</option>{/each}
              </select>
            </label>
          </div>
          {#if activeSeries}
            <AnalysisChart title="" xLabel="时间 s" yLabel={unitText} series={msgSeries} height={165} />
            <div class="dim small">
              {activeSeries.name}：平均 {fmtHz(rowMap.get(activeSeries.name)?.hz)} Hz · 峰值
              {fmtBps(Math.max(...activeSeries.values))}
              {unitText} · 原始分箱 {fmtInt(activeSeries.raw_bins)}
              {activeSeries.decimated ? '（已等距抽稀至 ' + rate.max_points + ' 点）' : '（未抽稀）'}
            </div>
          {:else}
            <div class="dim small">该消息没有可绘制的速率序列。</div>
          {/if}
        </div>
      {/if}

      <div class="panel">
        <div class="phrow">
          <span class="ph">
            流量构成（{data.composition.unit === 'messages' ? 'messages 条数' : 'bits 比特'} · 共 {fmtInt(
              data.composition.items.length
            )} 项{zeroCompCount > 0 ? '，其中 ' + zeroCompCount + ' 项为 0' : ''} · 合计 {fmtCompValue(
              data.composition.total
            )}）
          </span>
          {#if compSorted.length > COMP_TOP}
            <button class="btn tiny" onclick={() => (showAllComp = !showAllComp)}>
              {showAllComp ? '仅显示前 ' + COMP_TOP : '展开全部 ' + compSorted.length + ' 项'}
            </button>
          {/if}
        </div>
        {#if compShown.length === 0}
          <div class="dim small">没有流量数据。</div>
        {:else}
          <div class="comp">
            {#each compShown as it (it.name)}
              <div
                class="crow"
                class:sel={rateNameSet.has(it.name) && it.name === activeName}
                title={it.name + '：' + fmtCompValue(it.value) + '（' + it.pct.toFixed(3) + '%）'}
              >
                <span class="cname mono">{it.name}</span>
                <span class="ctrack">
                  <span class="cfill" style="width:{Math.max(2, compMaxPct > 0 ? (it.pct / compMaxPct) * 100 : 0)}%"
                  ></span>
                </span>
                <span class="cval">{fmtCompValue(it.value)}</span>
                <span class="cpct">{it.pct.toFixed(2)}%</span>
              </div>
            {/each}
            {#if compRest}
              <div class="crow rest" title={'其余 ' + compRest.count + ' 项合计 ' + compRest.pct.toFixed(2) + '%'}>
                <span class="cname">其余 {compRest.count} 项</span>
                <span class="ctrack"><span class="cfill rest"></span></span>
                <span class="cval">{fmtCompValue(compRest.value)}</span>
                <span class="cpct">{compRest.pct.toFixed(2)}%</span>
              </div>
            {/if}
          </div>
          <div class="dim small">
            构成按占比降序；条/比特均为分析区间内总量，不受最小频率过滤影响。条形长度按当前可见项中的最大占比归一，右侧百分比为真实占比。
          </div>
        {/if}
      </div>

      <div class="panel">
        <div class="phrow">
          <span class="ph">各消息流明细（按消息名汇总；含 FMT 定义行）</span>
          <span class="tbltools">
            <input type="search" placeholder="筛选消息名…" bind:value={nameFilter} aria-label="筛选消息名" />
            <span class="dim small">
              显示 {rowsView.length} / {data.rows.length} 行{data.summary.excluded_by_min_hz > 0
                ? ' · 最小频率已隐藏 ' + data.summary.excluded_by_min_hz + ' 行'
                : ''}
            </span>
          </span>
        </div>
        <div class="tblwrap">
          <table class="tbl">
            <thead>
              <tr>
                <th><button class="thbtn" onclick={() => sortBy('name')}>消息{arrow('name')}</button></th>
                <th class="num">
                  <button class="thbtn num" onclick={() => sortBy('count')}>条数{arrow('count')}</button>
                </th>
                <th class="num">
                  <button class="thbtn num" onclick={() => sortBy('msg_size')}>单条 B{arrow('msg_size')}</button>
                </th>
                <th class="num">
                  <button class="thbtn num" onclick={() => sortBy('total_bytes')}>总字节{arrow('total_bytes')}</button>
                </th>
                <th class="num">
                  <button class="thbtn num" onclick={() => sortBy('hz')}>平均 Hz{arrow('hz')}</button>
                </th>
                <th class="num">
                  <button class="thbtn num" onclick={() => sortBy('bytes_per_s')}>B/s{arrow('bytes_per_s')}</button>
                </th>
                <th class="num">
                  <button class="thbtn num" onclick={() => sortBy('share_bytes_pct')}>
                    字节占比{arrow('share_bytes_pct')}
                  </button>
                </th>
                <th class="num">
                  <button class="thbtn num" onclick={() => sortBy('share_count_pct')}>
                    条数占比{arrow('share_count_pct')}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              {#each rowsView as r (r.name)}
                <tr
                  class:sel={activeSeries !== null && r.name === activeName}
                  class:fmt={r.is_fmt}
                  class:clickable={rateNameSet.has(r.name)}
                  onclick={() => pickRow(r)}
                  title={rateNameSet.has(r.name)
                    ? '点击查看 ' + r.name + ' 的速率曲线'
                    : r.rate_eligible
                      ? r.name + '：当前分析区间内无速率序列'
                      : r.name + '：无 TimeUS 字段，仅计入表格与构成'}
                >
                  <td class="mono nm">
                    {r.name}{#if r.is_fmt}<span class="tag">FMT</span>{/if}{#if rateNameSet.has(r.name)}<span
                        class="tag curve"
                      >
                        曲线
                      </span>{/if}
                  </td>
                  <td class="num">{fmtInt(r.count)}</td>
                  <td class="num">{fmtInt(r.msg_size)}</td>
                  <td class="num">{fmtInt(r.total_bytes)}</td>
                  <td class="num">{fmtHz(r.hz)}</td>
                  <td class="num">{fmtBps(r.bytes_per_s)}</td>
                  <td class="num">{fmtNum(r.share_bytes_pct, 2)}%</td>
                  <td class="num">{fmtNum(r.share_count_pct, 2)}%</td>
                </tr>
              {:else}
                <tr><td colspan="8" class="dim">没有匹配的消息（可清空筛选或调整最小频率后重新运行）。</td></tr>
              {/each}
            </tbody>
          </table>
        </div>
        <div class="dim small">
          口径：条数/字节为分析区间内记录汇总；平均 Hz = 条数 ÷ 区间时长，B/s = 总字节 ÷
          区间时长；字节占比按总字节，条数占比按总条数。 仅列名含 <span class="mono">TimeUS</span> 的消息进入速率曲线；含其他时间字段（如
          TimeMS）或无时间戳的消息仍计入表格与构成。 表格可点击表头排序；时间窗模式下 FMT 与无时间戳记录不计入（见上方提示）。
        </div>
      </div>
    {:else if !running && job?.status !== 'error'}
      <div class="hint">
        点击「运行统计」：读取当前日志的 FMT
        定义与数据记录，按消息名统计条数、平均频率（Hz）、带宽（B/s）与总量占比，并按窗口生成总速率 / 单消息速率曲线。
        默认窗宽 10 s、单位 bits/s。可设置时间窗（秒，绝对日志时间）与最小频率过滤；日志需包含 FMT
        定义与带时间戳的消息（速率曲线要求列名含 TimeUS）。
      </div>
    {/if}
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
    gap: 3px;
    cursor: pointer;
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
  .bar input[type='checkbox'] {
    accent-color: #4aa3ff;
    margin: 0;
  }
  .bar select,
  .sel select,
  .tbltools input {
    font: inherit;
    font-size: 11px;
    color: #dbe2ee;
    background: #070d13;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 4px;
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
  .btn.tiny {
    font-size: 10px;
    padding: 1px 6px;
  }
  .runline {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 2px 2px;
  }
  .stage {
    color: #8ea4b5;
  }
  .prog {
    flex: 1 1 auto;
    max-width: 260px;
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
  .cards {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .card {
    flex: 1 1 170px;
    min-width: 150px;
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
  .cs {
    color: #5d7486;
    font-size: 9.5px;
    line-height: 1.5;
  }
  .acts {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 5px;
  }
  .panel {
    min-width: 0;
    padding: 6px 8px;
    background: #0a1219;
    border: 1px solid #14222d;
    border-radius: 4px;
  }
  .phrow {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 3px 8px;
    margin-bottom: 4px;
  }
  .ph {
    color: #8ea4b5;
    font-size: 10.5px;
    line-height: 1.5;
  }
  .sel {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: #8ea4b5;
    font-size: 10.5px;
    white-space: nowrap;
  }
  .comp {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .crow {
    display: grid;
    grid-template-columns: 96px minmax(40px, 1fr) 104px 58px;
    align-items: center;
    gap: 6px;
    padding: 1px 3px;
    border-radius: 3px;
    line-height: 1.6;
  }
  .crow.sel {
    background: #0d1c29;
  }
  .crow.rest {
    color: #8ea4b5;
  }
  .cname {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: #c9d5e1;
  }
  .crow.sel .cname {
    color: #9fd0ff;
  }
  .ctrack {
    height: 7px;
    background: #070d13;
    border: 1px solid #14222d;
    border-radius: 3px;
    overflow: hidden;
  }
  .cfill {
    display: block;
    height: 100%;
    min-width: 2px;
    background: #4aa3ff;
  }
  .cfill.rest {
    width: 100%;
    background: #2c4a60;
  }
  .cval {
    text-align: right;
    color: #9db1c2;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .cpct {
    text-align: right;
    color: #8ea4b5;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .tbltools {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 6px;
  }
  .tbltools input {
    width: 130px;
  }
  .tblwrap {
    max-height: 310px;
    overflow: auto;
    border: 1px solid #101a24;
    border-radius: 3px;
  }
  .tbl {
    width: 100%;
    border-collapse: collapse;
    font-size: 10.5px;
  }
  .tbl th {
    position: sticky;
    top: 0;
    z-index: 1;
    text-align: left;
    color: #5d7486;
    font-weight: 400;
    padding: 2px 6px 2px 5px;
    background: #0a1219;
    border-bottom: 1px solid #1b2a36;
    white-space: nowrap;
  }
  .tbl th .thbtn {
    font: inherit;
    color: inherit;
    background: none;
    border: none;
    padding: 0;
    cursor: pointer;
    white-space: nowrap;
  }
  .tbl th .thbtn:hover {
    color: #b8c7d6;
  }
  .tbl th .thbtn.num {
    text-align: right;
  }
  .tbl td {
    padding: 2px 6px 2px 5px;
    border-bottom: 1px solid #0f1c27;
    color: #9db1c2;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .tbl td.num,
  .tbl th.num {
    text-align: right;
  }
  .tbl .mono {
    font-family: ui-monospace, Consolas, monospace;
    color: #b8c7d6;
  }
  .tbl .nm {
    color: #dbe2ee;
  }
  .tbl tr.clickable {
    cursor: pointer;
  }
  .tbl tbody tr:hover {
    background: #0d1822;
  }
  .tbl tr.sel {
    background: #0d1c29;
  }
  .tbl tr.sel td {
    color: #c9d5e1;
  }
  .tbl tr.sel .mono {
    color: #9fd0ff;
  }
  .tbl tr.fmt td {
    color: #6d8294;
  }
  .tag {
    display: inline-block;
    margin-left: 4px;
    font-size: 8.5px;
    line-height: 1.5;
    color: #9c8253;
    background: #1a1307;
    border: 1px solid #38290f;
    border-radius: 3px;
    padding: 0 3px;
    vertical-align: 1px;
  }
  .tag.curve {
    color: #6fa8d8;
    background: #0e1d2b;
    border-color: #1e3a52;
  }
  @media (max-width: 600px) {
    .crow {
      grid-template-columns: 72px minmax(30px, 1fr) 86px 50px;
      gap: 4px;
    }
    .tblwrap {
      max-height: 250px;
    }
  }
</style>

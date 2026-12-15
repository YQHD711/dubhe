<script lang="ts">
  /** HardwareReport 原生视图：硬件/固件概览、参数集导出、传感器偏移、内嵌文件/任务。 */
  import { onDestroy } from 'svelte';
  import { analysisState, runAnalysis, cancelAnalysis } from '../../analysisFeed.svelte.ts';
  import { copyText, downloadText } from './analysisExport';

  let { logPath, logKind }: { logPath: string; logKind: string } = $props();
  let note = $state('');
  let paramSet = $state('all');
  let loadingFile = $state(false);
  let fileInput: HTMLInputElement | undefined = $state();

  interface HWData {
    input?: { kind?: string };
    hardware?: {
      flight_controller?: string;
      board_id?: number;
      board_name?: string;
      vehicle?: string;
      vehicle_key?: string;
      param_count?: number;
      inertial_sensors?: Record<string, unknown>[];
      compasses?: Record<string, unknown>[];
      barometers?: Record<string, unknown>[];
      gps?: Record<string, unknown>[];
      outputs?: { servo_count?: number } | null;
      can_devices?: Record<string, unknown>[];
      frame?: { name?: string; value?: string | number; label?: string }[];
    };
    firmware?: {
      fw_string?: string | null;
      os_string?: string | null;
      fw_hash?: string | null;
      version_check?: string;
    };
    parameter_sets?: Record<string, { count?: number; text?: string; available?: boolean; note?: string }>;
    param_changes?: { name?: string; changes?: { time_s?: number; value?: number }[] }[];
    sensor_offsets?: {
      has_plot?: boolean;
      max_offset?: number;
      sensors?: { name?: string; kind?: string; x?: number; y?: number; z?: number }[];
    };
    waypoints?: {
      missions?: { name?: string; command_total?: number; item_count?: number; items?: unknown[] }[];
      fences?: unknown[];
      rally?: unknown[];
    } | null;
    files?: { name?: string; size?: number; encoding?: string; content_omitted?: boolean }[] | null;
    log_stats?: { duration_s?: number; start_time_utc?: string; records?: number } | null;
    warnings?: string[];
  }
  const job = $derived(
    analysisState.current['hardware_report'] ? analysisState.jobs[analysisState.current['hardware_report']] : undefined
  );
  const data = $derived(job && job.status === 'done' ? (job.result as unknown as HWData) : null);
  const canRun = $derived(logKind === 'dataflash' && logPath !== '');
  const hw = $derived(data?.hardware ?? null);
  const sets = $derived(data?.parameter_sets ?? {});
  const setNames: { id: string; label: string }[] = [
    { id: 'all', label: '全部参数' },
    { id: 'changed', label: '仅变更' },
    { id: 'minimal', label: '最小集（去校准）' }
  ];
  const currentSet = $derived(sets[paramSet] ?? null);
  const warnings = $derived([
    ...(data?.warnings ?? []),
    ...(data?.firmware?.version_check === 'offline' ? ['GitHub 版本核对未启用（离线）：只显示日志固件版本/哈希'] : [])
  ]);

  onDestroy(() => cancelAnalysis('hardware_report'));
  function start(): void {
    note = '';
    runAnalysis('hardware_report', {});
  }
  async function onPick(ev: Event): Promise<void> {
    const file = (ev.currentTarget as HTMLInputElement).files?.[0];
    if (!file) return;
    note = '';
    loadingFile = true;
    try {
      const text = await file.text();
      runAnalysis('hardware_report', { param_text: text });
    } catch (e) {
      note = '读取文件失败：' + (e instanceof Error ? e.message : String(e));
    } finally {
      loadingFile = false;
      if (fileInput) fileInput.value = '';
    }
  }
  async function copySet(): Promise<void> {
    if (!currentSet?.text) return;
    note = (await copyText(currentSet.text)) ? `已复制${paramSet} 参数集` : '复制失败：剪贴板不可用';
  }
  /** 参考 JSON 里 device 是对象（{name,type,bus_type,...}），个别字段是字符串/数字；显示成短文本。 */
  function devName(v: unknown): string {
    if (v === null || v === undefined) return '?';
    if (typeof v === 'string' || typeof v === 'number') return String(v);
    if (typeof v === 'object') {
      const o = v as Record<string, unknown>;
      const parts = [o.name, o.type, o.devtype, o.sensor_id, o.bus_type, o.bus].filter(
        (x) => typeof x === 'string' || typeof x === 'number'
      );
      return parts.length > 0 ? parts.map(String).join(' / ') : 'device';
    }
    return String(v);
  }

  function dlSet(): void {
    if (currentSet?.text) downloadText(`hardware_${paramSet}.param`, currentSet.text);
  }
</script>

<div class="hv">
  <div class="bar">
    <button class="btn primary" onclick={start} disabled={!canRun || job?.status === 'running'}>
      {job?.status === 'running' ? '生成中…' : '生成硬件报告'}
    </button>
    <span class="dim">来源：{data?.input?.kind === 'param' ? '参数文件' : logPath || '未打开日志'}</span>
    <span class="grow"></span>
    <input bind:this={fileInput} type="file" accept=".param,.parm,.txt" style="display:none" onchange={onPick} />
    <button class="btn" onclick={() => fileInput?.click()} disabled={loadingFile || job?.status === 'running'}>
      从 .param 文件生成…
    </button>
    {#if job?.status === 'done'}<span class="ok">完成 · {job.elapsedMs} ms</span>{/if}
    {#if note}<span class="note">{note}</span>{/if}
  </div>
  {#if !canRun && !data}<div class="hint">
      先在「文件」页打开一份 ArduPilot .bin 日志，或点“从 .param 文件生成…”。
    </div>{/if}
  {#if job?.status === 'running'}<div class="hint">生成中：{job.stage} · {job.pct.toFixed(0)}%</div>{/if}
  {#if job?.status === 'error'}<div class="errbox">
      生成失败：{job.error} <span class="dim">({job.code})</span>
    </div>{/if}
  {#if data}
    {#if warnings.length}<div class="warnbox">
        {#each warnings as w, i (i)}<div>· {w}</div>{/each}
      </div>{/if}
    {#if hw}
      <div class="cards">
        <div class="card">
          <span class="cl">飞控 / 板卡</span><span class="cv">{hw.flight_controller ?? '—'}</span><span class="cs">
            {hw.board_name ?? (hw.board_id !== undefined ? `board ${hw.board_id}` : '')}
          </span>
        </div>
        <div class="card">
          <span class="cl">机型</span><span class="cv">{hw.vehicle ?? '—'}</span><span class="cs">
            {hw.vehicle_key ?? ''}
          </span>
        </div>
        <div class="card">
          <span class="cl">固件</span><span class="cv smallcv">{data.firmware?.fw_string ?? '—'}</span><span class="cs">
            {data.firmware?.fw_hash ?? ''}
          </span>
        </div>
        <div class="card">
          <span class="cl">传感器 / 参数</span><span class="cv">
            {hw.inertial_sensors?.length ?? 0} IMU · {hw.compasses?.length ?? 0} 罗盘
          </span><span class="cs">{hw.param_count ?? '—'} 参数 · {hw.outputs?.servo_count ?? '—'} 路输出</span>
        </div>
        <div class="card">
          <span class="cl">日志</span><span class="cv">
            {data.log_stats?.duration_s?.toFixed(1) ?? '—'} <i>s</i>
          </span><span class="cs">{data.log_stats?.start_time_utc ?? ''}</span>
        </div>
      </div>
    {/if}
    {#if hw?.inertial_sensors?.length || hw?.compasses?.length || hw?.gps?.length || hw?.barometers?.length}
      <div class="panel">
        <div class="ph">识别到的传感器（详情见导出 / JSON）</div>
        <div class="dim small">
          {#if hw.inertial_sensors?.length}IMU：{hw.inertial_sensors
              .map((s) => `${devName(s.gyro_device ?? s.gyro_id)} / ${devName(s.acc_device ?? s.acc_id)}`)
              .join('；')}
          {/if}
          {#if hw.compasses?.length}<br />罗盘：{hw.compasses
              .map((c) => `${devName(c.device ?? c.id)}（${c.external ? '外置' : '内置'}）`)
              .join('；')}
          {/if}
          {#if hw.gps?.length}<br />GPS：{hw.gps
              .map(
                (g) =>
                  `${String(g.type_name ?? g.type ?? '?')}${g.node_id !== undefined ? ' node ' + String(g.node_id) : ''}`
              )
              .join('；')}
          {/if}
          {#if hw.barometers?.length}<br />气压计：{hw.barometers.map((b) => devName(b.device ?? b.id)).join('；')}
          {/if}
        </div>
      </div>
    {/if}
    {#if sets.all || sets.changed || sets.minimal}
      <div class="panel">
        <div class="ptabs">
          {#each setNames as n (n.id)}<button
              class="ptab"
              class:on={paramSet === n.id}
              onclick={() => (paramSet = n.id)}
            >
              {n.label}（{sets[n.id]?.count ?? '—'}）
            </button>{/each}
        </div>
        {#if currentSet?.available === false}
          <div class="hint">{currentSet?.note ?? '该参数集不可用'}</div>
        {:else}
          <pre class="raw">{currentSet?.text ?? '（空）'}</pre>
          <div class="acts">
            <button class="btn" onclick={() => void copySet()} disabled={!currentSet?.text}>复制</button>
            <button class="btn" onclick={dlSet} disabled={!currentSet?.text}>下载 .param</button>
            <span class="dim small">共 {currentSet?.count ?? 0} 项；文本与 WebTools 导出逐字节等价</span>
          </div>
        {/if}
      </div>
    {/if}
    {#if data.sensor_offsets?.has_plot && data.sensor_offsets.sensors?.length}
      <div class="panel">
        <div class="ph">
          传感器位置偏移（CG 为原点，最大偏移 {data.sensor_offsets.max_offset?.toFixed(3) ?? '—'} m）
        </div>
        <table class="tbl">
          <thead><tr><th>传感器</th><th>类型</th><th>X</th><th>Y</th><th>Z</th></tr></thead><tbody>
            {#each data.sensor_offsets.sensors as s, i (i)}<tr>
                <td>{s.name ?? '—'}</td><td>{s.kind ?? ''}</td><td>{s.x?.toFixed(3) ?? '—'}</td><td>
                  {s.y?.toFixed(3) ?? '—'}
                </td><td>{s.z?.toFixed(3) ?? '—'}</td>
              </tr>{/each}
          </tbody>
        </table>
      </div>
    {/if}
    {#if data.waypoints?.missions?.length || data.files?.length}
      <div class="panel">
        <div class="ph">任务 / 日志内嵌文件</div>
        <div class="dim small">
          {#if data.waypoints?.missions?.length}任务：{data.waypoints.missions
              .map((m) => `${m.name ?? '?'}（${m.item_count ?? m.items?.length ?? 0} 项）`)
              .join('；')}{/if}
          {#if data.files?.length}<br />内嵌文件：{data.files
              .map((f) => `${f.name ?? '?'}（${f.size ?? 0} B${f.encoding === 'omitted' ? '，未展开' : ''}）`)
              .join('；')}{/if}
        </div>
      </div>
    {/if}
    {#if data.param_changes?.length}
      <div class="panel">
        <div class="ph">日志中的参数变化（{data.param_changes.length} 项）</div>
        <div class="dim small">
          {data.param_changes
            .slice(0, 30)
            .map((p) => `${p.name}（${p.changes?.length ?? 0} 次）`)
            .join('；')}{data.param_changes.length > 30 ? ' …' : ''}
        </div>
      </div>
    {/if}
  {:else if job?.status !== 'running' && job?.status !== 'error'}
    <div class="hint">
      点「生成硬件报告」：从当前日志识别飞控/板卡/固件/传感器，导出全部、变更、最小参数集，并查看传感器偏移、任务与内嵌文件。
    </div>
  {/if}
</div>

<style>
  .hv {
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
  .grow {
    flex: 1;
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
    line-height: 1.65;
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
  .cards {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .card {
    flex: 1 1 150px;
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
  .cv.smallcv {
    font-size: 11px;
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
    word-break: break-all;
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
  .ptabs {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-bottom: 4px;
  }
  .ptab {
    font: inherit;
    font-size: 11px;
    color: #9db1c2;
    background: #071018;
    border: 1px solid #1b2a36;
    border-radius: 4px;
    padding: 3px 8px;
    cursor: pointer;
  }
  .ptab.on {
    color: #06090d;
    background: #4aa3ff;
    border-color: #4aa3ff;
  }
  .raw {
    margin: 0;
    max-height: 170px;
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

<script lang="ts">
  /** LogFinder 原生视图：按飞控硬件 ID 分组日志、参数变化追踪（扫描 RGCS 日志目录）。 */
  import { onDestroy } from 'svelte';
  import { analysisState, runAnalysis, cancelAnalysis } from '../../analysisFeed.svelte.ts';

  let { logPath, logKind }: { logPath: string; logKind: string } = $props();
  let note = $state('');
  let includeParams = $state(true);
  let recursive = $state(true);
  let expanded = $state<Record<string, boolean>>({});

  interface LFLog {
    name?: string;
    rel_path?: string;
    size?: number;
    firmware?: string;
    param_count?: number;
    params_changed?: number | null;
    flight_time_s?: number | null;
    distance_traveled_m?: number | null;
    start_time_utc?: string;
    crash_dump?: boolean;
    watchdog?: boolean;
  }
  interface LFChange {
    name?: string;
    kind?: string;
    from?: unknown;
    to?: unknown;
    values?: { log?: string; value?: unknown }[];
  }
  interface LFGroup {
    hardware_id?: string;
    board_name?: string;
    firmware?: string;
    flight_controller?: string;
    log_count?: number;
    logs?: LFLog[];
    param_changes?: LFChange[];
    total_param_diff?: { added?: number; missing?: number; changed?: number } | null;
  }
  interface LFData {
    directory?: string;
    groups?: LFGroup[];
    other_files?: { name?: string; rel_path?: string; size?: number }[];
    summary?: { logs_found?: number; logs_parsed?: number; groups?: number; other_files?: number };
    warnings?: string[];
  }
  const job = $derived(
    analysisState.current['log_finder'] ? analysisState.jobs[analysisState.current['log_finder']] : undefined
  );
  const data = $derived(job && job.status === 'done' ? (job.result as unknown as LFData) : null);
  const groups = $derived(data?.groups ?? []);

  onDestroy(() => cancelAnalysis('log_finder'));
  function start(): void {
    note = '';
    runAnalysis('log_finder', { include_params: includeParams, recursive });
  }
  function fmtSize(n: number | undefined): string {
    if (n === undefined) return '—';
    return n >= 1048576 ? (n / 1048576).toFixed(2) + ' MB' : (n / 1024).toFixed(0) + ' KB';
  }
  function toggle(id: string): void {
    expanded = { ...expanded, [id]: !expanded[id] };
  }
  const show = (id: string) => expanded[id] === true;
</script>

<div class="lv">
  <div class="bar">
    <button class="btn primary" onclick={start} disabled={job?.status === 'running'}>
      {job?.status === 'running' ? '扫描中…' : data ? '重新扫描日志目录' : '扫描日志目录'}
    </button>
    <label class="chk"><input type="checkbox" bind:checked={recursive} />含子目录</label>
    <label class="chk"><input type="checkbox" bind:checked={includeParams} />记录参数</label>
    {#if job?.status === 'done'}<span class="ok">完成 · {job.elapsedMs} ms</span>{/if}
    {#if data?.summary}<span class="dim">
        {data.summary.logs_found ?? 0} 个日志 · {data.summary.groups ?? 0} 组 · {data.summary.logs_parsed ?? 0} 份解析
      </span>{/if}
    {#if note}<span class="note">{note}</span>{/if}
  </div>
  {#if job?.status === 'running'}<div class="hint">扫描日志目录：{job.stage} · {job.pct.toFixed(0)}%</div>{/if}
  {#if job?.status === 'error'}<div class="errbox">
      扫描失败：{job.error} <span class="dim">({job.code})</span>
    </div>{/if}
  {#if data}
    {#if data.warnings?.length}<div class="warnbox">
        {#each data.warnings.slice(0, 12) as w, i (i)}<div>· {w}</div>{/each}
      </div>{/if}
    {#if groups.length === 0}<div class="hint">日志目录里没有可解析的 DataFlash .bin（或目录为空）。</div>{/if}
    {#each groups as g (g.hardware_id ?? '')}
      {@const id = g.hardware_id ?? ''}
      <div class="panel group">
        <div class="ghead">
          <div><b>{g.board_name ?? g.hardware_id ?? '未知硬件'}</b><span class="dim"> {id}</span></div>
          <div class="dim small">
            {g.firmware ?? g.flight_controller ?? ''} · {g.log_count ?? g.logs?.length ?? 0} 份日志
          </div>
        </div>
        <table class="tbl">
          <thead><tr><th>文件</th><th>大小</th><th>飞行 s</th><th>里程 m</th><th>参数变化</th><th>固件</th></tr></thead>
          <tbody>
            {#each g.logs ?? [] as l (l.rel_path ?? l.name ?? '')}
              <tr>
                <td class="mono">
                  {l.name ?? '—'}{#if l.crash_dump}
                    <span class="badge">crash_dump</span>{/if}{#if l.watchdog}
                    <span class="badge">watchdog</span>{/if}
                </td>
                <td>{fmtSize(l.size)}</td><td>{l.flight_time_s?.toFixed(0) ?? '—'}</td><td>
                  {l.distance_traveled_m?.toFixed(1) ?? '—'}
                </td>
                <td>{l.params_changed ?? '—'}</td><td class="dim">{l.firmware ?? ''}</td>
              </tr>
            {/each}
          </tbody>
        </table>
        {#if g.param_changes?.length}
          <div class="chghead">
            <button class="btn" onclick={() => toggle(id)}>
              {show(id) ? '收起' : '展开'}参数变化（{g.param_changes.length} 项）
            </button>
            {#if g.total_param_diff}<span class="dim small">
                相邻日志差异：新增 {g.total_param_diff.added ?? 0} · 缺失 {g.total_param_diff.missing ?? 0} · 变更 {g
                  .total_param_diff.changed ?? 0}
              </span>{/if}
          </div>
          {#if show(id)}
            <table class="tbl">
              <thead><tr><th>参数</th><th>类型</th><th>从</th><th>到</th></tr></thead>
              <tbody>
                {#each g.param_changes as p (p.name ?? '')}
                  <tr>
                    <td class="mono">{p.name ?? '—'}</td><td>{p.kind ?? ''}</td><td>{p.from ?? '—'}</td><td>
                      {p.to ?? '—'}
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          {/if}
        {/if}
      </div>
    {/each}
    {#if data.other_files?.length}
      <div class="panel">
        <div class="ph">未解析的其它文件</div>
        <div class="dim small">
          {data.other_files.map((f) => `${f.rel_path ?? f.name ?? '?'}（${fmtSize(f.size)}）`).join('；')}
        </div>
      </div>
    {/if}
  {:else if job?.status !== 'running' && job?.status !== 'error'}
    <div class="hint">
      点「扫描日志目录」：读取 RGCS 日志目录（--log-dir，默认 data/logs）里的 DataFlash .bin，按飞控唯一硬件 ID
      分组排序，比较相邻日志的参数变化（含 7 类预期变化过滤）。非 .bin 文件只列出不解析。 当前打开的日志（{logPath ||
        '未打开'}{logKind ? ' · ' + logKind : ''}）与此扫描无关。
    </div>
  {/if}
</div>

<style>
  .lv {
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
    gap: 5px 10px;
    padding: 6px 8px;
    background: #0a1219;
    border: 1px solid #14222d;
    border-radius: 5px;
  }
  .bar label.chk {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    color: #b8c7d6;
    white-space: nowrap;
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
  .panel {
    min-width: 0;
    padding: 6px 8px;
    background: #0a1219;
    border: 1px solid #14222d;
    border-radius: 4px;
  }
  .ghead {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 3px 10px;
    margin-bottom: 4px;
  }
  .ghead b {
    color: #e6eef7;
    font-size: 12px;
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
  .tbl .mono {
    font-family: ui-monospace, Consolas, monospace;
    color: #b8c7d6;
  }
  .badge {
    font-size: 9px;
    color: #ffb020;
    border: 1px solid #5c451b;
    border-radius: 3px;
    padding: 0 3px;
    margin-left: 3px;
  }
  .chghead {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
    margin-top: 5px;
  }
</style>

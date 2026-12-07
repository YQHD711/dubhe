<script lang="ts">
  /**
   * 日志分析面板（proto/log.md）。
   *
   * 三块：文件列表 → 消息类型列表 → 曲线。曲线绘制在 render/logPlot.ts（独立于实时 Plot 面板）。
   *
   * 注意 truncated_tail：末尾掉电截断是**正常现象**（PITFALLS A8），这里显示成一条中性提示，
   * 不报错、不变红——把它当错误会让人以为日志文件坏了。
   */
  import { onMount } from 'svelte';
  import { createLogPlot, type LogPlotHandle, type LogPlotStats } from '../../render/logPlot';
  import { registerPanelFps } from '../fpsBus';
  import type { PanelProps } from '../registry';
  import { closeLog, defaultFields, formatBytes, logState, openFile, requestList, requestSeries } from '../logFeed';

  let { panelId }: PanelProps = $props();
  let el: HTMLCanvasElement | undefined = $state();
  let plot: LogPlotHandle | null = null;

  let tab = $state<'files' | 'msgs'>('files');
  /**
   * 文件排序。
   *
   * 为什么需要：日志目录跑久了会有几十上百个文件，
   * 默认顺序是后端 `readdir` 的原始顺序（不保证），
   * 找"最近那次飞行"或"最大的那个"都要翻。
   */
  let sortBy = $state<'mtime' | 'size' | 'name'>('mtime');

  /** mtime 是 Unix 秒；显示成 MM-DD HH:MM 就够了（日志不会跨年） */
  function fmtDate(t: number): string {
    if (!Number.isFinite(t) || t <= 0) return '';
    const d = new Date(t * 1000);
    const p2 = (n: number): string => String(n).padStart(2, '0');
    return p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
  }
  let fps = $state(0);
  let drawMs = $state(0);
  let shownPoints = $state(0);
  let split = $state(false);
  let viewRange = $state('');

  // logState 是普通对象：200 ms 镜像一次（低频，不是高频遥测）
  let snap = $state({
    available: false,
    files: logState.files,
    path: '',
    records: 0,
    formats: 0,
    kinds: 0,
    parseMs: 0,
    truncated: false,
    messages: logState.messages,
    msg: '',
    fields: [] as string[],
    loading: false,
    error: '',
    seriesMs: 0,
    downsampled: false,
    seriesCount: 0
  });

  const totalBytes = $derived(snap.files.reduce((s, f) => s + f.size, 0));

  const sortedFiles = $derived.by(() => {
    const arr = [...snap.files];
    if (sortBy === 'mtime') arr.sort((a, b) => b.mtime - a.mtime);
    else if (sortBy === 'size') arr.sort((a, b) => b.size - a.size);
    else arr.sort((a, b) => a.name.localeCompare(b.name));
    return arr;
  });

  function refresh(): void {
    snap = {
      available: logState.available,
      files: logState.files,
      path: logState.path,
      records: logState.records,
      formats: logState.formats,
      kinds: logState.kinds,
      parseMs: logState.parseMs,
      truncated: logState.truncated,
      messages: logState.messages,
      msg: logState.msg,
      fields: logState.fields,
      loading: logState.loading,
      error: logState.error,
      seriesMs: logState.seriesMs,
      downsampled: logState.downsampled,
      seriesCount: logState.series.length
    };
    if (plot !== null) plot.setSeries(logState.series);
    if (logState.path !== '') tab = 'msgs';
  }

  onMount(() => {
    if (el === undefined) return;
    const p = createLogPlot(el);
    plot = p;
    p.start();
    const unregister = registerPanelFps(panelId, () => p.fps);

    const stats: LogPlotStats = {
      fps: 0,
      drawMs: 0,
      series: 0,
      points: 0,
      spanS: 0,
      split: false,
      viewFromS: 0,
      viewToS: 0
    };
    const poll = window.setInterval(() => {
      refresh();
      p.readStats(stats);
      fps = Math.round(stats.fps);
      drawMs = Math.round(stats.drawMs * 100) / 100;
      shownPoints = stats.points;
      split = stats.split;
      viewRange = stats.viewFromS.toFixed(1) + '–' + stats.viewToS.toFixed(1) + ' s';
    }, 200);

    requestList();
    refresh();

    return () => {
      window.clearInterval(poll);
      unregister();
      p.stop();
      plot = null;
    };
  });

  function pickMsg(name: string): void {
    const fields = defaultFields(name);
    requestSeries(name, fields);
    refresh();
  }

  function toggleField(f: string): void {
    if (snap.msg === '') return;
    const next = snap.fields.includes(f) ? snap.fields.filter((x) => x !== f) : [...snap.fields, f];
    if (next.length === 0) return;
    requestSeries(snap.msg, next);
    refresh();
  }
</script>

<div class="lp">
  <div class="bar">
    <button
      class="tb"
      onclick={() => {
        requestList();
        refresh();
      }}
    >
      刷新
    </button>
    {#if snap.path !== ''}
      <button
        class="tb"
        onclick={() => {
          closeLog();
          tab = 'files';
          refresh();
        }}
      >
        关闭
      </button>
      <span class="tag">{snap.path}</span>
      <span class="kv">{snap.records} 记录 · {snap.kinds} 类 · 解析 {snap.parseMs} ms</span>
    {/if}
    <span class="grow"></span>
    <span class="stat">{fps} fps · {drawMs} ms · {shownPoints} 点{snap.downsampled ? '（已抽稀）' : ''}</span>
  </div>

  {#if snap.truncated}
    <div class="note">末尾有掉电截断（truncated_tail）—— 这是日志文件正常的结束方式，不是解析失败。</div>
  {/if}
  {#if snap.error !== ''}
    <div class="note err">{snap.error}</div>
  {:else if !snap.available}
    <div class="note">没有连接：日志通道需要 gcsd 在运行（并且启动时带 --log-dir，默认 data/logs）。</div>
  {/if}

  <div class="body">
    <div class="side">
      <div class="tabs">
        <button class="tab" class:on={tab === 'files'} onclick={() => (tab = 'files')}>文件</button>
        <button class="tab" class:on={tab === 'msgs'} onclick={() => (tab = 'msgs')}>消息</button>
      </div>
      {#if tab === 'files'}
        {#if snap.files.length === 0}
          <div class="empty">日志目录里没有可解析的文件</div>
        {/if}
        <div class="sortbar">
          <span class="dim">共 {snap.files.length} 个 · {formatBytes(totalBytes)}</span>
          <span class="grow"></span>
          <button class="tb" class:on={sortBy === 'mtime'} onclick={() => (sortBy = 'mtime')}>按时间</button>
          <button class="tb" class:on={sortBy === 'size'} onclick={() => (sortBy = 'size')}>按大小</button>
          <button class="tb" class:on={sortBy === 'name'} onclick={() => (sortBy = 'name')}>按名字</button>
        </div>
        {#each sortedFiles as f (f.name)}
          <button
            class="item"
            class:on={snap.path === f.name}
            onclick={() => {
              openFile(f.name);
              refresh();
            }}
          >
            <span class="nm">{f.name}</span>
            <span class="meta">{fmtDate(f.mtime)}</span>
            <span class="sub">{formatBytes(f.size)}</span>
          </button>
        {/each}
      {:else}
        {#if snap.messages.length === 0}
          <div class="empty">先打开一个日志文件</div>
        {/if}
        {#each snap.messages as m (m.name)}
          <button class="item" class:on={snap.msg === m.name} onclick={() => pickMsg(m.name)}>
            <span class="nm">{m.name}</span>
            <span class="sub">{m.count}</span>
          </button>
        {/each}
      {/if}
    </div>

    <div class="main">
      <div class="cw"><canvas bind:this={el}></canvas></div>
      {#if snap.msg !== ''}
        <div class="fields">
          <span class="flabel">{snap.msg} 字段：</span>
          {#each snap.messages.find((m) => m.name === snap.msg)?.fields ?? [] as f (f)}
            <button class="chip" class:on={snap.fields.includes(f)} onclick={() => toggleField(f)}>{f}</button>
          {/each}
          <span class="grow"></span>
          {#if split}<span class="split">量纲差距大 · 已分左右轴</span>{/if}
          <span class="dim">{viewRange}</span>
        </div>
      {/if}
    </div>
  </div>
</div>

<style>
  .lp {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    font-size: 11px;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 3px 6px;
    border-bottom: 1px solid #101a24;
    flex: 0 0 auto;
    flex-wrap: wrap;
  }
  .tb {
    font: inherit;
    font-size: 10px;
    color: #8ea4b5;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 8px;
    cursor: pointer;
  }
  .tag {
    color: #4aa3ff;
    font-size: 10px;
  }
  .kv {
    color: #5d7486;
    font-size: 10px;
  }
  .grow {
    flex: 1 1 auto;
  }
  .stat {
    color: #35d07f;
    font-size: 10px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .note {
    padding: 2px 8px;
    font-size: 10px;
    color: #ffb020;
    background: #1a1205;
    border-bottom: 1px solid #4a3a12;
  }
  .note.err {
    color: #ff6b6b;
    background: #1a0a0a;
    border-color: #4a1212;
  }
  .body {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
  }
  .side {
    width: 168px;
    flex: 0 0 auto;
    border-right: 1px solid #101a24;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
  }
  .tabs {
    display: flex;
    gap: 2px;
    padding: 2px;
    border-bottom: 1px solid #101a24;
    position: sticky;
    top: 0;
    background: #080d13;
  }
  .tab {
    flex: 1 1 auto;
    font: inherit;
    font-size: 10px;
    color: #5d7486;
    background: transparent;
    border: 1px solid transparent;
    border-radius: 3px;
    padding: 1px 4px;
    cursor: pointer;
  }
  .tab.on {
    color: #35d07f;
    border-color: #1b2a36;
  }
  .item {
    display: flex;
    justify-content: space-between;
    gap: 4px;
    font: inherit;
    font-size: 10px;
    color: #8ea4b5;
    background: transparent;
    border: none;
    border-bottom: 1px solid #0d161e;
    padding: 2px 6px;
    cursor: pointer;
    text-align: left;
  }
  .item:hover {
    background: #0d1822;
  }
  .item.on {
    background: #10202c;
    color: #4aa3ff;
  }
  .nm {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sortbar {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 3px 4px;
  }
  .sortbar .dim {
    font-size: 10px;
    color: #5d7486;
  }
  .sortbar .grow {
    flex: 1;
  }
  .tb {
    background: #12202c;
    color: #8aa4bb;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-size: 10px;
    padding: 1px 6px;
    cursor: pointer;
  }
  .tb.on {
    background: #1b3550;
    color: #cfe3f5;
    border-color: #2f557f;
  }
  .meta {
    font-size: 9px;
    color: #5d7486;
    font-family: ui-monospace, monospace;
  }
  .sub {
    color: #4d6373;
    flex: 0 0 auto;
  }
  .empty {
    padding: 8px 6px;
    color: #3f5567;
    font-size: 10px;
  }
  .main {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .cw {
    flex: 1 1 auto;
    min-height: 0;
    position: relative;
  }
  canvas {
    display: block;
    width: 100%;
    height: 100%;
    touch-action: none;
    cursor: crosshair;
  }
  .fields {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 3px;
    padding: 3px 6px;
    border-top: 1px solid #101a24;
    flex-wrap: wrap;
    max-height: 78px;
    overflow-y: auto;
  }
  .flabel {
    color: #5d7486;
    font-size: 10px;
  }
  .chip {
    font: inherit;
    font-size: 10px;
    color: #5d7486;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 8px;
    padding: 0 6px;
    cursor: pointer;
  }
  .chip.on {
    color: #06090d;
    background: #4aa3ff;
    border-color: #4aa3ff;
  }
  .split {
    color: #ffb020;
    font-size: 10px;
  }
  .dim {
    color: #3f5567;
    font-size: 10px;
    font-variant-numeric: tabular-nums;
  }
</style>

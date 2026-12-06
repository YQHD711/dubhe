<script lang="ts">
  /**
   * 时序曲线面板（S2）。
   *
   * 数据通路（PITFALLS F2）：曲线缓冲区在 studio/plotBuffer.ts，是每字段一条 Float32Array 环形缓冲，
   * 数据帧一到就按"该字段真正更新的时刻"打点（脏字段增量，不同字段时刻不同）。
   * 这里**只做两件事**：低频的 UI（选曲线、暂停、窗口）用 Svelte；
   * 绘制完全交给 render/plot.ts 的 rAF 循环，一帧都不碰响应式状态。
   */
  import { onMount, untrack } from 'svelte';
  import { createPlot, type PlotHandle, type PlotSeriesConfig } from '../../render/plot';
  import { installPlotSampler, subscribeField, unsubscribeField } from '../plotBuffer';
  import { FIELDS, fieldName, fieldUnit } from '../../lib/fields';
  import { registerPanelFps } from '../fpsBus';
  import type { PanelProps } from '../registry';

  const PALETTE = ['#35d07f', '#4aa3ff', '#ffb020', '#ff6b6b', '#c792ea', '#7ee787', '#ff9ac1', '#79c0ff'];

  let { config, panelId, updateConfig }: PanelProps = $props();

  /**
   * 配置规范化：默认值、旧格式（字符串名数组）、手写 JSON 都可能进来。
   * 认不出的条目直接丢，不要让它把整个面板搞崩。
   */
  function normalizeSeries(raw: unknown): PlotSeriesConfig[] {
    const out: PlotSeriesConfig[] = [];
    if (!Array.isArray(raw)) return out;
    for (let i = 0; i < raw.length; i++) {
      const it = raw[i];
      let id = -1;
      let axis: 'left' | 'right' = 'left';
      let color = PALETTE[i % PALETTE.length];
      let visible = true;
      if (typeof it === 'number') id = it;
      else if (typeof it === 'string') {
        // 旧格式：['roll','pitch'] —— 按名字查 id（名字来自 fields.ts，不是硬编码表）
        const hit = FIELDS.find((f) => f.name === it);
        id = hit ? hit.id : -1;
      } else if (it !== null && typeof it === 'object') {
        const o = it as Record<string, unknown>;
        if (typeof o.id === 'number') id = o.id;
        if (o.axis === 'right') axis = 'right';
        if (typeof o.color === 'string') color = o.color;
        if (o.visible === false) visible = false;
      }
      if (id <= 0) continue;
      out.push({ id, axis, color, visible });
    }
    return out;
  }

  // 面板自己维护曲线集合，改完通过 updateConfig 写回布局。
  // 这里**刻意只读一次 config 的初始值**（untrack 明确表达这个意图），
  // 因为后续的真相是组件状态，config 只是持久化载体——否则两边会互相覆盖。
  const initialSeries = untrack(() => normalizeSeries(config.series));
  const initialWindow = untrack(() => (typeof config.window_s === 'number' ? config.window_s : 30));

  let series = $state<PlotSeriesConfig[]>(initialSeries);
  let paused = $state(false);
  let follow = $state(true);
  let locked = $state(false);
  let windowS = $state(initialWindow);
  let drawMs = $state(0);
  let fps = $state(0);
  let points = $state(0);

  let canvasEl: HTMLCanvasElement | undefined = $state();
  let plot: PlotHandle | null = null;
  // 原生 Set：这是渲染层的记账（哪些字段已经 subscribeField 过），
  // 变化时不需要触发重渲染——真正的重绘由 rAF 循环负责。
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  const subscribed = new Set<number>();

  function pushConfig(): void {
    updateConfig?.({ series: series.map((s) => ({ ...s })), window_s: windowS });
  }

  onMount(() => {
    installPlotSampler();
    if (canvasEl === undefined) return;
    const p = createPlot(canvasEl, series);
    p.setWindowSec(windowS);
    p.start();
    plot = p;
    const unregister = registerPanelFps(panelId, () => plot?.fps ?? 0);

    const poll = window.setInterval(() => {
      fps = Math.round(p.fps);
      drawMs = Math.round(p.drawMs * 10) / 10;
      points = p.points;
      // follow 的真相源在渲染器里（滚轮/拖拽会把它置 false），
      // 不把状态搬回来，按钮就会一直显示"跟随"而实际已经脱离。
      follow = p.follow;
      paused = p.paused;
    }, 400);

    return () => {
      window.clearInterval(poll);
      unregister();
      for (const id of subscribed) unsubscribeField(id);
      subscribed.clear();
      p.stop();
      plot = null;
    };
  });

  // 曲线变化 → 同步订阅集合 + 推给渲染器（低频，只在用户操作时跑）
  $effect(() => {
    // 用数组而不是 Set：曲线数量是个位数，includes 比建 SvelteSet 便宜得多，
    // 而且这里不需要任何响应式语义，只是算一下"该订阅谁"。
    const wanted: number[] = [];
    for (const s of series) if (s.visible) wanted.push(s.id);
    for (const id of wanted) {
      if (!subscribed.has(id)) {
        subscribeField(id);
        subscribed.add(id);
      }
    }
    for (const id of Array.from(subscribed)) {
      if (!wanted.includes(id)) {
        unsubscribeField(id);
        subscribed.delete(id);
      }
    }
    plot?.setSeries(series);
  });

  function addField(id: number): void {
    if (id <= 0 || series.some((s) => s.id === id)) return;
    const color = PALETTE[series.length % PALETTE.length];
    series = [...series, { id, axis: 'left', color, visible: true }];
    pushConfig();
  }

  function removeAt(i: number): void {
    series = series.filter((_, k) => k !== i);
    pushConfig();
  }

  function toggleVisible(i: number): void {
    series = series.map((s, k) => (k === i ? { ...s, visible: !s.visible } : s));
    pushConfig();
  }

  function toggleAxis(i: number): void {
    series = series.map((s, k) => (k === i ? { ...s, axis: s.axis === 'left' ? 'right' : 'left' } : s));
    pushConfig();
  }

  function setPaused(v: boolean): void {
    paused = v;
    plot?.setPaused(v);
    if (!v) {
      follow = true;
      plot?.setFollow(true);
    }
  }

  function setFollow(v: boolean): void {
    follow = v;
    plot?.setFollow(v);
  }

  function setWindow(s: number): void {
    windowS = s;
    plot?.setWindowSec(s);
    pushConfig();
  }

  function setLocked(v: boolean): void {
    locked = v;
    plot?.setLocked(v);
  }
</script>

<div class="plot">
  <div class="tools">
    <select
      class="add"
      title="添加曲线"
      onchange={(e) => {
        const el = e.currentTarget as HTMLSelectElement;
        addField(Number(el.value));
        el.value = '';
      }}
    >
      <option value="">+ 字段</option>
      {#each FIELDS as f (f.id)}
        <option value={f.id}>{f.id} {f.name} ({f.unit})</option>
      {/each}
    </select>

    <button class="tb" class:on={paused} onclick={() => setPaused(!paused)}>{paused ? '继续' : '暂停'}</button>
    <button class="tb" class:on={follow} onclick={() => setFollow(!follow)}>{follow ? '跟随' : '保持'}</button>
    <button class="tb" class:on={locked} onclick={() => setLocked(!locked)}>锁量程</button>
    <select
      class="add"
      title="时间窗"
      value={String(windowS)}
      onchange={(e) => setWindow(Number(e.currentTarget.value))}
    >
      <option value="10">10s</option>
      <option value="30">30s</option>
      <option value="60">60s</option>
      <option value="120">120s</option>
    </select>
    <span class="stat">{fps} fps · {drawMs} ms · {points} pts</span>
  </div>

  <div class="chips">
    {#each series as s, i (s.id)}
      <div class="chip" class:off={!s.visible} style="--c:{s.color}">
        <button class="dot" title="显示/隐藏" onclick={() => toggleVisible(i)}></button>
        <span class="name">{fieldName(s.id)}<span class="unit">{fieldUnit(s.id)}</span></span>
        <button class="ax" title="切换左右轴" onclick={() => toggleAxis(i)}>{s.axis === 'left' ? 'L' : 'R'}</button>
        <button class="x" title="移除" onclick={() => removeAt(i)}>×</button>
      </div>
    {/each}
    {#if series.length === 0}
      <span class="empty">还没选曲线：点左上 "+ 字段" 添加</span>
    {/if}
  </div>

  <div class="canvas-wrap">
    <canvas bind:this={canvasEl}></canvas>
  </div>
</div>

<style>
  .plot {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }
  .tools {
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 3px 5px;
    flex: 0 0 auto;
    border-bottom: 1px solid #101a24;
    flex-wrap: wrap;
  }
  .add {
    font: inherit;
    font-size: 10px;
    color: #8ea4b5;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 1px 3px;
    max-width: 110px;
  }
  .tb {
    font: inherit;
    font-size: 10px;
    color: #8ea4b5;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 6px;
    cursor: pointer;
  }
  .tb.on {
    color: #06090d;
    background: #35d07f;
    border-color: #35d07f;
  }
  .stat {
    font-size: 10px;
    color: #35d07f;
    margin-left: auto;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .chips {
    display: flex;
    gap: 4px;
    overflow-x: auto;
    padding: 3px 5px;
    flex: 0 0 auto;
    min-height: 22px;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 1px 3px;
    font-size: 10px;
    color: #c9d7e2;
    background: #0a1219;
    white-space: nowrap;
  }
  .chip.off {
    opacity: 0.4;
  }
  .dot {
    width: 9px;
    height: 9px;
    border-radius: 2px;
    border: none;
    background: var(--c);
    cursor: pointer;
    padding: 0;
  }
  .unit {
    color: #5d7486;
    margin-left: 2px;
  }
  .ax,
  .x {
    font: inherit;
    font-size: 9px;
    color: #5d7486;
    background: transparent;
    border: 1px solid #1b2a36;
    border-radius: 2px;
    padding: 0 3px;
    cursor: pointer;
  }
  .ax:hover,
  .x:hover {
    color: #35d07f;
    border-color: #35d07f;
  }
  .empty {
    font-size: 10px;
    color: #4d6373;
  }
  .canvas-wrap {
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
</style>

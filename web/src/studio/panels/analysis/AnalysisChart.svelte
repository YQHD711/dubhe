<script lang="ts">
  /**
   * 原生分析工具共用的轻量折线/散点图（Canvas）。
   *
   * 不引绘图库、不依赖 WebTools 的 Plotly：坐标轴/网格/图例/抽稀数据由工具算法给出，
   * 这里只负责把 (x, y, name) 画清楚。曲线很多时也能用（每序列 ≤2000 点）。
   */
  import type { AnalysisChartSeries } from './chartTypes';

  let {
    series,
    title = '',
    xLabel = '',
    yLabel = '',
    height = 170,
    xMin,
    xMax,
    yMin,
    yMax,
    xLog = false
  }: {
    series: AnalysisChartSeries[];
    title?: string;
    xLabel?: string;
    yLabel?: string;
    height?: number;
    xMin?: number;
    xMax?: number;
    yMin?: number;
    yMax?: number;
    /** 横轴按对数（Bode/频谱） */
    xLog?: boolean;
  } = $props();

  const PALETTE = ['#4aa3ff', '#35d07f', '#ffb020', '#ff6b6b', '#c77dff', '#7ad7f0', '#e3b96e', '#a9bbc9'];
  let canvas: HTMLCanvasElement | undefined = $state();
  let wrap: HTMLDivElement | undefined = $state();
  let boxW = $state(0);
  const heightPx = $derived(height);

  const colored = $derived(series.map((s, i) => ({ ...s, color: s.color ?? PALETTE[i % PALETTE.length] })));
  const hasData = $derived(colored.some((s) => s.y.some((v) => v !== null && Number.isFinite(v))));

  function draw(): void {
    const cv = canvas;
    if (!cv || boxW <= 0) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(80, boxW);
    const h = Math.max(60, heightPx);
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const ml = 46;
    const mr = 8;
    const mt = 6;
    const mb = xLabel !== '' ? 30 : 18;
    const pw = w - ml - mr;
    const ph = h - mt - mb;
    if (pw <= 10 || ph <= 10) return;

    // 计算范围（跳过 null/NaN）。xLog 时在 log10 空间算范围/映射，刻度仍显示线性值。
    const xf = (x: number) => (xLog ? Math.log10(Math.max(x, 1e-12)) : x);
    let xlo = xMin !== undefined ? xf(xMin) : Infinity;
    let xhi = xMax !== undefined ? xf(xMax) : -Infinity;
    let ylo = yMin ?? Infinity;
    let yhi = yMax ?? -Infinity;
    for (const s of colored) {
      s.y.forEach((v, i) => {
        if (v === null || !Number.isFinite(v)) return;
        const rawX = s.x?.[i] ?? i;
        if (!Number.isFinite(rawX)) return;
        const x = xf(rawX);
        if (xMin === undefined) xlo = Math.min(xlo, x);
        if (xMax === undefined) xhi = Math.max(xhi, x);
        if (yMin === undefined) ylo = Math.min(ylo, v);
        if (yMax === undefined) yhi = Math.max(yhi, v);
      });
    }
    if (!Number.isFinite(xlo) || !Number.isFinite(xhi) || !Number.isFinite(ylo) || !Number.isFinite(yhi)) return;
    if (xhi === xlo) {
      xlo -= 1;
      xhi += 1;
    }
    if (yhi === ylo) {
      ylo -= Math.abs(ylo || 1) * 0.05;
      yhi += Math.abs(yhi || 1) * 0.05;
    }
    const padY = (yhi - ylo) * 0.06;
    if (yMin === undefined) ylo -= padY;
    if (yMax === undefined) yhi += padY;
    if (xMax === undefined) xhi = xhi + (xhi - xlo) * 0.01;
    const X = (x: number) => ml + ((xf(x) - xlo) / (xhi - xlo)) * pw;
    const Y = (y: number) => mt + (1 - (y - ylo) / (yhi - ylo)) * ph;

    // 网格 + y 刻度
    ctx.font = '10px ui-monospace, Consolas, monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'right';
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const v = ylo + ((yhi - ylo) * i) / 4;
      const y = Y(v);
      ctx.strokeStyle = '#17242f';
      ctx.beginPath();
      ctx.moveTo(ml, y);
      ctx.lineTo(ml + pw, y);
      ctx.stroke();
      ctx.fillStyle = '#5d7486';
      ctx.fillText(fmtTick(v), ml - 4, y);
    }
    // x 刻度
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const nx = Math.max(2, Math.min(6, Math.floor(pw / 80)));
    for (let i = 0; i <= nx; i++) {
      const tv = xlo + ((xhi - xlo) * i) / nx;
      const x = ml + ((tv - xlo) / (xhi - xlo)) * pw;
      const v = xLog ? Math.pow(10, tv) : tv;
      ctx.strokeStyle = '#17242f';
      ctx.beginPath();
      ctx.moveTo(x, mt);
      ctx.lineTo(x, mt + ph);
      ctx.stroke();
      ctx.fillStyle = '#5d7486';
      ctx.fillText(fmtTick(v), x, mt + ph + 3);
    }
    if (xLabel !== '') {
      ctx.fillStyle = '#5d7486';
      ctx.textAlign = 'right';
      ctx.fillText(xLabel, ml + pw, h - 2);
    }
    if (yLabel !== '') {
      ctx.save();
      ctx.translate(10, mt + ph / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#5d7486';
      ctx.fillText(yLabel, 0, 0);
      ctx.restore();
    }

    // 数据（裁剪在绘图区）
    ctx.save();
    ctx.beginPath();
    ctx.rect(ml, mt, pw, ph);
    ctx.clip();
    for (const s of colored) {
      ctx.strokeStyle = s.color;
      ctx.fillStyle = s.color;
      ctx.lineWidth = 1.35;
      if (s.kind === 'dots') {
        s.y.forEach((v, i) => {
          if (v === null || !Number.isFinite(v)) return;
          const x = s.x?.[i] ?? i;
          if (!Number.isFinite(x)) return;
          ctx.beginPath();
          ctx.arc(X(x), Y(v), 1.5, 0, Math.PI * 2);
          ctx.fill();
        });
      } else {
        ctx.beginPath();
        let started = false;
        s.y.forEach((v, i) => {
          if (v === null || !Number.isFinite(v)) {
            started = false;
            return;
          }
          const x = s.x?.[i] ?? i;
          if (!Number.isFinite(x)) {
            started = false;
            return;
          }
          if (started) ctx.lineTo(X(x), Y(v));
          else {
            ctx.moveTo(X(x), Y(v));
            started = true;
          }
        });
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  function fmtTick(v: number): string {
    if (v === 0) return '0';
    const a = Math.abs(v);
    if (a >= 10000 || a < 0.001) return v.toExponential(1);
    if (a >= 100) return v.toFixed(0);
    if (a >= 10) return v.toFixed(1);
    return v.toFixed(a >= 1 ? 2 : 3);
  }

  $effect(() => {
    // 追踪数据/尺寸；变化就重画（draw 只读，不写 state，不会成环）。
    void colored;
    void xMin;
    void xMax;
    void yMin;
    void yMax;
    void boxW;
    void heightPx;
    void xLabel;
    void yLabel;
    void xLog;
    draw();
  });

  $effect(() => {
    const el = wrap;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      if (Math.abs(w - boxW) > 0.5) boxW = w;
    });
    ro.observe(el);
    boxW = el.clientWidth;
    return () => ro.disconnect();
  });
</script>

<div class="chart">
  {#if title !== '' || colored.length > 0}
    <div class="chead">
      {#if title !== ''}<span class="ctitle">{title}</span>{/if}
      <span class="legend">
        {#each colored as s (s.name + s.color)}<span class="lg">
            <i style="background:{s.color}"></i>{s.name}
          </span>{/each}
      </span>
    </div>
  {/if}
  <div class="cwrap" bind:this={wrap} style="height:{heightPx}px">
    {#if hasData}
      <canvas bind:this={canvas} aria-label={title || '分析曲线'}></canvas>
    {:else}
      <div class="cno">暂无可绘制的数据</div>
    {/if}
  </div>
</div>

<style>
  .chart {
    min-width: 0;
  }
  .chead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    flex-wrap: wrap;
    margin-bottom: 2px;
  }
  .ctitle {
    color: #c9d5e1;
    font-size: 11px;
    font-weight: 600;
  }
  .legend {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 3px 8px;
  }
  .lg {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    color: #8ea4b5;
    font-size: 10px;
    white-space: nowrap;
  }
  .lg i {
    display: inline-block;
    width: 8px;
    height: 2px;
    border-radius: 1px;
  }
  .cwrap {
    position: relative;
    width: 100%;
    min-width: 0;
  }
  canvas {
    display: block;
    width: 100%;
    height: 100%;
  }
  .cno {
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    color: #5d7486;
    font-size: 11px;
    border: 1px dashed #1b2a36;
    border-radius: 4px;
  }
</style>

<script lang="ts">
  /**
   * 地图面板 + 任务（航点）编辑。
   *
   * 渲染仍在 render/map.ts；这里只负责图源选择、任务工具栏、选中项编辑、上传前 diff 与二次确认。
   *
   * 三条不可省的安全措施（proto/mission.md §7）：
   *   1. **上传前必须先下载**（没下载过就点上传 → 直接拦并给原因）；
   *   2. **上传是整体替换**，不是增量 → 二次确认里写明；
   *   3. 上传完成自动再下载核对（missionFeed 里做）。
   *
   * home（seq=0）：飞控静默丢弃对它的写入（PITFALLS A7），所以这里只读地把它画成 H 图标，
   * 编号从 1 开始，编辑完全不碰它。
   */
  import { onMount } from 'svelte';
  import { createMap, type MapHandle } from '../../render/map';
  import { registerPanelFps } from '../fpsBus';
  import { PROVIDERS, providerById, resolveProvider } from '../../lib/providers';
  import type { PanelProps } from '../registry';
  import {
    CMD_NAMES,
    FRAME_NAMES,
    addWaypoint,
    canUpload,
    clearLocal,
    diffWithRemote,
    missionState,
    moveWaypoint,
    patchWaypoint,
    removeWaypoint,
    requestDownload,
    submitUpload
  } from '../missionFeed';

  let { config, panelId, updateConfig }: PanelProps = $props();
  // updateConfig 可能是 undefined（单独渲染面板做测试时），所以用可选调用
  const setConfig = (patch: Record<string, unknown>) => updateConfig?.(patch);
  let el: HTMLCanvasElement | undefined = $state();
  let map: MapHandle | null = null;

  let edit = $state(false);
  let selected = $state(0);
  let confirmOpen = $state(false);
  let altDraft = $state('50');
  let hover = $state('');
  let rev = $state(0);

  let snap = $state({
    localCount: 0,
    remoteCount: 0,
    touched: false,
    available: false,
    dir: '' as string,
    stage: 'idle' as string,
    received: 0,
    total: 0,
    error: '',
    downloadedOnce: false,
    hasHome: false
  });

  const selectedItem = $derived(selected > 0 ? (missionState.local.find((x) => x.seq === selected) ?? null) : null);

  function pushMission(): void {
    if (map === null) return;
    const n = missionState.local.length;
    const lat = new Float64Array(n);
    const lon = new Float64Array(n);
    const alt = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const it = missionState.local[i]!;
      lat[i] = it.lat;
      lon[i] = it.lon;
      alt[i] = it.alt;
    }
    const home = missionState.remoteHome;
    map.setMission(lat, lon, alt, n, home?.lat ?? Number.NaN, home?.lon ?? Number.NaN, home !== null);
  }

  function refresh(): void {
    snap = {
      localCount: missionState.local.length,
      remoteCount: missionState.remote.length,
      touched: missionState.touched,
      available: missionState.available,
      dir: missionState.dir,
      stage: missionState.stage,
      received: missionState.received,
      total: missionState.total,
      error: missionState.error,
      downloadedOnce: missionState.downloadedOnce,
      hasHome: missionState.remoteHome !== null
    };
    selected = missionState.selected;
    const it = selectedItem;
    if (it !== null && document.activeElement?.tagName !== 'INPUT') altDraft = String(it.alt);
    pushMission();
    rev++;
  }

  onMount(() => {
    if (el === undefined) return;
    const params = new URLSearchParams(location.search);
    const wanted = typeof config.provider === 'string' ? config.provider : null;
    const resolved = resolveProvider(wanted);
    const zParam = params.get('z');
    const z = zParam !== null && zParam !== '' ? Number(zParam) : Number.NaN;
    const m = createMap(el, { provider: resolved.provider, initialZoom: Number.isFinite(z) ? z : 16 });
    map = m;
    m.start();

    m.onAddWaypoint = (lat: number, lon: number) => {
      addWaypoint(lat, lon, missionState.selected);
      refresh();
    };
    m.onMoveWaypoint = (seq: number, lat: number, lon: number) => {
      moveWaypoint(seq, lat, lon);
      hover = lat.toFixed(6) + ', ' + lon.toFixed(6);
      pushMission();
    };
    m.onSelectWaypoint = (seq: number) => {
      missionState.selected = seq;
      selected = seq;
    };
    m.onDeleteWaypoint = (seq: number) => {
      removeWaypoint(seq);
      if (missionState.selected === seq) missionState.selected = 0;
      refresh();
    };
    m.setEditEnabled(false);

    const unregister = registerPanelFps(panelId, () => map?.fps ?? 0);

    const wpParam = params.get('waypoints');
    const count = wpParam !== null ? Math.max(0, Math.floor(Number(wpParam))) : 0;
    if (count > 0) m.setWaypoints(syntheticWaypoints(count), count);

    const poll = window.setInterval(refresh, 200);
    refresh();

    return () => {
      window.clearInterval(poll);
      unregister();
      m.stop();
      map = null;
    };
  });

  $effect(() => {
    map?.setEditEnabled(edit && snap.available);
  });

  $effect(() => {
    const wanted = typeof config.provider === 'string' ? config.provider : '';
    const next = providerById(wanted);
    if (next === undefined) return;
    if (map !== null && map.provider.id !== next.id) map.setProvider(next);
  });

  function syntheticWaypoints(n: number): Float32Array {
    const pts = new Float32Array(n * 2);
    let seed = 0x2545f491;
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let i = 0; i < n; i++) {
      pts[i * 2] = 39.9087 + (rnd() - 0.5) * 0.012;
      pts[i * 2 + 1] = 116.3975 + (rnd() - 0.5) * 0.012;
    }
    return pts;
  }

  function onUploadClick(): void {
    const gate = canUpload();
    if (!gate.ok) {
      missionState.error = gate.reason;
      refresh();
      return;
    }
    confirmOpen = true;
  }

  function doUpload(): void {
    confirmOpen = false;
    submitUpload();
    refresh();
  }

  function applyAlt(): void {
    const it = selectedItem;
    if (it === null) return;
    const v = Number(altDraft);
    if (!Number.isFinite(v) || v < -100 || v > 10000) return;
    patchWaypoint(it.seq, { alt: v });
    refresh();
  }

  const diff = $derived.by(() => {
    void rev;
    return diffWithRemote();
  });

  const statusText = $derived(
    (() => {
      if (!snap.available) return '任务通道不可用（回放/离线：没有飞控可写）';
      if (snap.stage === 'running') return snap.dir + ' ' + snap.received + ' / ' + (snap.total > 0 ? snap.total : '?');
      if (snap.stage === 'failed' && snap.error !== '') return '失败：' + snap.error;
      if (snap.error !== '') return snap.error;
      return '';
    })()
  );
</script>

<div class="mp">
  <div class="bar">
    <!-- 地图源选择：改 config.provider 会持久化到布局里 -->
    <select
      class="src"
      title="地图源（混合图 = 底图 + 透明注记层）"
      onchange={(e) => setConfig({ provider: (e.currentTarget as HTMLSelectElement).value })}
    >
      {#each PROVIDERS as pv (pv.id)}
        <option value={pv.id} selected={config.provider === pv.id}>
          {pv.name}{pv.overlayTemplate ? '（混合）' : ''}
        </option>
      {/each}
    </select>
    <button
      class="tb"
      disabled={!snap.available}
      onclick={() => {
        requestDownload();
        refresh();
      }}
    >
      下载
    </button>
    <button
      class="tb"
      class:on={edit}
      disabled={!snap.available}
      onclick={() => {
        edit = !edit;
      }}
    >
      编辑
    </button>
    <button class="tb warn" disabled={!snap.available || !edit} onclick={onUploadClick}>上传</button>
    <button
      class="tb"
      disabled={!snap.available || !edit}
      onclick={() => {
        clearLocal();
        refresh();
      }}
    >
      清空
    </button>
    <span class="grow"></span>
    <span class="cnt">
      本地 <b>{snap.localCount}</b> / 飞控 <b>{snap.remoteCount}</b>
      {#if snap.hasHome}<span class="home">H</span>{/if}
      {#if snap.touched}<span class="dirty">未上传改动</span>{/if}
    </span>
  </div>

  {#if statusText !== ''}
    <div class="note" class:err={snap.stage === 'failed' || snap.error !== ''} class:run={snap.stage === 'running'}>
      {statusText}
    </div>
  {/if}

  {#if hover !== '' && edit}
    <div class="hover">{hover}</div>
  {/if}

  {#if selectedItem !== null && edit}
    <div class="sel">
      <b>#{selectedItem.seq}</b>
      <span class="coord">{selectedItem.lat.toFixed(6)}, {selectedItem.lon.toFixed(6)}</span>
      <label class="alt">
        高度
        <input
          type="text"
          inputmode="decimal"
          value={altDraft}
          oninput={(e) => (altDraft = (e.currentTarget as HTMLInputElement).value)}
          onkeydown={(e) => {
            if (e.key === 'Enter') applyAlt();
          }}
        />
        m
      </label>
      <select
        class="cmd"
        onchange={(e) => {
          patchWaypoint(selectedItem.seq, { command: Number((e.currentTarget as HTMLSelectElement).value) });
          refresh();
        }}
      >
        {#each Object.entries(CMD_NAMES) as [k, v] (k)}
          <option value={k} selected={selectedItem.command === Number(k)}>{v} ({k})</option>
        {/each}
      </select>
      <span class="frame">{FRAME_NAMES[selectedItem.frame] ?? 'frame ' + selectedItem.frame}</span>
      <span class="grow"></span>
      <button
        class="tb warn"
        onclick={() => {
          removeWaypoint(selectedItem.seq);
          missionState.selected = 0;
          refresh();
        }}
      >
        删除
      </button>
    </div>
  {/if}

  <div class="cw">
    <canvas bind:this={el}></canvas>
  </div>

  {#if confirmOpen}
    <div class="modal">
      <div class="box">
        <h4>确认上传任务？</h4>
        <p class="danger">这会<b>整体替换</b>飞控上的任务（不是增量）。</p>
        <p>
          与飞控现有任务对比：新增 <b>{diff.added}</b> · 删除 <b>{diff.removed}</b> · 移动 <b>{diff.moved}</b> · 合计
          <b>{diff.total}</b> 条
        </p>
        <p class="dim">上传完成后会自动再下载一次核对。飞行中请勿上传。</p>
        <div class="row">
          <button class="tb warn" onclick={doUpload}>确认上传</button>
          <button class="tb" onclick={() => (confirmOpen = false)}>取消</button>
        </div>
      </div>
    </div>
  {/if}
</div>

<style>
  .mp {
    position: relative;
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 3px 5px;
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
  .tb.on {
    color: #06090d;
    background: #35d07f;
    border-color: #35d07f;
  }
  /* 地图源下拉：宽度随内容，别让它挤掉按钮 */
  .src {
    max-width: 15rem;
    padding: 2px 4px;
    background: #111a24;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-size: 11px;
  }

  .tb.warn {
    color: #ffb020;
    border-color: #4a3a12;
  }
  .tb:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }
  .grow {
    flex: 1 1 auto;
  }
  .cnt {
    font-size: 10px;
    color: #5d7486;
    white-space: nowrap;
  }
  .cnt b {
    color: #c9d7e2;
  }
  .cnt .home {
    color: #ffb020;
    border: 1px solid #4a3a12;
    border-radius: 3px;
    padding: 0 4px;
    margin-left: 5px;
  }
  .dirty {
    color: #ffb020;
    margin-left: 6px;
  }
  .note {
    padding: 2px 6px;
    font-size: 10px;
    color: #5d7486;
    background: #0a1219;
    border-bottom: 1px solid #101a24;
  }
  .note.run {
    color: #ffb020;
  }
  .note.err {
    color: #ff6b6b;
  }
  .hover {
    position: absolute;
    left: 8px;
    top: 30px;
    font-size: 10px;
    color: #4aa3ff;
    background: rgba(6, 9, 13, 0.8);
    padding: 1px 5px;
    border-radius: 3px;
    pointer-events: none;
    z-index: 3;
  }
  .sel {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 3px 6px;
    font-size: 10px;
    color: #8ea4b5;
    background: #0d1822;
    border-bottom: 1px solid #1b2a36;
    flex-wrap: wrap;
  }
  .sel b {
    color: #4aa3ff;
  }
  .coord {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    color: #c9d7e2;
  }
  .alt input {
    width: 60px;
    font: inherit;
    font-size: 10px;
    color: #c9d7e2;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 1px 4px;
    text-align: right;
  }
  .cmd {
    font: inherit;
    font-size: 10px;
    color: #c9d7e2;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 1px 3px;
  }
  .frame {
    color: #5d7486;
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
  }
  .modal {
    position: absolute;
    inset: 0;
    background: rgba(4, 7, 10, 0.72);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 10;
  }
  .box {
    max-width: 380px;
    background: #0d1822;
    border: 1px solid #4a3a12;
    border-radius: 6px;
    padding: 12px 14px;
    font-size: 11px;
    color: #c9d7e2;
    line-height: 1.6;
  }
  .box h4 {
    margin: 0 0 6px;
    color: #ffb020;
    font-size: 12px;
  }
  .box p {
    margin: 4px 0;
  }
  .danger {
    color: #ff9d9d;
  }
  .dim {
    color: #5d7486;
    font-size: 10px;
  }
  .row {
    display: flex;
    gap: 8px;
    margin-top: 10px;
  }
</style>

<script lang="ts">
  import { onMount } from 'svelte';
  import { createHud, type HudHandle } from './render/hud';
  import { createMap, type MapHandle, type MapStats } from './render/map';
  import { createLink, type LinkHandle, type LinkUiState } from './lib/ws';
  import { startMockSource, type MockHandle } from './lib/mock';
  import { resolveProvider } from './lib/providers';
  import { stats } from './state/telemetry';
  import type { ControlFrame } from './lib/decode';
  import TelemetryPanel from './panels/TelemetryPanel.svelte';

  // 只有**低频** UI 状态进响应式（PITFALLS F2）：
  // link 变化 < 1 Hz，下面的数字 5 Hz，遥测本体一帧都不进这里。
  let ui = $state({
    link: 'disconnected' as LinkUiState,
    detail: '',
    rxFps: 0,
    hudFps: 0,
    mapFps: 0,
    seq: -1,
    drop: 0,
    frames: 0,
    seen: 0,
    server: '',
    proto: 0,
    mode: '',
    lastError: '',
    // 地图相关（5 Hz 轮询 map.readStats 拿到）
    providerName: '—',
    providerCrs: '—',
    providerNote: '',
    mapZoom: 0,
    mapTiles: 0,
    mapPending: 0,
    mapWaypoints: 0,
    mapTrack: 0,
    follow: true
  });

  let view = $state<'map' | 'hud'>('map');
  let hudEl: HTMLCanvasElement | undefined = $state();
  let mapEl: HTMLCanvasElement | undefined = $state();

  const LINK_LABEL: Record<LinkUiState, string> = {
    connected: 'connected',
    connecting: 'connecting',
    reconnecting: 'reconnecting',
    disconnected: 'disconnected',
    offline: 'offline',
    mock: 'mock'
  };

  onMount(() => {
    const params = new URLSearchParams(location.search);
    const useMock = params.get('mock') === '1';

    let hud: HudHandle | null = null;
    let link: LinkHandle | null = null;
    let mock: MockHandle | null = null;
    let map: MapHandle | null = null;

    // provider 只从 data/providers.yaml 里来（见 lib/providers.ts），不在这里写死任何 URL
    const resolved = resolveProvider(params.get('provider'));
    ui.providerName = resolved.provider.name;
    ui.providerCrs = resolved.provider.crs;
    ui.providerNote = resolved.fellBack ? '未知 provider，已回退' : resolved.provider.confidence;

    if (hudEl !== undefined) {
      hud = createHud(hudEl);
    }
    if (mapEl !== undefined) {
      // 注意 Number(null) === 0 且 isFinite(0) === true：必须先判 null 再转数字，
      // 否则没传 ?z 时会把初始缩放设成 0（整个世界一张瓦片）
      const zParam = params.get('z');
      const z = zParam !== null && zParam !== '' ? Number(zParam) : Number.NaN;
      map = createMap(mapEl, { provider: resolved.provider, initialZoom: Number.isFinite(z) ? z : 16 });
      // 航点：真实链路目前没有航点数据源（协议里没有），所以只在 mock 下造一批做性能验收。
      // ?waypoints=1000 可改数量，?waypoints=0 关掉。
      const wpParam = params.get('waypoints');
      const wpCount = wpParam !== null ? Math.max(0, Math.floor(Number(wpParam))) : useMock ? 1200 : 0;
      if (wpCount > 0) fillSyntheticWaypoints(map, wpCount);
    }

    // 只启动当前视图，另一个等切换时再 start（省掉一个 rAF 循环）
    if (view === 'map') map?.start();
    else hud?.start();

    if (useMock) {
      // 离线验收路径：合成数据同样经过 decode 的二进制帧路径
      ui.link = 'mock';
      ui.detail = 'synthetic 30Hz 本地合成';
      ui.server = 'mock';
      mock = startMockSource(30);
    } else {
      link = createLink({
        onState(state, detail) {
          ui.link = state;
          ui.detail = detail;
        },
        onControl(frame: ControlFrame) {
          // 控制帧 < 1 Hz，直接写 UI 状态没问题
          switch (frame.type) {
            case 'hello':
              ui.server = frame.server;
              ui.proto = frame.proto;
              break;
            case 'status':
              if (frame.mode !== undefined) ui.mode = frame.mode;
              break;
            case 'error':
              ui.lastError = frame.code + (frame.message ? ': ' + frame.message : '');
              break;
            case 'unknown':
              // 未知控制帧：按 §2 的向前兼容原则忽略，只在控制台留痕
              console.debug('[ctrl] unknown frame:', frame.unknownType);
              break;
            default:
              break;
          }
        }
      });
      link.start();
    }

    // 5 Hz 轮询裸统计对象。为什么不做成响应式：stats 由解码线程每帧写，
    // 包一层代理就回到 F2 的坑里；轮询 5 次/秒的代价可以忽略。
    const mapStats: MapStats = {
      fps: 0,
      zoom: 0,
      tileZ: 0,
      follow: true,
      waypoints: 0,
      trackPoints: 0,
      tiles: { ready: 0, pending: 0, failed: 0, cached: 0, requests: 0 },
      drawnTiles: 0,
      visibleWaypoints: 0
    };

    const poll = window.setInterval(() => {
      ui.rxFps = Math.round(stats.fps);
      ui.seq = stats.seq;
      ui.drop = stats.dropFrames;
      ui.frames = stats.frames;
      ui.seen = stats.seenCount;
      ui.hudFps = view === 'hud' && hud !== null ? Math.round(hud.fps) : ui.hudFps;
      if (map !== null) {
        map.readStats(mapStats);
        ui.mapFps = Math.round(mapStats.fps);
        ui.mapZoom = mapStats.zoom;
        ui.mapTiles = mapStats.drawnTiles;
        ui.mapPending = mapStats.tiles.pending;
        ui.mapWaypoints = mapStats.waypoints;
        ui.mapTrack = mapStats.trackPoints;
        ui.follow = mapStats.follow;
      }
    }, 200);

    // 供按钮调用：切视图时停掉另一个渲染循环，避免两个 canvas 同时空转
    switchView = (v: 'map' | 'hud') => {
      if (view === v) return;
      view = v;
      if (v === 'map') {
        hud?.stop();
        map?.start();
      } else {
        map?.stop();
        hud?.start();
      }
    };
    recenterMap = () => map?.recenter();

    return () => {
      window.clearInterval(poll);
      hud?.stop();
      map?.stop();
      link?.stop();
      mock?.stop();
    };
  });

  let switchView: (v: 'map' | 'hud') => void = () => {};
  let recenterMap: () => void = () => {};

  /**
   * 造一批合成航点做性能验收。
   * 用**可复现的伪随机**（LCG 固定种子）而不是 Math.random，
   * 这样每次刷新点位一致，两次数出来的 fps 才可比。
   */
  function fillSyntheticWaypoints(map: MapHandle, count: number): void {
    const pts = new Float32Array(count * 2);
    let seed = 0x2545f491;
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    // 范围刻意压到 0.012°（约 1.3 km 见方）——正好铺满 z=16 的视口，
    // 这样"1000+ 航点"是真的一屏全在画，性能验收才有意义；
    // 撒在 9 km 以上的话屏内只剩三十来个点，测不出压力。
    for (let i = 0; i < count; i++) {
      pts[i * 2] = 39.9087 + (rnd() - 0.5) * 0.012;
      pts[i * 2 + 1] = 116.3975 + (rnd() - 0.5) * 0.012;
    }
    map.setWaypoints(pts, count);
  }
</script>

<main class="app">
  <header class="bar">
    <span class="brand">rgcs</span>
    <span class="pill" data-state={ui.link}>{LINK_LABEL[ui.link] ?? ui.link}</span>
    <span class="kv"><b>RX</b> {ui.rxFps} fps</span>
    <span class="kv"><b>MAP</b> {ui.mapFps} fps</span>
    <span class="kv"><b>HUD</b> {ui.hudFps} fps</span>
    <span class="kv"><b>seq</b> {ui.seq < 0 ? '—' : ui.seq}</span>
    <span class="kv" class:warn={ui.drop > 0}><b>丢帧</b> {ui.drop}</span>
    <span class="kv"><b>字段</b> {ui.seen}</span>
    <span class="kv crs" class:gcj={ui.providerCrs === 'GCJ-02'}>
      <b>图源</b>
      {ui.providerName} · {ui.providerCrs}
    </span>
    {#if ui.server}
      <span class="kv dim">{ui.server}{ui.proto ? ' · proto ' + ui.proto : ''}</span>
    {/if}
    {#if ui.mode}
      <span class="kv">{ui.mode}</span>
    {/if}
    {#if ui.lastError}
      <span class="kv err">{ui.lastError}</span>
    {/if}
  </header>

  <nav class="tabs">
    <button class:on={view === 'map'} onclick={() => switchView('map')}>地图</button>
    <button class:on={view === 'hud'} onclick={() => switchView('hud')}>HUD</button>
    <span class="sep"></span>
    <span class="kv"><b>z</b> {ui.mapZoom}</span>
    <span class="kv"><b>瓦片</b> {ui.mapTiles}{ui.mapPending > 0 ? ' (+' + ui.mapPending + ')' : ''}</span>
    <span class="kv"><b>航点</b> {ui.mapWaypoints}</span>
    <span class="kv"><b>轨迹</b> {ui.mapTrack}</span>
    <button class="ghost" onclick={() => recenterMap()}>{ui.follow ? '跟随中' : '复位'}</button>
  </nav>

  <section class="stage" class:hidden={view !== 'hud'}>
    <canvas bind:this={hudEl}></canvas>
    {#if ui.link === 'disconnected' || ui.link === 'offline' || ui.link === 'reconnecting'}
      <div class="overlay">
        <strong>{LINK_LABEL[ui.link]}</strong>
        <span>{ui.detail || '等待后端 ws://127.0.0.1:8080/ws'}</span>
        <span class="hint">离线预览：在地址后加 ?mock=1</span>
      </div>
    {/if}
  </section>

  <section class="stage map" class:hidden={view !== 'map'}>
    <canvas bind:this={mapEl}></canvas>
    <!-- 坐标系必须显眼地写在页面上：否则用户永远不知道自己看的是哪个坐标系下的图 -->
    <div class="crs-badge" class:gcj={ui.providerCrs === 'GCJ-02'}>
      {ui.providerName} · <b>{ui.providerCrs}</b>{ui.providerCrs === 'GCJ-02' ? '（已偏移）' : ''}
      <span class="hint">{ui.providerNote}</span>
    </div>
  </section>

  <TelemetryPanel />
</main>

<style>
  :global(html) {
    -webkit-text-size-adjust: 100%;
  }
  :global(body) {
    margin: 0;
    background: #06090d;
    color: #c9d7e2;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    touch-action: manipulation;
    overscroll-behavior-y: contain;
  }
  :global(*) {
    box-sizing: border-box;
  }

  .app {
    display: flex;
    flex-direction: column;
    min-height: 100dvh;
  }

  .bar {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 14px;
    align-items: center;
    padding: calc(6px + env(safe-area-inset-top)) 12px 6px;
    border-bottom: 1px solid #16232e;
    background: #0a1219;
    font-size: 12px;
    position: sticky;
    top: 0;
    z-index: 5;
  }
  .brand {
    font-weight: 700;
    color: #35d07f;
    letter-spacing: 0.06em;
  }
  .kv {
    color: #8ea4b5;
    white-space: nowrap;
  }
  .kv b {
    color: #5d7486;
    font-weight: 600;
    margin-right: 3px;
  }
  .kv.dim {
    color: #4d6373;
  }
  .kv.warn {
    color: #ffb020;
  }
  .kv.err {
    color: #ff6b6b;
  }
  .kv.crs {
    color: #8ea4b5;
  }
  .kv.crs.gcj {
    color: #ffb020;
  }

  .pill {
    padding: 1px 8px;
    border-radius: 999px;
    border: 1px solid #23404f;
    font-size: 11px;
    letter-spacing: 0.04em;
  }
  .pill[data-state='connected'] {
    color: #35d07f;
    border-color: #35d07f;
  }
  .pill[data-state='mock'] {
    color: #4aa3ff;
    border-color: #4aa3ff;
  }
  .pill[data-state='reconnecting'],
  .pill[data-state='connecting'] {
    color: #ffb020;
    border-color: #ffb020;
  }
  .pill[data-state='disconnected'],
  .pill[data-state='offline'] {
    color: #ff6b6b;
    border-color: #ff6b6b;
  }

  .tabs {
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
    padding: 6px 12px;
    border-bottom: 1px solid #16232e;
    background: #08111a;
    font-size: 12px;
  }
  .tabs button {
    font: inherit;
    color: #8ea4b5;
    background: #0d1922;
    border: 1px solid #1b2a36;
    border-radius: 4px;
    padding: 2px 10px;
    cursor: pointer;
  }
  .tabs button.on {
    color: #06090d;
    background: #35d07f;
    border-color: #35d07f;
  }
  .tabs button.ghost {
    margin-left: auto;
    color: #4aa3ff;
    border-color: #1d3a52;
  }
  .sep {
    width: 1px;
    height: 14px;
    background: #16232e;
  }

  .stage {
    position: relative;
    width: 100%;
    height: clamp(320px, 52dvh, 720px);
    flex: 0 0 auto;
    background: #0a1017;
  }
  .stage.hidden {
    display: none;
  }
  .stage canvas {
    display: block;
    width: 100%;
    height: 100%;
  }
  .stage.map canvas {
    /* 地图要自己处理拖拽/缩放，不能让浏览器把触摸当页面滚动 */
    touch-action: none;
    cursor: grab;
  }
  .stage.map canvas:active {
    cursor: grabbing;
  }

  .overlay {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    background: rgba(6, 9, 13, 0.72);
    color: #8ea4b5;
    font-size: 13px;
    text-align: center;
    padding: 12px;
    pointer-events: none;
  }
  .overlay strong {
    color: #ff6b6b;
    font-size: 1.4em;
    letter-spacing: 0.08em;
  }
  .overlay .hint {
    color: #4d6373;
    font-size: 12px;
  }

  .crs-badge {
    position: absolute;
    top: 8px;
    left: 8px;
    padding: 3px 8px;
    border: 1px solid #1d3a52;
    border-radius: 4px;
    background: rgba(8, 17, 26, 0.82);
    color: #8ea4b5;
    font-size: 11px;
    pointer-events: none;
  }
  .crs-badge b {
    color: #35d07f;
  }
  .crs-badge.gcj b {
    color: #ffb020;
  }
  .crs-badge .hint {
    color: #4d6373;
    margin-left: 6px;
  }
</style>

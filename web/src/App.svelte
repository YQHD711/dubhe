<script lang="ts">
  import { onMount } from 'svelte';
  import { createHud, type HudHandle } from './render/hud';
  import { createLink, type LinkHandle, type LinkUiState } from './lib/ws';
  import { startMockSource, type MockHandle } from './lib/mock';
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
    seq: -1,
    drop: 0,
    frames: 0,
    seen: 0,
    server: '',
    proto: 0,
    mode: '',
    lastError: ''
  });

  let canvasEl: HTMLCanvasElement | undefined = $state();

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

    if (canvasEl !== undefined) {
      hud = createHud(canvasEl);
      hud.start();
    }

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
    const poll = window.setInterval(() => {
      ui.rxFps = Math.round(stats.fps);
      ui.seq = stats.seq;
      ui.drop = stats.dropFrames;
      ui.frames = stats.frames;
      ui.seen = stats.seenCount;
      ui.hudFps = hud === null ? 0 : Math.round(hud.fps);
    }, 200);

    return () => {
      window.clearInterval(poll);
      hud?.stop();
      link?.stop();
      mock?.stop();
    };
  });
</script>

<main class="app">
  <header class="bar">
    <span class="brand">rgcs</span>
    <span class="pill" data-state={ui.link}>{LINK_LABEL[ui.link] ?? ui.link}</span>
    <span class="kv"><b>RX</b> {ui.rxFps} fps</span>
    <span class="kv"><b>HUD</b> {ui.hudFps} fps</span>
    <span class="kv"><b>seq</b> {ui.seq < 0 ? '—' : ui.seq}</span>
    <span class="kv" class:warn={ui.drop > 0}><b>丢帧</b> {ui.drop}</span>
    <span class="kv"><b>字段</b> {ui.seen}</span>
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

  <section class="hud">
    <canvas bind:this={canvasEl}></canvas>
    {#if ui.link === 'disconnected' || ui.link === 'offline' || ui.link === 'reconnecting'}
      <div class="overlay">
        <strong>{LINK_LABEL[ui.link]}</strong>
        <span>{ui.detail || '等待后端 ws://127.0.0.1:8080/ws'}</span>
        <span class="hint">离线预览：在地址后加 ?mock=1</span>
      </div>
    {/if}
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
    /* iPad 上防止双击缩放打断拖拽，但保留单指滚动 */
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

  .hud {
    position: relative;
    width: 100%;
    /* dvh 跟随 iOS 地址栏收起，别用 vh（会留一条黑边把 HUD 压扁） */
    height: clamp(240px, 46dvh, 560px);
    flex: 0 0 auto;
  }
  canvas {
    display: block;
    width: 100%;
    height: 100%;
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
</style>

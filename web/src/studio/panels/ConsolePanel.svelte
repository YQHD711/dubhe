<script lang="ts">
  /**
   * MAVLink Console：通过 SERIAL_CONTROL 直通飞控 shell（ArduPilot nsh / PX4 nsh）。
   *
   * 服务端不做命令白名单：所有命令原样透传（只拒绝空命令与待发送队列已满）。
   *
   * 滚动行为：新输出到来时只有用户本来就在底部才自动跟随；
   * 用户上滑查看历史后保持位置，并给出「有新输出 ↓」提示，不再每 250 ms 把滚动条抢回底部。
   */
  import { onMount } from 'svelte';
  import { consoleState, requestConsoleClear, requestConsoleExec } from '../consoleFeed';
  import { isPx4Now } from '../autopilotStore.svelte';
  import { detectDshotShellCaps, isModernDshotShell } from '../dshotShell';

  interface ConsoleDenied {
    cmd: string;
    reason: string;
  }

  interface ConsoleSnap {
    text: string;
    denied: ConsoleDenied | null;
    error: string;
    available: boolean;
  }

  let snap = $state<ConsoleSnap>({
    text: '',
    denied: null,
    error: '',
    available: false
  });

  let input = $state('');
  let outEl: HTMLPreElement | undefined = $state();
  let follow = $state(true);
  let hasNew = $state(false);
  let prevText = '';

  const px4 = $derived(isPx4Now());
  const QUICK = $derived(
    px4
      ? ['help', 'dshot status', 'param show DSHOT*', 'param show PASSTHRU*', 'ver']
      : ['help', 'status', 'dmesg', 'param show ARMING_CHECK', 'mission', 'rally', 'fence']
  );
  // 从 dshot 模块打印的用法块识别出新版固件（≥ 1.18，只剩 start / telemetry / stop / status）
  const dshotModernFw = $derived(px4 && isModernDshotShell(detectDshotShellCaps(snap.text)));

  function sameDenied(a: ConsoleDenied | null, b: ConsoleDenied | null): boolean {
    if (a === b) return true;
    if (a === null || b === null) return false;
    return a.cmd === b.cmd && a.reason === b.reason;
  }

  function refresh(): void {
    // 只在内容真的变化时替换快照：否则 250 ms 一次的轮询会让滚动 effect 反复触发
    if (
      snap.text === consoleState.text &&
      snap.error === consoleState.error &&
      snap.available === consoleState.available &&
      sameDenied(snap.denied, consoleState.denied)
    ) {
      return;
    }
    snap = {
      text: consoleState.text,
      denied: consoleState.denied ? { ...consoleState.denied } : null,
      error: consoleState.error,
      available: consoleState.available
    };
  }

  function exec(): void {
    const c = input.trim();
    if (c === '') return;
    if (requestConsoleExec(c)) {
      input = '';
      refresh();
    }
  }

  function onScroll(): void {
    if (!outEl) return;
    const gap = outEl.scrollHeight - outEl.scrollTop - outEl.clientHeight;
    follow = gap <= 24;
    if (follow) hasNew = false;
  }

  function scrollToBottom(): void {
    if (outEl) outEl.scrollTop = outEl.scrollHeight;
    follow = true;
    hasNew = false;
  }

  onMount(() => {
    const timer = window.setInterval(refresh, 250);
    refresh();
    return () => window.clearInterval(timer);
  });

  $effect(() => {
    const text = snap.text;
    if (text === prevText || outEl === undefined) return;
    const old = prevText;
    prevText = text;
    if (text === '') {
      // 清屏：回到顶部并恢复自动跟随
      outEl.scrollTop = 0;
      follow = true;
      hasNew = false;
      return;
    }
    const appended = old !== '' && text.length >= old.length;
    if (appended) {
      if (follow) {
        outEl.scrollTop = outEl.scrollHeight;
        hasNew = false;
      } else {
        hasNew = true;
      }
    } else if (follow) {
      // 新会话/替换后的首段输出
      outEl.scrollTop = outEl.scrollHeight;
      hasNew = false;
    }
  });
</script>

<div class="cs">
  <div class="hdr">
    <b>MAVLink 控制台</b>
    <span class="dim">SERIAL_CONTROL · nsh</span>
    {#if !snap.available}<span class="dim">回放/离线：不可用</span>{/if}
    <span class="grow"></span>
    {#if !follow || hasNew}
      <button class="tb follow" onclick={scrollToBottom}>{hasNew ? '有新输出 ↓' : '回到底部 ↓'}</button>
    {:else}
      <span class="dim">自动滚动</span>
    {/if}
    <button
      class="tb"
      disabled={!snap.available}
      onclick={() => {
        requestConsoleClear();
        scrollToBottom();
        refresh();
      }}
    >
      清屏
    </button>
  </div>

  {#if snap.error}<div class="warn">{snap.error}</div>{/if}

  <pre class="out" bind:this={outEl} onscroll={onScroll}>{snap.text || '（暂无输出：输入命令后回车）'}</pre>

  {#if snap.denied}
    <div class="denied">
      <b>未发送</b>：{snap.denied.reason}
      {#if snap.denied.cmd}<code>{snap.denied.cmd}</code>{/if}
    </div>
  {/if}

  <div class="quick">
    {#each QUICK as q (q)}
      <button
        class="tb"
        disabled={!snap.available}
        onclick={() => {
          if (requestConsoleExec(q)) refresh();
        }}
      >
        {q}
      </button>
    {/each}
  </div>

  <div class="inrow">
    <input
      bind:value={input}
      placeholder={px4
        ? '输入任意 PX4 nsh 命令，如 dshot status / param show / param set / reboot'
        : '输入任意 nsh 命令，如 status / param show / param set / reboot'}
      onkeydown={(e) => {
        if (e.key === 'Enter') exec();
      }}
      disabled={!snap.available}
    />
    <button class="tb primary" onclick={exec} disabled={!snap.available}>发送</button>
  </div>

  <div class="note">
    所有命令原样经 <code>SERIAL_CONTROL</code> 直通飞控 shell（ArduPilot nsh / PX4
    nsh）：不做白名单、不需要二次确认，也没有撤销。
    <code>param set</code> / <code>reboot</code> / <code>format</code> 等会立即下发，请先核对命令内容。
    {#if px4}
      PX4 的 <code>dshot</code> 模块在 v1.18 起只保留 <code>dshot status</code> / <code>start</code> /
      <code>stop</code> / <code>telemetry</code>；蜂鸣 / 旋向 / 3D 请用「执行器」或「DShot 直通」面板里的
      <code>MAV_CMD_CONFIGURE_ACTUATOR(311)</code>，读取 / 调参电调请用「DShot 直通」的 4way 电调配置 （旧版 PX4 ≤ 1.17
      才提供 <code>dshot reverse</code> / <code>normal</code> / <code>save</code> /
      <code>beep1</code> / <code>esc_info</code>）。
    {/if}
  </div>
  {#if dshotModernFw}
    <div class="warn">
      当前固件的 <code>dshot</code> 模块只有 start / telemetry / stop / status（PX4 v1.18 起移除了 esc_info / beep1 /
      reverse / normal / save，旧命令会报 <code>unrecognized flag</code>）。
    </div>
  {/if}
</div>

<style>
  .cs {
    height: 100%;
    overflow: hidden;
    padding: 8px;
    font-size: 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .hdr {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .grow {
    flex: 1;
  }
  .dim {
    color: #5d7486;
    font-size: 11px;
  }
  .warn {
    font-size: 11px;
    color: #ff8f8f;
    background: #2a1414;
    border: 1px solid #4a1d1d;
    border-radius: 3px;
    padding: 4px 7px;
  }
  .out {
    flex: 1;
    min-height: 8rem;
    margin: 0;
    padding: 6px 8px;
    overflow: auto;
    background: #0b131a;
    border: 1px solid #16222d;
    border-radius: 4px;
    color: #cfe3f5;
    font-family: ui-monospace, monospace;
    font-size: 11px;
    line-height: 1.5;
    white-space: pre-wrap;
  }
  .denied code {
    color: #cfe3f5;
    font-family: ui-monospace, monospace;
  }
  .denied {
    background: #2a1414;
    border: 1px solid #4a1d1d;
    border-radius: 4px;
    padding: 6px 8px;
    color: #ff9b9b;
  }
  .quick {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .inrow {
    display: flex;
    gap: 4px;
  }
  .inrow input {
    flex: 1;
    padding: 3px 6px;
    background: #0a1218;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-family: ui-monospace, monospace;
    font-size: 12px;
  }
  .tb {
    padding: 2px 8px;
    background: #16222e;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-size: 11px;
    cursor: pointer;
  }
  .tb.primary {
    background: #173a2a;
    border-color: #24503a;
    color: #b8f0cf;
  }
  .tb:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .tb.follow {
    background: #1d3a52;
    border-color: #2f5f86;
    color: #cfe8ff;
  }
  .note {
    font-size: 11px;
    color: #5d7486;
    line-height: 1.6;
  }
</style>

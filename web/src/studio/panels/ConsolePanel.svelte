<script lang="ts">
  /**
   * MAVLink Console（受控）：通过 SERIAL_CONTROL 直通飞控 nsh。
   *
   * 因为 SERIAL_CONTROL 没有语义也没有撤销，所有命令先经服务端三档判定：
   *   放行 / 需二次确认 / 拒绝（原因原文展示）。
   */
  import { onMount } from 'svelte';
  import {
    confirmConsolePending,
    consoleState,
    dismissConsolePending,
    requestConsoleClear,
    requestConsoleExec
  } from '../consoleFeed';

  let snap = $state({
    text: '',
    pending: null as { cmd: string; reason: string } | null,
    denied: null as { cmd: string; reason: string } | null,
    error: '',
    available: false
  });

  let input = $state('');
  let outEl: HTMLPreElement | undefined = $state();

  function refresh(): void {
    snap = {
      text: consoleState.text,
      pending: consoleState.pending,
      denied: consoleState.denied,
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

  const QUICK = ['status', 'dmesg', 'param show ARMING_CHECK', 'mission', 'rally', 'fence'];

  onMount(() => {
    const timer = window.setInterval(refresh, 250);
    refresh();
    return () => window.clearInterval(timer);
  });

  $effect(() => {
    // 输出追加后滚到底部
    void snap.text;
    if (outEl) outEl.scrollTop = outEl.scrollHeight;
  });
</script>

<div class="cs">
  <div class="hdr">
    <b>MAVLink 控制台</b>
    <span class="dim">SERIAL_CONTROL · nsh</span>
    {#if !snap.available}<span class="dim">回放/离线：不可用</span>{/if}
    <span class="grow"></span>
    <button class="tb" onclick={() => requestConsoleClear()}>清屏</button>
  </div>

  {#if snap.error}<div class="warn">{snap.error}</div>{/if}

  <pre class="out" bind:this={outEl}>{snap.text || '（暂无输出：输入命令后回车）'}</pre>

  {#if snap.pending}
    <div class="confirm">
      <div>
        <b>需要二次确认</b>：{snap.pending.reason}
      </div>
      <code>{snap.pending.cmd}</code>
      <div class="btns">
        <button
          class="tb danger"
          onclick={() => {
            confirmConsolePending();
            refresh();
          }}
        >
          确认执行
        </button>
        <button
          class="tb"
          onclick={() => {
            dismissConsolePending();
            refresh();
          }}
        >
          取消
        </button>
      </div>
    </div>
  {/if}

  {#if snap.denied}
    <div class="denied">
      <b>已拒绝</b>：{snap.denied.reason}
      {#if snap.denied.cmd}<code>{snap.denied.cmd}</code>{/if}
    </div>
  {/if}

  <div class="quick">
    {#each QUICK as q (q)}
      <button
        class="tb"
        onclick={() => {
          requestConsoleExec(q);
          refresh();
        }}
      >
        {q}
      </button>
    {/each}
  </div>

  <div class="inrow">
    <input
      bind:value={input}
      placeholder="输入只读诊断命令，如 status / dmesg / param show XXX"
      onkeydown={(e) => {
        if (e.key === 'Enter') exec();
      }}
      disabled={!snap.available}
    />
    <button class="tb primary" onclick={exec} disabled={!snap.available}>发送</button>
  </div>

  <div class="note">
    命令先过白名单（只读诊断放行；改状态命令需二次确认；未知命令与含 ; | &gt; 等元字符一律拒绝）。
    <code>SERIAL_CONTROL</code> 直通 nsh、没有撤销，别在这里改参数。
  </div>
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
  .confirm {
    background: #2a2113;
    border: 1px solid #4a3a1d;
    border-radius: 4px;
    padding: 6px 8px;
    color: #d9a441;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .confirm code,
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
  .btns {
    display: flex;
    gap: 6px;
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
  .tb.danger {
    color: #ff9b9b;
  }
  .tb:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .note {
    font-size: 11px;
    color: #5d7486;
    line-height: 1.6;
  }
</style>

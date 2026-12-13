<script lang="ts">
  /**
   * 站内 AI 抽屉。
   *
   * 为什么是悬浮抽屉而不是一个面板：
   * 面板（studio/panels）是布局树里的一格，而 AI 问答是**跨面板**的临时动作
   * （问「刚才这段为什么抖」时人可能正停在曲线或参数页）。挂成固定层，
   * 不用改布局、不用改预设，也不用为它做序列化。
   *
   * 后端契约：POST /ai/ask { question, log? } -> { answer, model, context }
   * context 原样展示：飞手要能看到模型到底读了什么才敢信它。
   */
  import { onMount } from 'svelte';

  type AskResp = {
    answer?: string;
    model?: string;
    context?: unknown;
    error?: string;
  };

  let open = $state(false);
  let q = $state('');
  let logPath = $state('');
  let busy = $state(false);
  let answer = $state('');
  let model = $state('');
  let ctxJson = $state('');
  let err = $state('');
  let available: boolean | null = $state(null);
  let showCtx = $state(false);

  // 与 lib/ws.ts 同一套取法：URL 的 ?token= 优先，其次 localStorage
  function token(): string {
    const u = new URLSearchParams(location.search).get('token');
    if (u !== null && u !== '') return u;
    return localStorage.getItem('rgcs.token') ?? '';
  }

  async function refreshStatus(): Promise<void> {
    try {
      const r = await fetch('/ai/status');
      const j = (await r.json()) as { available?: boolean };
      available = j.available === true;
    } catch {
      available = null;
    }
  }

  onMount(() => {
    void refreshStatus();
  });

  async function ask(): Promise<void> {
    if (q.trim() === '' || busy) return;
    busy = true;
    err = '';
    answer = '';
    ctxJson = '';
    try {
      const r = await fetch('/ai/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-gcs-token': token() },
        body: JSON.stringify({ question: q, log: logPath.trim() === '' ? undefined : logPath.trim() })
      });
      const j = (await r.json()) as AskResp;
      if (j.error !== undefined) {
        err = j.error;
      } else {
        answer = j.answer ?? '';
        model = j.model ?? '';
        ctxJson = JSON.stringify(j.context, null, 2);
        if (answer === '') err = '模型返回了空回答';
      }
    } catch (e) {
      err = '请求失败：' + String(e);
    } finally {
      busy = false;
    }
  }
</script>

{#if open}
  <div class="drawer">
    <header>
      <strong>站内 AI</strong>
      <span class="badge" class:off={available === false}>
        {available === null ? '状态未知' : available ? '模型可用' : '未配置模型'}
      </span>
      <button class="x" onclick={() => (open = false)} title="收起">×</button>
    </header>

    {#if available === false}
      <p class="hint">
        设置环境变量 <code>RGCS_AI_KEY</code> 后重启 gcsd： 可选 <code>RGCS_AI_BASE</code> /
        <code>RGCS_AI_MODEL</code>。 不配也能用 MCP 工具，只是没有话术生成。
      </p>
    {/if}

    <textarea bind:value={q} placeholder="例如：这份日志里悬停为什么抖？相位裕度够吗？" rows="3"></textarea>
    <input bind:value={logPath} placeholder="可选：日志路径（如 data/logs/xxx.bin）" />

    <div class="row">
      <button class="go" onclick={ask} disabled={busy || q.trim() === ''}>
        {busy ? '分析中…' : '提问'}
      </button>
      {#if model !== ''}<span class="meta">{model}</span>{/if}
    </div>

    {#if err !== ''}
      <p class="err">{err}</p>
    {/if}
    {#if answer !== ''}
      <div class="ans">{answer}</div>
      {#if ctxJson !== ''}
        <button class="link" onclick={() => (showCtx = !showCtx)}>
          {showCtx ? '收起依据' : '查看模型看到的依据'}
        </button>
        {#if showCtx}<pre class="ctx">{ctxJson}</pre>{/if}
      {/if}
    {/if}
  </div>
{/if}

<button class="fab" class:on={open} onclick={() => (open = !open)} title="站内 AI"> AI </button>

<style>
  .fab {
    position: fixed;
    right: 18px;
    bottom: 18px;
    z-index: 60;
    width: 46px;
    height: 46px;
    border-radius: 23px;
    border: 1px solid #1d3a52;
    background: #0f2233;
    color: #7fc9ff;
    font:
      600 14px/1 system-ui,
      sans-serif;
    cursor: pointer;
    box-shadow: 0 4px 14px #0008;
  }
  .fab.on {
    background: #16405e;
    color: #dff1ff;
  }
  /*
    横屏手机（可用高度 400 上下）：46 px 的圆钮会盖住右下那一格面板的
    最后两行数据。压到 38 px 并贴边，面积少一半；它不是常用入口，
    真正要开的时候点得中就行。
  */
  @media (max-height: 520px) {
    .fab {
      width: 38px;
      height: 38px;
      right: 10px;
      bottom: 10px;
      border-radius: 19px;
      font-size: 12px;
      opacity: 0.9;
    }
    .drawer {
      right: 10px;
      bottom: 54px;
      max-height: min(80vh, 640px);
    }
  }
  .drawer {
    position: fixed;
    right: 18px;
    bottom: 76px;
    z-index: 60;
    width: min(460px, calc(100vw - 36px));
    max-height: min(70vh, 640px);
    overflow: auto;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
    border-radius: 10px;
    border: 1px solid #1d3a52;
    background: #0b1723;
    color: #cfe3f3;
    font:
      13px/1.5 system-ui,
      sans-serif;
    box-shadow: 0 12px 40px #000a;
  }
  header {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  header strong {
    flex: 1;
  }
  .badge {
    font-size: 11px;
    padding: 1px 6px;
    border-radius: 8px;
    background: #13361f;
    color: #7fe0a0;
  }
  .badge.off {
    background: #3a2020;
    color: #f09a9a;
  }
  .x {
    background: none;
    border: none;
    color: #7d97ab;
    font-size: 18px;
    cursor: pointer;
    line-height: 1;
  }
  textarea,
  input {
    width: 100%;
    box-sizing: border-box;
    background: #071019;
    border: 1px solid #1d3a52;
    border-radius: 6px;
    color: #dff1ff;
    font: inherit;
    padding: 6px 8px;
    resize: vertical;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .go {
    background: #1b4a6b;
    border: 1px solid #2a6b96;
    color: #dff1ff;
    border-radius: 6px;
    padding: 6px 14px;
    cursor: pointer;
    font: inherit;
  }
  .go:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .meta {
    font-size: 11px;
    color: #7d97ab;
  }
  .hint {
    margin: 0;
    font-size: 12px;
    color: #c8a86a;
  }
  .hint code {
    background: #14202c;
    padding: 0 3px;
    border-radius: 3px;
  }
  .err {
    margin: 0;
    color: #f09a9a;
  }
  .ans {
    white-space: pre-wrap;
    background: #0e1e2b;
    border: 1px solid #17324a;
    border-radius: 6px;
    padding: 8px 10px;
  }
  .link {
    align-self: flex-start;
    background: none;
    border: none;
    color: #6fb3e0;
    cursor: pointer;
    padding: 0;
    font: inherit;
    text-decoration: underline;
  }
  .ctx {
    max-height: 240px;
    overflow: auto;
    background: #071019;
    border: 1px solid #17324a;
    border-radius: 6px;
    padding: 8px;
    font:
      11px/1.4 ui-monospace,
      monospace;
    color: #9fc0d6;
  }
</style>

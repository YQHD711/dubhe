<script lang="ts">
  /**
   * 设置抽屉：MCP 开关、agent 自主级别、AI 端点与模型、推流频率。
   *
   * 只提交**改动过的字段**（后端的 POST /settings 是局部补丁语义）：
   * 少传一个字段不该把自主级别重置成 read-only。
   */
  import { onMount } from 'svelte';

  type Settings = {
    mcp_enabled?: boolean;
    autonomy?: string;
    ai_model?: string;
    ai_base_url?: string;
    push_hz?: number;
    agent_present?: boolean;
    tool_count?: number;
    ai_key_present?: boolean;
    settings_path?: string;
    error?: string;
  };

  let open = $state(false);
  let st = $state<Settings>({});
  let msg = $state('');
  let err = $state('');
  let busy = $state(false);

  // 编辑副本：只有真的点「保存」才写回，避免边输入边落盘
  let draft = $state<Settings>({});

  function token(): string {
    const u = new URLSearchParams(location.search).get('token');
    if (u !== null && u !== '') return u;
    return localStorage.getItem('rgcs.token') ?? '';
  }

  async function load(): Promise<void> {
    try {
      const r = await fetch('/settings');
      const j = (await r.json()) as Settings;
      st = j;
      draft = { ...j };
      err = '';
    } catch (e) {
      err = '读取设置失败：' + String(e);
    }
  }

  onMount(() => {
    void load();
  });

  async function save(): Promise<void> {
    busy = true;
    err = '';
    msg = '';
    // 只发真正变了的字段
    const patch: Settings = {};
    if (draft.mcp_enabled !== st.mcp_enabled) patch.mcp_enabled = draft.mcp_enabled;
    if (draft.autonomy !== st.autonomy) patch.autonomy = draft.autonomy;
    if (draft.ai_model !== st.ai_model) patch.ai_model = draft.ai_model;
    if (draft.ai_base_url !== st.ai_base_url) patch.ai_base_url = draft.ai_base_url;
    if (draft.push_hz !== st.push_hz) patch.push_hz = draft.push_hz;
    if (Object.keys(patch).length === 0) {
      msg = '没有改动';
      busy = false;
      return;
    }
    try {
      const r = await fetch('/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-gcs-token': token() },
        body: JSON.stringify(patch)
      });
      const j = (await r.json()) as Settings & { ok?: boolean };
      if (j.ok !== true) {
        err = j.error ?? '保存失败';
      } else {
        msg = '已保存（推流频率等部分项需重启 gcsd 才完全生效）';
        await load();
      }
    } catch (e) {
      err = '保存失败：' + String(e);
    } finally {
      busy = false;
    }
  }
</script>

{#if open}
  <div class="drawer">
    <header>
      <strong>设置</strong>
      <button class="x" onclick={() => (open = false)} title="收起">×</button>
    </header>

    <section>
      <h4>MCP 服务</h4>
      <label class="row">
        <input type="checkbox" bind:checked={draft.mcp_enabled} />
        <span>对外提供 /mcp（关闭后外部 agent 一律 404）</span>
      </label>
      <p class="kv">
        工具数 {st.tool_count ?? '—'} · agent 上下文 {st.agent_present ? '已挂载' : '未挂载'}
      </p>
      <label class="field">
        <span>自主级别</span>
        <select bind:value={draft.autonomy}>
          <option value="read-only">read-only（危险动作必须人工确认）</option>
          <option value="write">write（等同 read-only：允许写，危险仍要确认）</option>
          <option value="full">full（跳过确认令牌，无人值守用）</option>
        </select>
      </label>
      {#if draft.autonomy === 'full'}
        <p class="warn">full 会跳过起飞/降落/电机测试的确认令牌。只在自动化台架或模拟器上用。</p>
      {/if}
    </section>

    <section>
      <h4>站内 AI</h4>
      <p class="kv">
        密钥：{st.ai_key_present ? '已在环境变量里配置' : '未配置（设 RGCS_AI_KEY 后重启）'}
      </p>
      <label class="field">
        <span>模型</span>
        <input bind:value={draft.ai_model} placeholder="留空用环境变量或默认" />
      </label>
      <label class="field">
        <span>端点</span>
        <input bind:value={draft.ai_base_url} placeholder="https://api.openai.com/v1" />
      </label>
      <p class="kv">
        密钥不在这里填：写进配置文件会让它跟着 data/ 被同步、备份、发出去。
      </p>
    </section>

    <section>
      <h4>推送</h4>
      <label class="field">
        <span>数据帧频率 (Hz)</span>
        <input type="number" min="1" max="120" bind:value={draft.push_hz} />
      </label>
    </section>

    <div class="row">
      <button class="go" onclick={save} disabled={busy}>{busy ? '保存中…' : '保存'}</button>
      {#if msg !== ''}<span class="ok">{msg}</span>{/if}
    </div>
    {#if err !== ''}<p class="err">{err}</p>{/if}
    <p class="kv path">{st.settings_path ?? ''}</p>
  </div>
{/if}

<button class="fab" class:on={open} onclick={() => (open = !open)} title="设置">⚙</button>

<style>
  .fab {
    position: fixed;
    right: 74px;
    bottom: 18px;
    z-index: 60;
    width: 46px;
    height: 46px;
    border-radius: 23px;
    border: 1px solid #1d3a52;
    background: #0f2233;
    color: #9fc0d6;
    font: 18px/1 system-ui, sans-serif;
    cursor: pointer;
    box-shadow: 0 4px 14px #0008;
  }
  .fab.on {
    background: #16405e;
    color: #dff1ff;
  }
  .drawer {
    position: fixed;
    right: 18px;
    bottom: 76px;
    z-index: 60;
    width: min(440px, calc(100vw - 36px));
    max-height: min(76vh, 680px);
    overflow: auto;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
    border-radius: 10px;
    border: 1px solid #1d3a52;
    background: #0b1723;
    color: #cfe3f3;
    font: 13px/1.5 system-ui, sans-serif;
    box-shadow: 0 12px 40px #000a;
  }
  header {
    display: flex;
    align-items: center;
  }
  header strong {
    flex: 1;
  }
  .x {
    background: none;
    border: none;
    color: #7d97ab;
    font-size: 18px;
    cursor: pointer;
    line-height: 1;
  }
  section {
    border-top: 1px solid #142533;
    padding-top: 8px;
  }
  h4 {
    margin: 0 0 6px;
    font-size: 12px;
    font-weight: 600;
    color: #7fc9ff;
    letter-spacing: 0.04em;
  }
  .field {
    display: grid;
    grid-template-columns: 96px 1fr;
    align-items: center;
    gap: 8px;
    margin: 4px 0;
  }
  .field span {
    color: #8aa4bb;
    font-size: 12px;
  }
  input[type='text'],
  input:not([type]),
  input[type='number'],
  select {
    width: 100%;
    box-sizing: border-box;
    background: #071019;
    border: 1px solid #1d3a52;
    border-radius: 6px;
    color: #dff1ff;
    font: inherit;
    padding: 5px 8px;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .kv {
    margin: 4px 0;
    font-size: 11.5px;
    color: #7d97ab;
  }
  .kv.path {
    word-break: break-all;
    opacity: 0.7;
  }
  .warn {
    margin: 4px 0 0;
    font-size: 12px;
    color: #f0a85a;
  }
  .ok {
    font-size: 12px;
    color: #7fe0a0;
  }
  .err {
    margin: 0;
    color: #f09a9a;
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
  }
</style>

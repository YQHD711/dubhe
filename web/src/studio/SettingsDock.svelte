<script lang="ts">
  /**
   * 设置抽屉：MCP 开关、agent 自主级别、AI 端点与模型、推流频率。
   *
   * 界面里刻意写了不少**说明文字**：这几项改错的后果不对称 ——
   * 自主级别调到 full 会跳过起飞确认，AI 密钥写进配置文件会跟着 data/ 被同步出去。
   * 说明放在控件旁边，而不是写进 README，因为改设置的人不会去翻文档。
   *
   * 只提交**改动过的字段**（后端 POST /settings 是局部补丁语义）：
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

  const AUTONOMY: Record<string, { label: string; hint: string; tone: string }> = {
    'read-only': {
      label: 'read-only',
      hint: '只读工具随时可用；起飞、降落、解锁、电机测试这些会要一个 60 秒有效的一次性令牌，由人在站内点确认。默认值。',
      tone: 'ok'
    },
    write: {
      label: 'write',
      hint: '与 read-only 相同：参数写入、切链路放行，危险动作仍要人工确认。留这一档是为了让「允许写」和「允许动飞机」分开表达。',
      tone: 'ok'
    },
    full: {
      label: 'full',
      hint: '跳过确认令牌，agent 可以直接起飞、降落、转电机。只在模拟器或拆桨的台架上用；真机上一旦模型判断错，没有任何一步会拦住它。',
      tone: 'bad'
    }
  };

  let open = $state(false);
  let st = $state<Settings>({});
  let msg = $state('');
  let err = $state('');
  let busy = $state(false);
  let copied = $state(false);
  let showAdvanced = $state(false);

  // 编辑副本：只有真的点「保存」才写回，避免边输入边落盘
  let draft = $state<Settings>({});

  function token(): string {
    const u = new URLSearchParams(location.search).get('token');
    if (u !== null && u !== '') return u;
    return localStorage.getItem('rgcs.token') ?? '';
  }

  const mcpEndpoint = (): string => location.origin + '/mcp';
  const hasToken = (): boolean => token() !== '';

  async function copyEndpoint(): Promise<void> {
    try {
      await navigator.clipboard.writeText(mcpEndpoint());
      copied = true;
      setTimeout(() => (copied = false), 1500);
    } catch {
      copied = false;
    }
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
        msg = '已保存。MCP 开关与自主级别立即生效；推流频率要重启 gcsd。';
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

    <!-- ------------------------------------------------ MCP -->
    <section>
      <h4>MCP 服务</h4>
      <label class="row">
        <input type="checkbox" bind:checked={draft.mcp_enabled} />
        <span>对外提供 /mcp</span>
      </label>
      <p class="hint">
        开启后外部 agent（Claude Code / Codex CLI / 自建编排器）可以调用
        {st.tool_count ?? 15} 个工具：读快照与日志、查改参数、切链路、发命令。
        关闭后该端点直接返回 404，站内其它功能不受影响。
      </p>

      <div class="endpoint">
        <code>{mcpEndpoint()}</code>
        <button class="mini" onclick={copyEndpoint}>{copied ? '已复制' : '复制'}</button>
      </div>
      <p class="hint">
        请求头需要 <code>x-gcs-token</code>{hasToken() ? '（本页地址里带了 token）' : '（当前未设 token，仅回环可用）'}。
        token 放在请求头而不是 URL 参数：客户端会把 URL 写进它的配置文件并可能同步到云端。
      </p>
      <p class="kv">agent 上下文：{st.agent_present ? '已挂载（能读实时遥测）' : '未挂载（只读离线数据）'}</p>

      <label class="field">
        <span>自主级别</span>
        <select bind:value={draft.autonomy}>
          <option value="read-only">read-only</option>
          <option value="write">write</option>
          <option value="full">full</option>
        </select>
      </label>
      {#if AUTONOMY[draft.autonomy ?? 'read-only']}
        <p class="hint" class:bad={AUTONOMY[draft.autonomy ?? 'read-only'].tone === 'bad'}>
          {AUTONOMY[draft.autonomy ?? 'read-only'].hint}
        </p>
      {/if}
    </section>

    <!-- ------------------------------------------------ AI -->
    <section>
      <h4>站内 AI</h4>
      <p class="kv" class:bad={!st.ai_key_present}>
        密钥：{st.ai_key_present ? '已在环境变量里配置' : '未配置 —— 站内 AI 会返回 503，MCP 工具不受影响'}
      </p>
      <p class="hint">
        密钥只能从环境变量读，本页不提供输入框：写进 data/settings.json 会让它跟着
        data/ 一起被同步、备份、发出去。设置完重启 gcsd：
      </p>
      <pre class="env">RGCS_AI_KEY   必填
RGCS_AI_BASE  可选，默认 https://api.openai.com/v1
RGCS_AI_MODEL 可选，默认 gpt-4o-mini</pre>

      <label class="field">
        <span>模型</span>
        <input bind:value={draft.ai_model} placeholder="留空 = 用环境变量或默认" />
      </label>
      <label class="field">
        <span>端点</span>
        <input bind:value={draft.ai_base_url} placeholder="https://api.openai.com/v1" />
      </label>
      <p class="hint">
        回答问题前后端会先跑 tuning.analyze 与 log.brief，把结果整块交给模型；
        模型只做叙述，数字都由工具算。回答下面能展开「模型看到的依据」。
      </p>
    </section>

    <!-- ------------------------------------------------ 推送 -->
    <section>
      <h4>数据推送</h4>
      <label class="field">
        <span>帧频率 (Hz)</span>
        <input type="number" min="1" max="120" bind:value={draft.push_hz} />
      </label>
      <p class="hint">
        影响遥测帧的推送频率（1–120 Hz，越界会归到 20）。**改完要重启 gcsd** ——
        推送任务在启动时就按这个值建好了。
      </p>
    </section>

    <div class="row">
      <button class="go" onclick={save} disabled={busy}>{busy ? '保存中…' : '保存'}</button>
      {#if msg !== ''}<span class="ok">{msg}</span>{/if}
    </div>
    {#if err !== ''}<p class="err">{err}</p>{/if}

    <button class="adv" onclick={() => (showAdvanced = !showAdvanced)}>
      {showAdvanced ? '收起文件与路径' : '文件与路径'}
    </button>
    {#if showAdvanced}
      <p class="kv path">设置文件：{st.settings_path ?? 'data/settings.json'}</p>
      <p class="kv path">审计记录：同目录下 agent-audit.jsonl（每次工具调用一行）</p>
    {/if}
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
  /* 横屏手机：与 AiDock 一样缩到 38 px，两个钮并排贴右下（理由见 AiDock） */
  @media (max-height: 520px) {
    .fab {
      width: 38px;
      height: 38px;
      right: 56px;
      bottom: 10px;
      border-radius: 19px;
      font-size: 15px;
      opacity: 0.9;
    }
    .drawer {
      right: 10px;
      bottom: 54px;
      max-height: min(84vh, 720px);
    }
  }
  .drawer {
    position: fixed;
    right: 18px;
    bottom: 76px;
    z-index: 60;
    width: min(460px, calc(100vw - 36px));
    max-height: min(78vh, 720px);
    overflow: auto;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
    border-radius: 10px;
    border: 1px solid #1d3a52;
    background: #0b1723;
    color: #cfe3f3;
    font: 13px/1.55 system-ui, sans-serif;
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
    grid-template-columns: 92px 1fr;
    align-items: center;
    gap: 8px;
    margin: 6px 0 2px;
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
    opacity: 0.75;
  }
  .kv.bad {
    color: #f0a85a;
  }
  .hint {
    margin: 4px 0 6px;
    font-size: 11.5px;
    line-height: 1.6;
    color: #6f8ba1;
  }
  .hint.bad {
    color: #f0a85a;
  }
  .hint code,
  .endpoint code {
    background: #14202c;
    padding: 0 3px;
    border-radius: 3px;
    font: 11px/1.4 ui-monospace, monospace;
    color: #9fc0d6;
  }
  .endpoint {
    display: flex;
    align-items: center;
    gap: 8px;
    background: #071019;
    border: 1px solid #1d3a52;
    border-radius: 6px;
    padding: 5px 8px;
    margin: 4px 0;
  }
  .endpoint code {
    flex: 1;
    background: none;
    padding: 0;
    word-break: break-all;
  }
  .mini {
    background: #16324a;
    border: 1px solid #24506f;
    color: #cfe3f3;
    border-radius: 5px;
    padding: 2px 8px;
    font: 11px/1.4 system-ui, sans-serif;
    cursor: pointer;
    white-space: nowrap;
  }
  .env {
    margin: 4px 0 6px;
    padding: 6px 8px;
    background: #071019;
    border: 1px solid #17324a;
    border-radius: 6px;
    font: 11px/1.5 ui-monospace, monospace;
    color: #9fc0d6;
    overflow-x: auto;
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
  .adv {
    align-self: flex-start;
    background: none;
    border: none;
    color: #6fb3e0;
    cursor: pointer;
    padding: 0;
    font: inherit;
    text-decoration: underline;
    text-decoration-color: #2a4d66;
  }
</style>

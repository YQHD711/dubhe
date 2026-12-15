<script lang="ts">
  /**
   * MAVLink 签名面板（proto/signing.md）：签名配置 + 实时签名状态 + 离线原始帧验签器。
   * 实时状态来自 signingFeed 单例（普通对象，不走响应式）：这里每 250 ms 镜像一次。
   * 离线验签只把 frame_hex / key_hex 随本次请求发给本机 gcsd；密钥不写入 localStorage。
   * 配置区读写 /settings 的签名子集（与 SettingsDock 同一后端口径）；不负责给飞控下发密钥。
   */
  import { onMount } from 'svelte';
  import {
    buildSigningConfigPatch,
    isValidSigningKeyHex,
    requestSigningGet,
    requestSigningVerify,
    signingBadge,
    signingState,
    signingTimestampToUnixMs,
    type SigningState,
    type SigningVerifyResult
  } from '../signingFeed';

  const REFRESH_MS = 250;

  interface View extends SigningState {
    badge: { label: string; tone: 'ok' | 'warn' | 'bad' | 'muted' };
  }

  function snapshot(): View {
    return { ...signingState, badge: signingBadge(signingState) };
  }

  let view = $state<View>(snapshot());

  interface SigningSettingsResponse {
    mavlink_signing_enabled?: boolean;
    mavlink_signing_key_set?: boolean;
    mavlink_signing_allow_unsigned?: boolean;
    mavlink_signing_link_id?: number;
    signing_reconnect?: boolean;
    ok?: boolean;
    error?: string;
  }

  interface ConfigDraft {
    enabled: boolean;
    allowUnsigned: boolean;
    linkId: number;
    keySet: boolean;
  }

  let cfg = $state<ConfigDraft>({ enabled: false, allowUnsigned: false, linkId: 0, keySet: false });
  let cfgLoaded = $state(false);
  let cfgKeyInput = $state('');
  let cfgKeyClear = $state(false);
  let cfgShowKey = $state(false);
  let cfgBusy = $state(false);
  let cfgError = $state('');
  let cfgMsg = $state('');

  function token(): string {
    const u = new URLSearchParams(location.search).get('token');
    if (u !== null && u !== '') return u;
    return localStorage.getItem('rgcs.token') ?? '';
  }

  /** 读取本机 /settings 的签名子集；密钥永不回显，输入框重置为空（留空=保持不变）。 */
  async function loadConfig(clearMessage = false): Promise<void> {
    try {
      const r = await fetch('/settings');
      const j = (await r.json()) as SigningSettingsResponse;
      if (!r.ok) throw new Error(j.error ?? 'HTTP ' + String(r.status));
      const linkId =
        typeof j.mavlink_signing_link_id === 'number' && Number.isInteger(j.mavlink_signing_link_id)
          ? j.mavlink_signing_link_id
          : 0;
      cfg = {
        enabled: j.mavlink_signing_enabled === true,
        allowUnsigned: j.mavlink_signing_allow_unsigned === true,
        linkId,
        keySet: j.mavlink_signing_key_set === true
      };
      cfgKeyInput = '';
      cfgKeyClear = false;
      cfgError = '';
      if (clearMessage) cfgMsg = '';
      cfgLoaded = true;
    } catch (e) {
      cfgError = '读取签名配置失败：' + String(e);
    }
  }

  async function reloadConfig(): Promise<void> {
    cfgMsg = '';
    await loadConfig(true);
  }

  /** 保存签名配置；只提交签名子集补丁，不触碰设置页的其它字段。 */
  async function saveConfig(): Promise<void> {
    if (cfgBusy) return;
    cfgError = '';
    cfgMsg = '';
    const built = buildSigningConfigPatch(cfg, cfgKeyInput, cfgKeyClear);
    if (!built.ok) {
      cfgError = built.error;
      return;
    }
    cfgBusy = true;
    try {
      const r = await fetch('/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-gcs-token': token() },
        body: JSON.stringify(built.patch)
      });
      const j = (await r.json()) as SigningSettingsResponse;
      if (j.ok !== true) {
        cfgError = j.error ?? '保存失败';
        return;
      }
      const reconnect = j.signing_reconnect === true;
      cfgKeyInput = '';
      cfgKeyClear = false;
      cfgShowKey = false;
      await loadConfig(false);
      cfgMsg = reconnect
        ? '签名配置已保存：后端正在自动重连链路，重连完成后生效。'
        : '签名配置已保存：将在下一次建链/重连后生效（未连接时）。';
      if (view.available) requestSigningGet();
    } catch (e) {
      cfgError = '保存失败：' + String(e);
    } finally {
      cfgBusy = false;
    }
  }

  onMount(() => {
    void loadConfig();
    const refresh = (): void => {
      view = snapshot();
    };
    refresh();
    const timer = window.setInterval(refresh, REFRESH_MS);
    return () => window.clearInterval(timer);
  });

  // 演示向量：密钥全为 0xA5（仅用于界面演示，绝不是任何真实飞控的密钥）。
  // 帧是一条用该密钥签名的 ATTITUDE（msgid=30，sysid=1，compid=1，link_id=7）。
  const DEMO_KEY = 'a5'.repeat(32);
  const DEMO_FRAME =
    'fd1c01000701011e000039300000cdcccc3dcdcc4cbe9a99993e0ad7233c0ad7a33c8fc2f53c227607e5e2c60b4f226929c37fb2d7';

  let frameHex = $state('');
  let keyHex = $state('');
  let showKey = $state(false);
  let busy = $state(false);
  let verifyError = $state('');
  let result = $state<SigningVerifyResult | null>(null);

  const verdict = $derived.by(() => {
    if (result === null) return null;
    if (!result.signed) {
      return {
        tone: 'warn' as const,
        label: '未签名帧',
        text: 'IFLAG_SIGNED 未置位：这条帧没有签名，无法做签名验证。'
      };
    }
    if (result.valid) {
      return { tone: 'ok' as const, label: '签名有效', text: 'SHA-256/48 与提供的密钥匹配，帧内容自签名后未被改动。' };
    }
    return {
      tone: 'bad' as const,
      label: '签名无效',
      text: '与提供的密钥不匹配：可能密钥不对，或帧内容 / 签名被改动。'
    };
  });

  const stateLabel = $derived.by(() => {
    switch (view.state) {
      case 'signed':
        return '已收到合法签名帧';
      case 'unsigned':
        return '已启用 · 当前只收到放行的未签名帧';
      case 'rejected':
        return '已启用 · 收到的帧被拒';
      case 'waiting':
        return '已启用 · 尚未收到飞控帧';
      default:
        return '未启用';
    }
  });

  function hex2(n: number): string {
    return n.toString(16).padStart(2, '0').toUpperCase();
  }

  function msgIdText(id: number): string {
    return id + '（0x' + id.toString(16).toUpperCase().padStart(3, '0') + '）';
  }

  function timestampText(ts: number): string {
    const ms = signingTimestampToUnixMs(ts);
    if (ms === null) return '—';
    const d = new Date(ms);
    return d.toLocaleString('zh-CN', { hour12: false }) + '（本机时区）';
  }

  function fillDemo(tamper: boolean): void {
    const bytes: string[] = DEMO_FRAME.match(/../g) ?? [];
    if (tamper) {
      // 改第一个载荷字节（第 10 字节，下标从 0 起），签名保持不变 → 必须验签失败。
      const b = parseInt(bytes[10], 16) ^ 0x01;
      bytes[10] = b.toString(16).padStart(2, '0');
    }
    frameHex = bytes.join('');
    keyHex = DEMO_KEY;
    verifyError = '';
    result = null;
  }

  function clearVerify(): void {
    frameHex = '';
    keyHex = '';
    verifyError = '';
    result = null;
  }

  async function submitVerify(): Promise<void> {
    if (busy) return;
    verifyError = '';
    result = null;
    if (frameHex.trim() === '') {
      verifyError = '请先粘贴一条 MAVLink v2 帧的十六进制';
      return;
    }
    if (!isValidSigningKeyHex(keyHex)) {
      verifyError = '签名密钥必须是 64 位十六进制（0-9 a-f，可含 A-F），且不能全为 0';
      return;
    }
    busy = true;
    try {
      result = await requestSigningVerify(frameHex, keyHex);
      view = snapshot();
    } catch (e) {
      verifyError = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }
</script>

<div class="signing">
  <!-- ------------------------------------------------ 实时签名状态 -->
  <section class="card live" aria-label="实时签名状态">
    <div class="head">
      <span class="title">MAVLink 签名 · 实时状态</span>
      <span class="badge" data-tone={view.badge.tone}>{view.badge.label}</span>
      <button
        class="mini"
        type="button"
        disabled={!view.available}
        title="向 gcsd 要一次当前签名状态快照"
        onclick={() => requestSigningGet()}
      >
        刷新状态
      </button>
    </div>

    {#if !view.available}
      <div class="notice warn">控制通道未连接：等待页面与 gcsd 建立 WebSocket；离线验证器不可用。</div>
    {:else if !view.received}
      <div class="notice">等待服务端签名状态…</div>
    {:else if !view.enabled}
      <div class="notice">
        签名未启用：实时链路不签名、不验签。请在下方 <b>签名配置</b> 中配置并启用；离线验证器仍可使用。
      </div>
    {:else if view.error !== ''}
      <div class="notice bad">签名配置无效：{view.error}</div>
    {:else}
      <div class="notice" data-tone={view.state === 'signed' ? 'ok' : view.state === 'rejected' ? 'bad' : 'warn'}>
        {stateLabel}
      </div>
    {/if}

    <div class="facts">
      <span>出站 Link ID <b>{view.received ? view.linkId : '—'}</b></span>
      <span>
        模式 <b>
          {!view.received
            ? '—'
            : !view.enabled
              ? '未启用'
              : view.allowUnsigned
                ? '放行未签名帧'
                : '严格（拒收未签名帧）'}
        </b>
      </span>
      <span>密钥 <b>{view.keySet ? '已配置（不回显）' : '未配置'}</b></span>
    </div>

    <div class="counters" aria-label="实时签名计数">
      <div class="count">
        <span class="num" data-tone={view.rxSigned > 0 ? 'ok' : 'plain'}>{view.rxSigned}</span><span class="lbl">
          通过验签
        </span><span class="sub">rx_signed</span>
      </div>
      <div class="count">
        <span class="num" data-tone={view.rxUnsigned > 0 ? 'warn' : 'plain'}>{view.rxUnsigned}</span><span class="lbl">
          未签名放行
        </span><span class="sub">rx_unsigned</span>
      </div>
      <div class="count">
        <span class="num" data-tone={view.rxBad > 0 ? 'bad' : 'plain'}>{view.rxBad}</span><span class="lbl">
          校验失败 / 重放
        </span><span class="sub">rx_bad</span>
      </div>
      <div class="count">
        <span class="num" data-tone={view.rxRejected > 0 ? 'bad' : 'plain'}>{view.rxRejected}</span><span class="lbl">
          被拒收
        </span><span class="sub">rx_rejected</span>
      </div>
      <div class="count">
        <span class="num" data-tone={view.txSigned > 0 ? 'ok' : 'plain'}>{view.txSigned}</span><span class="lbl">
          已签发送
        </span><span class="sub">tx_signed</span>
      </div>
    </div>

    <div class="hint">
      实时链路按会话计数：启用签名后出站一律 v2 签名帧；入站带签名位的帧逐条验签并做流内防重放；
      <code>rx_bad</code> 包含坏密钥 / 篡改 / 重放。计数由 gcsd 每秒检查变化后广播。
    </div>
  </section>

  <!-- ------------------------------------------------ 签名配置 -->
  <section class="card config" aria-label="签名配置">
    <div class="head">
      <span class="title">签名配置 · 本机 RGCS</span>
      {#if cfgLoaded}
        <span class="badge" data-tone={cfg.enabled ? 'ok' : 'muted'}>
          {cfg.enabled ? '已保存：启用' : '已保存：未启用'}
        </span>
      {/if}
      <button
        class="mini"
        type="button"
        disabled={cfgBusy}
        title="重新读取 /settings 的签名配置（不保留未保存的编辑）"
        onclick={() => void reloadConfig()}
      >
        重新读取
      </button>
    </div>

    {#if !cfgLoaded}
      {#if cfgError !== ''}
        <div class="notice bad" role="alert">{cfgError}</div>
      {:else}
        <div class="notice">正在读取签名配置…</div>
      {/if}
    {:else}
      <div class="facts">
        <span>已保存 <b>{cfg.enabled ? '启用' : '未启用'}</b></span>
        <span>密钥 <b>{cfg.keySet ? '已保存（不回显）' : '未保存'}</b></span>
        <span>Link ID <b>{cfg.linkId}</b></span>
        <span>模式 <b>{cfg.allowUnsigned ? '放行未签名帧' : '严格'}</b></span>
      </div>

      <div class="cfg-grid">
        <label class="cfgcheck">
          <input type="checkbox" bind:checked={cfg.enabled} disabled={cfgBusy} />
          <span>启用 MAVLink v2 消息签名</span>
        </label>
        <label class="cfgcheck">
          <input type="checkbox" bind:checked={cfg.allowUnsigned} disabled={cfgBusy} />
          <span>允许未签名帧（含 MAVLink v1，安全性降低）</span>
        </label>
      </div>

      <div class="cfg-row">
        <label class="field grow">
          <span class="flabel">密钥（64 位十六进制 = 32 字节；留空表示保持已保存密钥）</span>
          <div class="keyrow">
            <input
              type={cfgShowKey ? 'text' : 'password'}
              bind:value={cfgKeyInput}
              disabled={cfgKeyClear || cfgBusy}
              autocomplete="off"
              spellcheck="false"
              placeholder={cfg.keySet ? '已设置，留空保持不变' : '64 位十六进制（32 字节）'}
            />
            <label class="showkey">
              <input type="checkbox" bind:checked={cfgShowKey} disabled={cfgKeyClear} /> 显示
            </label>
          </div>
        </label>
        <label class="field linkid">
          <span class="flabel">出站 Link ID (0–255)</span>
          <input type="number" min="0" max="255" step="1" bind:value={cfg.linkId} disabled={cfgBusy} />
        </label>
      </div>

      <div class="cfg-row between">
        <label class="cfgcheck">
          <input type="checkbox" bind:checked={cfgKeyClear} disabled={cfgBusy || !cfg.keySet} />
          <span>清除已保存的密钥（当前{cfg.keySet ? '已设置' : '未设置'}）</span>
        </label>
        <div class="actions">
          <button class="primary" type="button" disabled={cfgBusy} onclick={() => void saveConfig()}>
            {cfgBusy ? '保存中…' : '保存签名配置'}
          </button>
        </div>
      </div>

      {#if cfgError !== ''}<div class="vertext cfg-err" role="alert">{cfgError}</div>{/if}
      {#if cfgMsg !== ''}<div class="vertext cfg-ok" role="status">{cfgMsg}</div>{/if}

      <div class="hint">
        只写入本机 RGCS 的 <code>settings.json</code>（密钥只存本机，界面不回显、不写
        <code>localStorage</code>）。<b>飞控端必须配置同一 32 字节密钥</b>：PX4 1.18 通过
        <code>SETUP_SIGNING</code>，ArduPilot
        对应其签名配置。开启签名后默认严格模式会拒收未签名帧；飞控尚未配置同密钥时可能因无心跳反复重连，可临时勾选「允许未签名帧」逐步启用，但这会降低安全性。保存后若链路已连接，后端会自动重连生效；未连接时下一次建链生效；签名时间戳水位持久化在数据目录的
        <code>signing-state.json</code>，重启/时钟回退时不回退。
      </div>
    {/if}
  </section>

  <!-- ------------------------------------------------ 离线原始帧验签 -->
  <section class="card verifier" aria-label="离线原始帧验签">
    <div class="head">
      <span class="title">离线验签 · MAVLink v2 原始帧</span>
      <span class="tag">SHA-256 / 48</span>
    </div>

    <label class="field">
      <span class="flabel">原始帧十六进制（单帧，可含空格 / 换行；以 <code>FD</code> 开头）</span>
      <textarea
        bind:value={frameHex}
        rows="4"
        spellcheck="false"
        autocapitalize="off"
        autocomplete="off"
        placeholder="fd 1c 01 00 07 01 01 1e ...（完整一条签名帧，含帧头、载荷、CRC、link id、时间戳、6 字节签名）"
      ></textarea>
    </label>

    <label class="field">
      <span class="flabel">签名密钥（64 位十六进制 = 32 字节）</span>
      <div class="keyrow">
        <input
          type={showKey ? 'text' : 'password'}
          bind:value={keyHex}
          spellcheck="false"
          autocomplete="off"
          placeholder="64 位十六进制；不会保存或写入页面存储"
        />
        <label class="showkey"><input type="checkbox" bind:checked={showKey} /> 显示</label>
      </div>
    </label>

    <div class="actions">
      <button class="primary" type="button" disabled={busy} onclick={() => void submitVerify()}>
        {busy ? '验证中…' : '验证签名'}
      </button>
      <button class="mini" type="button" disabled={busy} onclick={() => fillDemo(false)}>填入有效示例</button>
      <button class="mini" type="button" disabled={busy} onclick={() => fillDemo(true)}>填入篡改示例</button>
      <button class="mini" type="button" disabled={busy} onclick={clearVerify}>清空</button>
    </div>

    {#if verifyError !== ''}
      <div class="verdict" data-tone="bad" role="alert">验证请求失败</div>
      <div class="vertext">{verifyError}</div>
    {:else if verdict !== null && result !== null}
      <div class="verdict" data-tone={verdict.tone} role="status">{verdict.label}</div>
      <div class="vertext">{verdict.text}</div>
      <div class="rows">
        <div class="row">
          <span class="k">发送方 system / component</span><span class="v">{result.sysid} / {result.compid}</span>
        </div>
        <div class="row">
          <span class="k">消息 ID / 序号</span><span class="v">{msgIdText(result.msgid)} · seq {result.sequence}</span>
        </div>
        <div class="row">
          <span class="k">载荷长度 / flags</span><span class="v">
            {result.payloadLen} B · incompat 0x{hex2(result.incompatFlags)} · compat 0x{hex2(result.compatFlags)}
          </span>
        </div>
        {#if result.signed}
          <div class="row"><span class="k">签名 link ID</span><span class="v">{result.linkId}</span></div>
          <div class="row">
            <span class="k">48-bit 时间戳</span><span class="v">
              {result.timestamp} ticks · {timestampText(result.timestamp)}
            </span>
          </div>
          <div class="row">
            <span class="k">帧内签名 (signature)</span><span class="v mono">{result.signature}</span>
          </div>
          <div class="row">
            <span class="k">重算签名 (computed)</span>
            <span class="v mono" data-tone={result.valid ? 'ok' : 'bad'}>{result.computedSignature}</span>
          </div>
        {:else}
          <div class="row">
            <span class="k">签名位</span><span class="v" data-tone="warn">未置位（不是签名帧）</span>
          </div>
        {/if}
      </div>
    {/if}

    <div class="hint">
      离线验证只比较 <b>SHA-256/48 签名</b> 是否与提供的密钥匹配，不检查 CRC-16、消息语义、时间戳新鲜度或重放；
      实时链路的验签、CRC 过滤与防重放由 <code>mav-core</code> 会话层完成。 示例使用的是公开的测试密钥（0xA5×32），切勿用于真实飞控；这里的密钥只用于本次请求，不持久化。
    </div>
  </section>
</div>

<style>
  .signing {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px;
    height: 100%;
    overflow: auto;
    color: #c9d7e2;
    font-size: 11px;
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px;
    background: #0d1922;
    border: 1px solid #1b2a36;
    border-radius: 4px;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .title {
    font-size: 12px;
    font-weight: 600;
    color: #d6e6f5;
  }
  .badge,
  .tag {
    padding: 1px 8px;
    border: 1px solid #2a3845;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    color: #9db2c4;
    background: #121b24;
  }
  .tag {
    margin-left: auto;
    color: #7fd3ff;
    border-color: #23506b;
    background: #0d2230;
  }
  .badge[data-tone='ok'] {
    color: #35d07f;
    border-color: #1f6b43;
    background: #0f2419;
  }
  .badge[data-tone='warn'] {
    color: #f0b429;
    border-color: #6b5421;
    background: #241d0f;
  }
  .badge[data-tone='bad'] {
    color: #ff6b6b;
    border-color: #6b2128;
    background: #2a1216;
  }
  .notice {
    padding: 4px 7px;
    border-radius: 3px;
    border: 1px solid #24303d;
    background: #121b24;
    color: #9db2c4;
    line-height: 1.55;
  }
  .notice.warn,
  .notice[data-tone='warn'] {
    color: #f0b429;
    border-color: #4a3d1c;
    background: #1f1a0d;
  }
  .notice.bad,
  .notice[data-tone='bad'] {
    color: #ff6b6b;
    border-color: #6b2128;
    background: #2a1216;
  }
  .notice[data-tone='ok'] {
    color: #35d07f;
    border-color: #1f6b43;
    background: #0f2419;
  }
  .facts {
    display: flex;
    gap: 14px;
    flex-wrap: wrap;
    color: #6c8399;
  }
  .facts b {
    color: #cfe3f5;
    font-weight: 600;
  }
  .counters {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(108px, 1fr));
    gap: 6px;
  }
  .count {
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 5px 7px;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    background: #0a131b;
  }
  .num {
    font-size: 18px;
    font-weight: 700;
    line-height: 1.2;
    color: #cfe3f5;
    font-variant-numeric: tabular-nums;
  }
  .num[data-tone='ok'] {
    color: #35d07f;
  }
  .num[data-tone='warn'] {
    color: #f0b429;
  }
  .num[data-tone='bad'] {
    color: #ff6b6b;
  }
  .lbl {
    color: #9db2c4;
  }
  .sub {
    color: #536b80;
    font-size: 10px;
    font-family: ui-monospace, monospace;
  }
  .hint {
    font-size: 10px;
    line-height: 1.65;
    color: #6c8399;
  }
  .hint code,
  .field code {
    font-family: ui-monospace, monospace;
    color: #8fb6d1;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .flabel {
    color: #8aa4bb;
    line-height: 1.45;
  }
  textarea,
  input[type='text'],
  input[type='password'],
  input[type='number'] {
    width: 100%;
    box-sizing: border-box;
    background: #081118;
    color: #d6e6f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    padding: 5px 7px;
    font-size: 11px;
    font-family: ui-monospace, Consolas, monospace;
  }
  textarea {
    resize: vertical;
    min-height: 62px;
    overflow-wrap: anywhere;
    line-height: 1.5;
  }
  textarea:focus,
  input:focus {
    outline: 1px solid #3a8bb8;
    border-color: #3a8bb8;
  }
  .keyrow {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .cfg-grid {
    display: flex;
    gap: 6px 18px;
    flex-wrap: wrap;
  }
  .cfgcheck {
    display: flex;
    align-items: center;
    gap: 5px;
    color: #a9c0d3;
    line-height: 1.5;
  }
  .cfgcheck input {
    margin: 0;
    accent-color: #2f7ea8;
  }
  .cfg-row {
    display: flex;
    align-items: flex-end;
    gap: 10px;
    flex-wrap: wrap;
  }
  .cfg-row.between {
    align-items: center;
    justify-content: space-between;
  }
  .grow {
    flex: 1;
    min-width: 220px;
  }
  .linkid {
    flex: 0 0 auto;
    width: 150px;
  }
  .linkid .flabel {
    white-space: nowrap;
  }
  .cfg-err {
    color: #ff6b6b;
  }
  .cfg-ok {
    color: #35d07f;
  }
  .keyrow input {
    flex: 1;
    min-width: 0;
  }
  .showkey {
    display: flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
    color: #8aa4bb;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  button {
    font-size: 11px;
    border-radius: 3px;
    border: 1px solid #2a3d4e;
    background: #142230;
    color: #d6e6f5;
    padding: 4px 10px;
    cursor: pointer;
  }
  button:hover:not(:disabled) {
    background: #1b3145;
    border-color: #3a8bb8;
  }
  button:disabled {
    opacity: 0.55;
    cursor: default;
  }
  .primary {
    background: #12405c;
    border-color: #2f7ea8;
    font-weight: 600;
  }
  .primary:hover:not(:disabled) {
    background: #175575;
  }
  .mini {
    padding: 2px 8px;
    font-size: 10px;
    color: #a9c0d3;
  }
  .verdict {
    align-self: flex-start;
    padding: 2px 9px;
    border-radius: 3px;
    border: 1px solid #2a3845;
    background: #121b24;
    font-weight: 700;
    font-size: 12px;
  }
  .verdict[data-tone='ok'] {
    color: #35d07f;
    border-color: #1f6b43;
    background: #0f2419;
  }
  .verdict[data-tone='warn'] {
    color: #f0b429;
    border-color: #6b5421;
    background: #241d0f;
  }
  .verdict[data-tone='bad'] {
    color: #ff6b6b;
    border-color: #6b2128;
    background: #2a1216;
  }
  .vertext {
    color: #a9c0d3;
    line-height: 1.55;
  }
  .rows {
    display: flex;
    flex-direction: column;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    background: #0a131b;
    padding: 3px 7px;
  }
  .row {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 10px;
    padding: 2px 0;
    border-bottom: 1px solid #15222d;
  }
  .row:last-child {
    border-bottom: none;
  }
  .k {
    color: #5d7486;
    white-space: nowrap;
  }
  .v {
    color: #cfe3f5;
    text-align: right;
    overflow-wrap: anywhere;
  }
  .v[data-tone='ok'] {
    color: #35d07f;
  }
  .v[data-tone='bad'] {
    color: #ff6b6b;
  }
  .v[data-tone='warn'] {
    color: #f0b429;
  }
  .mono {
    font-family: ui-monospace, Consolas, monospace;
    letter-spacing: 0.3px;
  }
</style>

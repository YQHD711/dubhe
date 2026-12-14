<script lang="ts">
  /**
   * 串口直通 / DShot（BLHeli 4way）直通。
   *
   * 串口直通：MAVLink SERIAL_CONTROL 的 TELEM1/2、GPS1/2、SERIAL0..9 原始字节双向通道。
   * DShot 直通：ArduPilot AP_BLHeli 替代协议（BLHeli 4way，原始串口字节）——接口查询、
   * 电调扫描（DeviceReset + DeviceInitFlash）与通用 4way 请求。固件刷写/配置解析不在本面板内。
   */
  import { onMount } from 'svelte';
  import {
    passthroughState,
    requestPassthroughGet,
    requestSerialOpen,
    requestSerialClose,
    requestSerialClear,
    requestSerialSend,
    requestBlheliOpen,
    requestBlheliClose,
    requestBlheliRequest,
    onPassthroughFrame,
    bytesToHex,
    hexToBytes,
    textToBytes,
    decodeRxText,
    formatRxHex,
    type BlheliReplyFrame,
    type PassthroughFrame,
    type SerialPassthroughState
  } from '../passthroughFeed';

  interface SerialSnap {
    available: boolean;
    serial: SerialPassthroughState;
    rxLen: number;
    rxText: string;
    lastTx: string;
    serialError: string;
    serialNotice: string;
    blheliOpen: boolean;
    blheliPending: { id: number; cmd: number; address: number } | null;
    blheliError: string;
    lastReply: BlheliReplyFrame | null;
    info: { protocolVersion: number | null; interfaceName: string; firmware: string };
  }

  const DEVICES: { value: number; label: string }[] = [
    { value: 2, label: 'GPS1（设备号 2）' },
    { value: 3, label: 'GPS2（设备号 3）' },
    { value: 0, label: 'TELEM1（设备号 0）' },
    { value: 1, label: 'TELEM2（设备号 1）' },
    ...Array.from({ length: 10 }, (_, i) => ({ value: 100 + i, label: `SERIAL${i}（设备号 ${100 + i}）` }))
  ];

  type Tab = 'serial' | 'dshot';
  type DisplayMode = 'text' | 'hex';
  type SendEncoding = 'text' | 'hex';

  let tab = $state<Tab>('serial');
  let displayMode = $state<DisplayMode>('text');
  let localError = $state('');

  // ---- 串口直通表单 ----
  let dev = $state(2);
  let baud = $state(0);
  let ptTimeout = $state(0);
  let exclusive = $state(true);
  let sendInput = $state('');
  let sendEncoding = $state<SendEncoding>('text');
  let lineEnding = $state('\r\n');

  // ---- DShot / BLHeli 表单与扫描 ----
  let scanCount = $state(4);
  let scanning = $state(false);
  let querying = $state(false);
  let rawBusy = $state(false);
  let rawCmd = $state('31');
  let rawAddress = $state('0');
  let rawPayload = $state('');
  let rawTimeout = $state(800);
  interface ScanRow {
    ch: number;
    status: string;
    id: string;
    error: string;
  }
  let scanRows = $state<ScanRow[]>([]);

  let snap = $state<SerialSnap>(emptySnap());

  function emptySnap(): SerialSnap {
    return {
      available: false,
      serial: {
        open: false,
        device: 0,
        baud: 0,
        timeoutMs: 0,
        exclusive: true,
        txBytes: 0,
        rxBytes: 0,
        rxFrames: 0
      },
      rxLen: 0,
      rxText: '',
      lastTx: '',
      serialError: '',
      serialNotice: '',
      blheliOpen: false,
      blheliPending: null,
      blheliError: '',
      lastReply: null,
      info: { protocolVersion: null, interfaceName: '', firmware: '' }
    };
  }

  let rxList: number[] = [];
  function refresh(): void {
    const rx = passthroughState.rx;
    if (rx !== rxList) rxList = rx;
    const txLog = passthroughState.txLog;
    snap = {
      available: passthroughState.available,
      serial: { ...passthroughState.serial },
      rxLen: rx.length,
      rxText: displayMode === 'text' ? decodeRxText(rx) : formatRxHex(rx),
      lastTx: txLog.length > 0 ? txLog[txLog.length - 1].hex : '',
      serialError: passthroughState.serialError,
      serialNotice: passthroughState.serialNotice,
      blheliOpen: passthroughState.blheli.open,
      blheliPending: passthroughState.blheli.pending ? { ...passthroughState.blheli.pending } : null,
      blheliError: passthroughState.blheliError,
      lastReply: passthroughState.lastReply ? { ...passthroughState.lastReply } : null,
      info: { ...passthroughState.blheliInfo }
    };
  }

  function openSerial(): void {
    localError = '';
    if (!requestSerialOpen(dev, Math.trunc(baud), Math.trunc(ptTimeout), exclusive)) {
      localError = passthroughState.serialError || '发送失败';
    }
  }

  function closeSerial(): void {
    localError = '';
    requestSerialClose();
  }

  function clearSerial(): void {
    localError = '';
    requestSerialClear();
    refresh();
  }

  function sendSerial(): void {
    localError = '';
    let bytes: Uint8Array | null;
    if (sendEncoding === 'hex') {
      bytes = hexToBytes(sendInput);
      if (bytes === null) {
        localError = 'HEX 输入无效：需要偶数个十六进制字符（0-9 a-f，可带空格）';
        return;
      }
    } else {
      if (sendInput === '' && lineEnding === '') {
        localError = '没有可发送的数据';
        return;
      }
      bytes = textToBytes(sendInput, lineEnding);
    }
    if (!requestSerialSend(bytes)) {
      localError = passthroughState.serialError || '发送失败';
    }
    refresh();
  }

  function switchDisplay(mode: DisplayMode): void {
    displayMode = mode;
    refresh();
  }

  function toggleDshot(): void {
    localError = '';
    if (snap.blheliOpen) {
      requestBlheliClose();
    } else {
      scanRows = [];
      requestBlheliOpen();
    }
  }

  let reqSeq = 0;
  function nextId(): number {
    reqSeq += 1;
    return reqSeq;
  }

  function waitReply(id: number, timeoutMs: number): Promise<BlheliReplyFrame> {
    return new Promise((resolve) => {
      let done = false;
      let off: () => void = () => {};
      const timer = window.setTimeout(() => {
        finish({
          type: 'blheli.error',
          id,
          code: 'local_timeout',
          message: `等待回复超时（${timeoutMs} ms 内无应答）`
        });
      }, timeoutMs + 1500);
      function finish(r: BlheliReplyFrame): void {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        off();
        resolve(r);
      }
      off = onPassthroughFrame((f: PassthroughFrame) => {
        if ((f.type === 'blheli.reply' || f.type === 'blheli.error') && Number(f.id) === id) {
          finish(f as unknown as BlheliReplyFrame);
        } else if (f.type === 'blheli.state' && !f.open) {
          finish({ type: 'blheli.error', id, code: 'closed', message: '直通已关闭' });
        }
      });
    });
  }

  async function sendAndWait(
    cmd: number,
    address: number,
    payload: Uint8Array,
    timeoutMs: number
  ): Promise<BlheliReplyFrame> {
    const id = nextId();
    const pending = waitReply(id, timeoutMs);
    if (!requestBlheliRequest(id, cmd, address, bytesToHex(payload), timeoutMs)) {
      return {
        type: 'blheli.error',
        id,
        code: 'send_failed',
        message: passthroughState.blheliError || '发送失败（连接不可用）'
      };
    }
    const reply = await pending;
    refresh();
    return reply;
  }

  function replyError(r: BlheliReplyFrame): string {
    return r.type === 'blheli.error'
      ? (r.message ?? r.code ?? '超时')
      : r.ackText || `ACK 0x${(r.ack ?? 0).toString(16)}`;
  }

  async function queryInterface(): Promise<void> {
    if (querying || scanning || !snap.blheliOpen) return;
    localError = '';
    querying = true;
    try {
      for (const cmd of [0x31, 0x32, 0x33]) {
        const r = await sendAndWait(cmd, 0, new Uint8Array(), 800);
        if (r.type === 'blheli.error') {
          localError = `接口查询失败（cmd 0x${cmd.toString(16)}）：${replyError(r)}`;
          break;
        }
      }
    } finally {
      querying = false;
      refresh();
    }
  }

  function formatDeviceId(hex: string | undefined): string {
    const bytes = hexToBytes(hex ?? '') ?? new Uint8Array();
    return Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
      .join(' ');
  }

  async function scanEscs(): Promise<void> {
    if (scanning || querying || !snap.blheliOpen) return;
    localError = '';
    scanning = true;
    const count = Math.max(1, Math.min(8, Math.trunc(scanCount)));
    const rows: ScanRow[] = Array.from({ length: count }, (_, ch) => ({
      ch,
      status: '等待扫描…',
      id: '',
      error: ''
    }));
    scanRows = rows.map((r) => ({ ...r }));
    try {
      for (const row of rows) {
        if (!passthroughState.blheli.open) {
          row.status = '已中止';
          row.error = '直通已关闭';
          scanRows = rows.map((r) => ({ ...r }));
          break;
        }
        row.status = '复位到 bootloader…';
        scanRows = rows.map((r) => ({ ...r }));
        const reset = await sendAndWait(0x35, 0, new Uint8Array([row.ch]), 1200);
        if (reset.type === 'blheli.error' || !reset.ok) {
          row.status = '无响应';
          row.error = replyError(reset);
          scanRows = rows.map((r) => ({ ...r }));
          continue;
        }
        row.status = '读取设备签名…';
        scanRows = rows.map((r) => ({ ...r }));
        const init = await sendAndWait(0x37, 0, new Uint8Array([row.ch]), 4000);
        if (init.type === 'blheli.error') {
          row.status = init.ok === undefined ? '超时/无应答' : '未识别';
          row.error = replyError(init);
        } else if (!init.ok) {
          row.status = '未识别';
          row.error = replyError(init);
        } else {
          const id = formatDeviceId(init.payloadHex);
          if (id === '') {
            row.status = '已应答（无签名）';
          } else {
            row.status = '已识别';
            row.id = id;
          }
        }
        scanRows = rows.map((r) => ({ ...r }));
      }
    } finally {
      scanning = false;
      refresh();
    }
  }

  function parseIntStrict(s: string, max: number): number | null {
    const t = s.trim();
    if (!/^(0x[0-9a-fA-F]+|[0-9a-fA-F]+)$/.test(t)) return null;
    // 输入一律按十六进制解释（与界面上的“cmd（hex）”标注一致），不带 0x 前缀也按 hex 解析。
    const v = parseInt(t.replace(/^0x/i, ''), 16);
    if (!Number.isInteger(v) || v < 0 || v > max) return null;
    return v;
  }

  async function sendRaw(): Promise<void> {
    if (rawBusy || scanning || querying || !snap.blheliOpen) return;
    localError = '';
    const cmd = parseIntStrict(rawCmd, 0xff);
    const address = parseIntStrict(rawAddress, 0xffff);
    const payload = hexToBytes(rawPayload);
    if (cmd === null) {
      localError = '命令码无效：0x00–0xFF 的十六进制';
      return;
    }
    if (address === null) {
      localError = '地址无效：0x0000–0xFFFF 的十六进制';
      return;
    }
    if (payload === null) {
      localError = 'payload HEX 无效';
      return;
    }
    if (payload.length > 256) {
      localError = 'payload 超过 256 字节';
      return;
    }
    const timeout = Math.max(50, Math.min(10000, Math.trunc(rawTimeout)));
    rawBusy = true;
    try {
      const r = await sendAndWait(cmd, address, payload, timeout);
      if (r.type === 'blheli.error') localError = `请求失败：${replyError(r)}`;
    } finally {
      rawBusy = false;
      refresh();
    }
  }

  onMount(() => {
    refresh();
    requestPassthroughGet();
    const timer = window.setInterval(refresh, 250);
    return () => window.clearInterval(timer);
  });
</script>

<div class="pt">
  <div class="hdr">
    <b>串口 / DShot 直通</b>
    <div class="tabs">
      <button class="tb" class:on={tab === 'serial'} onclick={() => (tab = 'serial')}>串口直通</button>
      <button class="tb" class:on={tab === 'dshot'} onclick={() => (tab = 'dshot')}>DShot 直通（BLHeli 4way）</button>
    </div>
    <span class="grow"></span>
    {#if !snap.available}<span class="dim">回放/离线：不可用</span>{/if}
  </div>

  {#if !snap.available}
    <div class="warn">需要已连接的活链路（回放/离线状态不提供直通）。</div>
  {/if}

  {#if tab === 'serial'}
    <div class="row">
      <span class="badge" class:ok={snap.serial.open}>{snap.serial.open ? '串口直通中' : '未打开'}</span>
      <label>
        目标
        <select bind:value={dev} disabled={snap.serial.open || !snap.available}>
          {#each DEVICES as d (d.value)}
            <option value={d.value}>{d.label}</option>
          {/each}
        </select>
      </label>
      <label>
        波特率
        <input
          class="num"
          type="number"
          min="0"
          bind:value={baud}
          disabled={snap.serial.open}
          title="0 = 保持当前波特率"
        />
      </label>
      <label>
        超时 ms
        <input
          class="num"
          type="number"
          min="0"
          max="65535"
          bind:value={ptTimeout}
          disabled={snap.serial.open}
          title="数据片后等待回包的毫秒数；轮询帧固定 timeout=0"
        />
      </label>
      <label class="chk">
        <input type="checkbox" bind:checked={exclusive} disabled={snap.serial.open} /> 独占（EXCLUSIVE）
      </label>
      <span class="grow"></span>
      {#if snap.serial.open}
        <button class="tb danger" onclick={closeSerial} disabled={!snap.available}>关闭直通</button>
      {:else}
        <button class="tb primary" onclick={openSerial} disabled={!snap.available || snap.blheliOpen}>打开直通</button>
      {/if}
    </div>
    <div class="note">
      经 MAVLink <code>SERIAL_CONTROL</code> 转发所选端口的原始字节（ArduPilot 支持 TELEM1/TELEM2/GPS1/GPS2/SERIAL0–9）。
      波特率 0 表示保持飞控当前配置；打开后每 100 ms 轮询一次（零长度 RESPOND|MULTI 帧）。 直通会话中该端口上的原有协议（如
      GPS、遥测）会被占用，关闭后恢复。
    </div>
    {#if snap.serial.open}
      <div class="note">
        当前：设备 {snap.serial.device} · 波特率 {snap.serial.baud === 0 ? '保持' : snap.serial.baud} · 轮询回包超时 {snap
          .serial.timeoutMs} ms · {snap.serial.exclusive ? '独占' : '非独占'} · TX {snap.serial.txBytes} B · RX {snap
          .serial.rxBytes} B / {snap.serial.rxFrames} 帧
      </div>
    {/if}
    {#if snap.serialError || localError}<div class="warn">{localError || snap.serialError}</div>{/if}
    {#if snap.serialNotice}<div class="dim">
        {snap.serialNotice}{snap.lastTx ? ` · 最近发送 ${snap.lastTx}` : ''}
      </div>{/if}
    <div class="row">
      <span class="dim">接收（最近 {snap.rxLen} 字节，最多保留 48 KiB）</span>
      <span class="grow"></span>
      <button class="tb" class:on={displayMode === 'text'} onclick={() => switchDisplay('text')}>文本</button>
      <button class="tb" class:on={displayMode === 'hex'} onclick={() => switchDisplay('hex')}>HEX</button>
      <button class="tb" onclick={clearSerial} disabled={!snap.available}>清空接收</button>
    </div>
    <pre class="out">{snap.rxText || '（暂无接收数据：打开直通后，所选端口的输出会显示在这里）'}</pre>
    <div class="row">
      <select bind:value={sendEncoding} disabled={!snap.serial.open} title="发送编码">
        <option value="text">文本 UTF-8</option>
        <option value="hex">HEX 字节</option>
      </select>
      {#if sendEncoding === 'text'}
        <select bind:value={lineEnding} disabled={!snap.serial.open} title="文本末尾追加的换行">
          <option value="\r\n">CRLF (\r\n)</option>
          <option value="\n">LF (\n)</option>
          <option value="\r">CR (\r)</option>
          <option value="">无换行</option>
        </select>
      {/if}
      <input
        class="grow mono"
        bind:value={sendInput}
        placeholder={sendEncoding === 'hex'
          ? '例如 24 47 4e 47 47 41（$GNGGA 的十六进制）'
          : '输入要发送到串口的文本，回车发送'}
        disabled={!snap.serial.open}
        onkeydown={(e) => {
          if (e.key === 'Enter') sendSerial();
        }}
      />
      <button class="tb primary" onclick={sendSerial} disabled={!snap.serial.open}>发送</button>
    </div>
  {:else}
    <div class="row">
      <span class="badge" class:ok={snap.blheliOpen}>{snap.blheliOpen ? 'DShot 直通占用链路中' : '未连接'}</span>
      {#if snap.blheliOpen}
        <span class="dim">
          待回复：{snap.blheliPending
            ? `id ${snap.blheliPending.id} · cmd 0x${snap.blheliPending.cmd.toString(16).padStart(2, '0')}`
            : '空闲'}
        </span>
      {/if}
      <span class="grow"></span>
      <button
        class="tb primary"
        onclick={toggleDshot}
        disabled={!snap.available || scanning || querying || rawBusy || (!snap.blheliOpen && snap.serial.open)}
      >
        {snap.blheliOpen ? '断开直通（发 InterfaceExit）' : '连接直通'}
      </button>
    </div>
    <div class="note">
      这是 ArduPilot 的 <b>BLHeli 4way 直通</b>（<code>AP_BLHeli</code> 替代协议），不是飞行中的 DShot 油门帧。
      前提：电调为 BLHeli_S / BLHeli_32 / AM32 且支持 4way；飞控已设 <code>SERVO_BLH_AUTO=1</code> 或
      <code>SERVO_BLH_MASK</code>， 并让当前 MAVLink 链路位于 <code>SERVO_BLH_PORT</code> 指定的通道（通常是 USB 控制台）。飞行器必须未解锁；直通期间本链路暂停
      MAVLink 心跳/遥测， 空闲 120 秒自动退出。本面板提供接口查询、电调识别与通用 4way 请求；不含固件刷写与配置向导。
    </div>
    {#if snap.blheliError || localError}<div class="warn">{localError || snap.blheliError}</div>{/if}
    {#if snap.blheliOpen}
      <div class="sec">
        <div class="secH">接口信息</div>
        <div class="row">
          <button
            class="tb"
            onclick={queryInterface}
            disabled={querying || scanning || rawBusy || snap.blheliPending !== null}
          >
            {querying ? '查询中…' : '查询接口（0x31 / 0x32 / 0x33）'}
          </button>
          <span class="dim">
            协议版本 {snap.info.protocolVersion ?? '—'} · 接口 {snap.info.interfaceName || '—'} · 固件 {snap.info
              .firmware || '—'}
          </span>
        </div>
      </div>
      <div class="sec">
        <div class="secH">扫描电调（DeviceReset 0x35 → DeviceInitFlash 0x37）</div>
        <div class="row">
          <label>
            ESC 数量（通道 0 起）<input
              class="num"
              type="number"
              min="1"
              max="8"
              bind:value={scanCount}
              disabled={scanning || querying || rawBusy}
            />
          </label>
          <button
            class="tb primary"
            onclick={scanEscs}
            disabled={scanning || querying || rawBusy || snap.blheliPending !== null}
          >
            {scanning ? '扫描中…' : '扫描 ESC'}
          </button>
          <span class="dim">依次复位到 bootloader 并读取 4 字节设备签名；单个 ESC 约需 0.2–4 秒</span>
        </div>
        {#if scanRows.length > 0}
          <table>
            <thead><tr><th>通道</th><th>状态</th><th>设备 ID（hex）</th><th>错误 / ACK</th></tr></thead>
            <tbody>
              {#each scanRows as r (r.ch)}
                <tr>
                  <td>{r.ch}</td>
                  <td>{r.status}</td>
                  <td class="mono">{r.id || '—'}</td>
                  <td class="err">{r.error || '—'}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        {/if}
      </div>
      <div class="sec">
        <div class="secH">通用 4way 请求（原样发送，不做固件/参数语义校验）</div>
        <div class="row">
          <label>
            cmd（hex）<input class="num mono" bind:value={rawCmd} disabled={rawBusy || scanning || querying} />
          </label>
          <label>
            地址（hex）<input class="num mono" bind:value={rawAddress} disabled={rawBusy || scanning || querying} />
          </label>
          <label class="grow">
            payload（hex，可空）<input
              class="mono"
              bind:value={rawPayload}
              placeholder="例如 00 00 10 读取地址 0x0000 的 16 字节"
              disabled={rawBusy || scanning || querying}
            />
          </label>
          <label>
            超时 ms<input
              class="num"
              type="number"
              min="50"
              max="10000"
              bind:value={rawTimeout}
              disabled={rawBusy || scanning || querying}
            />
          </label>
          <button
            class="tb"
            onclick={sendRaw}
            disabled={rawBusy || scanning || querying || snap.blheliPending !== null}
          >
            {rawBusy ? '等待回复…' : '发送'}
          </button>
        </div>
        {#if snap.lastReply}
          <div class="reply">
            <span>
              cmd 0x{snap.lastReply.cmd?.toString(16).padStart(2, '0')} · 地址 0x{(snap.lastReply.address ?? 0)
                .toString(16)
                .padStart(4, '0')} ·
            </span>
            {#if snap.lastReply.type === 'blheli.reply'}
              <span class:okText={snap.lastReply.ok} class:badText={!snap.lastReply.ok}>
                ACK 0x{(snap.lastReply.ack ?? 0).toString(16).padStart(2, '0')}
                {snap.lastReply.ackText}
              </span>
              <div class="mono payload">payload: {snap.lastReply.payloadHex || '（空）'}</div>
            {:else}
              <span class="badText">{snap.lastReply.code}: {snap.lastReply.message}</span>
            {/if}
          </div>
        {/if}
      </div>
    {/if}
  {/if}
</div>

<style>
  .pt {
    height: 100%;
    overflow: auto;
    padding: 8px;
    font-size: 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    color: #cfe3f5;
  }
  .hdr {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .tabs {
    display: flex;
    gap: 3px;
  }
  .grow {
    flex: 1;
    min-width: 0;
  }
  .dim {
    color: #5d7486;
    font-size: 11px;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    color: #8fa9bf;
  }
  label.chk {
    gap: 3px;
  }
  input,
  select {
    padding: 3px 6px;
    background: #0a1218;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-size: 12px;
  }
  input.num {
    width: 5.5rem;
  }
  input.mono {
    font-family: ui-monospace, monospace;
    font-size: 11px;
  }
  input:disabled,
  select:disabled {
    opacity: 0.55;
  }
  .tb {
    padding: 3px 8px;
    background: #16222e;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-size: 11px;
    cursor: pointer;
    white-space: nowrap;
  }
  .tb.on {
    background: #1d3a52;
    border-color: #2f5f86;
  }
  .tb.primary {
    background: #173a2a;
    border-color: #24503a;
    color: #b8f0cf;
  }
  .tb.danger {
    background: #3a1a1a;
    border-color: #5a2626;
    color: #ffb0b0;
  }
  .tb:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .badge {
    padding: 1px 7px;
    border-radius: 8px;
    font-size: 11px;
    background: #2a2a22;
    color: #e0d49a;
    border: 1px solid #4a4326;
  }
  .badge.ok {
    background: #17351f;
    color: #9be8b4;
    border-color: #24533a;
  }
  .warn {
    font-size: 11px;
    color: #ff8f8f;
    background: #2a1414;
    border: 1px solid #4a1d1d;
    border-radius: 3px;
    padding: 4px 7px;
  }
  .note {
    font-size: 11px;
    color: #6e889e;
    line-height: 1.6;
  }
  .note code {
    color: #9fc3e0;
  }
  .out {
    min-height: 8rem;
    max-height: 40vh;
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
  .sec {
    border: 1px solid #16222d;
    border-radius: 4px;
    padding: 6px 8px;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .secH {
    font-size: 11px;
    color: #8fa9bf;
    font-weight: 600;
  }
  table {
    border-collapse: collapse;
    font-size: 11px;
  }
  th,
  td {
    border: 1px solid #1c2a38;
    padding: 2px 6px;
    text-align: left;
  }
  th {
    color: #8fa9bf;
    font-weight: 500;
  }
  .mono {
    font-family: ui-monospace, monospace;
  }
  .err {
    color: #ff9b9b;
  }
  .reply {
    font-size: 11px;
  }
  .okText {
    color: #9be8b4;
  }
  .badText {
    color: #ff9b9b;
  }
  .payload {
    margin-top: 2px;
    color: #cfe3f5;
    word-break: break-all;
  }
</style>

<script lang="ts">
  /**
   * USB DFU 刷写入口（proto/firmware.md §8）。
   *
   * 与 FirmwarePanel 上方的串口刷写**相互独立**：
   *  - 这里走飞控的 USB DFU bootloader（ArduPilot 常见 STM32 DfuSe），不需要串口、不断开 MAVLink；
   *  - 只接受 .bin / .hex 的 **bootloader** 镜像（不是主固件 .apj）；
   *  - 后端是原生 Rust + nusb（不是浏览器 WebUSB），进度/结果复用 firmware.progress / firmware.result。
   *
   * 风险提示与两步确认照抄串口刷写的做法：写错 bootloader 不可逆，所以开始前必须勾确认。
   * 数据通路：dfuState / fwState 是普通对象，150 ms 快照到本地 $state（同 FirmwarePanel）。
   */
  import { onMount } from 'svelte';
  import {
    cancelDfu,
    dfuState,
    fwState,
    loadDfuDevices,
    refreshDfu,
    stageText,
    startDfuFlash,
    upload
  } from '../firmwareFeed';

  let d = $state({ ...dfuState, devices: [...dfuState.devices] });
  let fw = $state({ ...fwState });
  let selectedId = $state('');
  // 面板可能被切走再回来：从 feed 单例恢复已上传的文件
  let filePath = $state(dfuState.filePath);
  let fileName = $state(dfuState.fileName);
  let fileBusy = $state(false);
  let fileMsg = $state('');
  let verify = $state(true);
  let leave = $state(true);
  let addrText = $state('');
  let confirmed = $state(false);
  let msg = $state('');

  onMount(() => {
    void refreshDfu();
    void loadDfuDevices();
    const timer = window.setInterval(() => {
      d = { ...dfuState, devices: [...dfuState.devices] };
      fw = { ...fwState };
      // 默认选第一个 DFU 模式设备；列表变化后原选择不在了就重选
      const pick = d.devices.find((x) => x.mode === 'dfu') ?? d.devices[0];
      if (selectedId === '' || !d.devices.some((x) => x.id === selectedId)) {
        selectedId = pick === undefined ? '' : pick.id;
      }
    }, 150);
    return () => window.clearInterval(timer);
  });

  const selectedDevice = $derived(d.devices.find((x) => x.id === selectedId) ?? null);
  // 前置条件（确认框本身不在此列，否则确认框会被自己禁用 → 永远勾不上）
  const ready = $derived(
    !d.busy &&
      !fileBusy &&
      d.usbAvailable &&
      filePath !== '' &&
      selectedDevice !== null &&
      selectedDevice.mode === 'dfu'
  );
  const canFlash = $derived(ready && confirmed);
  const progressPct = $derived(Math.round((d.busy ? fw.progress : d.progress) * 100));
  const progressStage = $derived(d.busy ? fw.stage : d.stage);
  const progressDetail = $derived(d.busy ? fw.detail : d.detail);
  const showProgress = $derived(d.busy || d.resultOk !== null);

  async function onFile(ev: Event): Promise<void> {
    const input = ev.currentTarget as HTMLInputElement;
    const f = input.files?.[0];
    if (f === undefined) return;
    const lower = f.name.toLowerCase();
    if (!lower.endsWith('.bin') && !lower.endsWith('.hex') && !lower.endsWith('.ihx')) {
      fileMsg = '只接受 .bin / .hex 的 bootloader 文件（主固件 .apj 请用上方串口刷写）';
      return;
    }
    fileBusy = true;
    fileMsg = '上传中… ' + (f.size / 1024).toFixed(0) + ' KB';
    const r = await upload(f);
    fileBusy = false;
    if (r.error !== '') {
      fileMsg = '上传失败：' + r.error;
      return;
    }
    filePath = r.path;
    fileName = f.name;
    dfuState.filePath = r.path;
    dfuState.fileName = f.name;
    fileMsg = '';
    // 换了文件必须重新确认
    confirmed = false;
  }

  function parseAddress(): { ok: boolean; value: number | null; error: string } {
    const t = addrText.trim();
    if (t === '') return { ok: true, value: null, error: '' };
    const n = /^0x[0-9a-f]+$/i.test(t) ? parseInt(t, 16) : NaN;
    if (!Number.isFinite(n) || n < 0 || n > 0xffffffff) {
      return {
        ok: false,
        value: null,
        error: '起始地址要写成 0x 开头的十六进制（如 0x08000000），或留空自动推断'
      };
    }
    return { ok: true, value: n, error: '' };
  }

  async function doFlash(): Promise<void> {
    msg = '';
    const addr = parseAddress();
    if (!addr.ok) {
      msg = addr.error;
      return;
    }
    const file = filePath !== '' ? filePath : d.filePath;
    if (file === '') {
      msg = '还没有选择 bootloader 文件';
      return;
    }
    confirmed = false;
    const err = await startDfuFlash({
      file,
      deviceId: selectedId,
      startAddress: addr.value,
      verify,
      leave
    });
    if (err !== '') {
      msg = err;
      return;
    }
    msg = '已开始 USB DFU 刷写：刷写期间不要拔 USB、不要关闭本页面';
  }

  async function doCancel(): Promise<void> {
    await cancelDfu();
  }
</script>

<div class="dfu">
  <div class="dhead">
    <b>USB DFU</b>
    <span class="tag">原生 USB · 固件面板</span>
    <span class="grow"></span>
    <button
      class="tb"
      onclick={() => void loadDfuDevices()}
      disabled={d.devicesLoading || d.busy}
      title="重新枚举 USB DFU 接口（插拔/进 DFU 模式后点）"
    >
      {d.devicesLoading ? '枚举中…' : '刷新设备'}
    </button>
  </div>
  <div class="hint">
    与上方串口刷写<b>相互独立</b>：这里走飞控的 USB DFU bootloader（ArduPilot 常见 STM32 DfuSe），不需要串口、不会断开
    MAVLink 链路。只接受 <code>.bin</code> / <code>.hex</code> 的 <b>bootloader</b> 镜像（不是主固件 .apj）。
  </div>
  <div class="warn">
    <b>高风险：写入 bootloader 不可逆。</b>选错镜像、中途断电或拔线都可能让飞控无法启动（变砖），需要 SWD/DFU
    救砖。开始前请拆桨、断开电池、确认设备与镜像匹配；刷写期间不要拔 USB、不要关闭本页面。
  </div>

  {#if !d.usbAvailable}
    <div class="warn">
      当前构建未启用 USB DFU 后端（firmware crate 的 <code>usb</code> feature 关闭），只能查看协议层/mock，无法实际刷写。
    </div>
  {/if}

  {#if d.devicesError !== ''}
    <div class="note bad">{d.devicesError}</div>
  {:else if d.loaded && d.devices.length === 0}
    <div class="hint">
      {d.devicesHint !== '' ? d.devicesHint : '未发现 USB DFU 设备。请让飞控进入 DFU 模式后点「刷新设备」。'}
    </div>
  {:else if d.devices.length > 0}
    <div class="row">
      <select
        bind:value={selectedId}
        onchange={() => {
          confirmed = false;
          msg = '';
        }}
        disabled={d.busy}
        title="选择 USB DFU 接口"
      >
        {#each d.devices as dev (dev.id)}
          <option value={dev.id}>
            {dev.product || dev.interface_name || 'USB DFU'} · {dev.vendor_id
              .toString(16)
              .padStart(4, '0')}:{dev.product_id.toString(16).padStart(4, '0')} · 接口 {dev.interface_number} · {dev.mode ===
            'dfu'
              ? 'DFU 模式'
              : 'Runtime（不可刷）'}
          </option>
        {/each}
      </select>
    </div>
    {#if selectedDevice !== null}
      <div class="devinfo">
        {#if selectedDevice.mode === 'runtime'}
          <span class="bad">
            该接口是 Runtime 模式，不能刷写：请让飞控进入 DFU 模式（通常按住 BOOT 键再上电/插 USB），再点「刷新设备」。
          </span>
        {:else}
          <span class="ok">✔ DFU 模式 · {selectedDevice.dfuse ? 'DfuSe' : '标准 DFU 1.1'}</span>
          {#if selectedDevice.serial !== ''}<span class="dim">· SN {selectedDevice.serial}</span>{/if}
          {#if selectedDevice.memory_summary !== ''}
            <div class="mono dim">{selectedDevice.memory_summary}</div>
          {/if}
          {#if !selectedDevice.dfuse}
            <div class="hint">
              该设备未提供 DfuSe 内存映射，将按标准 DFU 1.1 写入：不按扇区擦除，也不支持地址回读校验（真机未验证）。
            </div>
          {/if}
        {/if}
      </div>
    {/if}
  {/if}

  <!-- ---- bootloader 文件 ---- -->
  <div class="row">
    <input
      type="file"
      accept=".bin,.hex,.ihx"
      onchange={onFile}
      disabled={fileBusy || d.busy}
      title="选择 ArduPilot bootloader 的 .bin 或 .hex 文件（不是 .apj 主固件）"
    />
    {#if filePath !== ''}
      <span class="ok">✔</span>
      <span class="path" title={filePath}>{fileName !== '' ? fileName : filePath}</span>
    {/if}
  </div>
  {#if fileBusy}<div class="hint">上传 bootloader 到后端缓存…</div>{/if}
  {#if fileMsg !== ''}<div class="note bad">{fileMsg}</div>{/if}

  <div class="row">
    <input
      placeholder="DfuSe 起始地址（可选，如 0x08000000）"
      bind:value={addrText}
      disabled={d.busy}
      title="留空：.hex 用文件自带起始地址（合法时）；.bin 用设备第一个可写段。仅 DfuSe 生效"
    />
  </div>

  <div class="opts">
    <label><input type="checkbox" bind:checked={verify} disabled={d.busy} /> 写完回读校验（UPLOAD 逐字节比对）</label>
    <label><input type="checkbox" bind:checked={leave} disabled={d.busy} /> 写完发 manifest 离开 DFU（设备复位）</label>
  </div>

  <label class="confirm">
    <input type="checkbox" bind:checked={confirmed} disabled={d.busy || !ready} />
    我确认：上面选的是正确的 DFU 设备与 bootloader 镜像，并明白写错 bootloader 可能让飞控变砖
  </label>

  <div class="row">
    <button
      class="big ok"
      onclick={() => void doFlash()}
      disabled={!canFlash}
      title={selectedDevice !== null && selectedDevice.mode !== 'dfu'
        ? '当前接口不是 DFU 模式，不能刷写'
        : '开始 USB DFU 刷写（仅写 bootloader）'}
    >
      开始 USB DFU 刷写
    </button>
    <button class="big warn" onclick={() => void doCancel()} disabled={!d.busy}>取消 DFU</button>
  </div>

  {#if msg !== ''}<div class="note">{msg}</div>{/if}

  {#if showProgress}
    <div class="prog">
      <div class="bar" role="progressbar" aria-valuenow={progressPct} aria-valuemin="0" aria-valuemax="100">
        <div class="fill" style:width={progressPct + '%'}></div>
      </div>
      <div class="detail">
        <b>{stageText(progressStage)}</b>
        {#if progressDetail !== ''}
          · {progressDetail}{/if}
      </div>
    </div>
    {#if d.resultOk !== null}
      <div class="note" class:bad={!d.resultOk}>{d.resultText}</div>
    {/if}
  {/if}
</div>

<style>
  .dfu {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 2px;
    padding-top: 8px;
    border-top: 1px solid #24303d;
    font-size: 12px;
  }
  .dhead {
    display: flex;
    align-items: baseline;
    gap: 6px;
  }
  .dhead b {
    font-size: 14px;
    font-weight: 600;
  }
  .tag {
    font-size: 10px;
    color: #8aa4bb;
    background: #16222d;
    border: 1px solid #24303d;
    border-radius: 3px;
    padding: 0 5px;
  }
  .grow {
    flex: 1;
  }
  .warn {
    font-size: 11px;
    color: #d9a441;
    background: #2a2113;
    border: 1px solid #4a3a1d;
    border-radius: 4px;
    padding: 6px 8px;
    line-height: 1.65;
  }
  .warn b {
    color: #ffd479;
    font-weight: 600;
  }
  .warn code {
    color: #c9d7e2;
  }
  .hint {
    color: #5d7486;
    font-size: 11px;
    line-height: 1.5;
  }
  .hint code {
    color: #8aa4bb;
  }
  .hint b {
    color: #8aa4bb;
    font-weight: 600;
  }
  .row {
    display: flex;
    gap: 4px;
    align-items: center;
  }
  .row select,
  .row input {
    flex: 1;
    min-width: 0;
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
  .tb:hover:not(:disabled) {
    background: #1d2c3a;
  }
  .tb:disabled,
  .big:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .devinfo {
    display: flex;
    flex-direction: column;
    gap: 2px;
    background: #16222d;
    border-radius: 4px;
    padding: 4px 6px;
    line-height: 1.5;
    word-break: break-all;
  }
  .mono {
    font-family: ui-monospace, monospace;
    font-size: 10px;
  }
  .path {
    font-family: ui-monospace, monospace;
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
  }
  .ok {
    color: #35d07f;
  }
  .bad {
    color: #ff6b6b;
  }
  .dim {
    color: #5d7486;
    font-size: 11px;
  }
  .opts {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    font-size: 11px;
    color: #8aa4bb;
  }
  .opts label,
  .confirm {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .confirm {
    color: #ffd479;
    font-size: 11px;
  }
  .big {
    flex: 1;
    padding: 8px 6px;
    background: #12202c;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 4px;
    font-size: 12px;
    cursor: pointer;
  }
  .big:hover:not(:disabled) {
    background: #182838;
  }
  .big.ok {
    background: #12301f;
    border-color: #1f5a35;
    color: #8ee9b0;
  }
  .big.warn {
    background: #3a1d1d;
    border-color: #5a2a2a;
    color: #ffb0b0;
  }
  .note {
    font-size: 11px;
    color: #8aa4bb;
    word-break: break-all;
  }
  .note.bad {
    color: #ff6b6b;
  }
  .prog {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .bar {
    height: 8px;
    background: #16222d;
    border-radius: 4px;
    overflow: hidden;
  }
  .fill {
    height: 100%;
    background: #4aa3ff;
    transition: width 120ms linear;
  }
  .detail {
    color: #8aa4bb;
    font-size: 11px;
    word-break: break-all;
  }
</style>

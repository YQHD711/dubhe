<script lang="ts">
  /**
   * 固件刷写面板（proto/firmware.md）。
   *
   * ## 这个面板为什么这么「啰嗦」
   *
   * 刷固件是**少数几个会把硬件弄成砖的操作**。所以：
   *  1. 来源必须明确（官方索引 / URL / 本机文件），不猜；
   *  2. 端口、board_id、是否强制，全部显式展示给用户看；
   *  3. 「开始刷写」前面必须勾确认 —— 不是为了拦人，是为了让人慢一秒看清 board_id。
   *
   * ## 数据通路
   *
   * 动作走 REST（`firmwareFeed`），进度走 WS（`firmware.progress`）。
   * 面板用 150 ms 轮询把 `fwState` 快照到本地 `$state` —— 与 ActionsPanel 同一套做法：
   * 高频数据不进响应式状态，但这里频率是 6–7 Hz，成本可忽略。
   */
  import { onMount } from 'svelte';
  import {
    cancel,
    fwState,
    loadManifest,
    manifestCache,
    refresh,
    refreshManifest,
    stageText,
    startDownload,
    startFlash,
    upload
  } from '../firmwareFeed';

  type Source = 'index' | 'url' | 'file';

  let src = $state<Source>('index');
  let vehicle = $state('Copter');
  let platform = $state('');
  let q = $state('');
  let urlText = $state('');
  let filePath = $state('');
  let busyUpload = $state(false);
  let msg = $state('');
  let confirmed = $state(false);
  let force = $state(false);
  let fullErase = $state(false);
  let restoreLink = $state(true);
  // 默认勾上：飞控在正常运行时不发这条命令，就得手动按 BOOT 键
  let rebootToBl = $state(true);
  let port = $state('');
  let baud = $state(115200);
  let boardIdText = $state('');

  /** fwState 的快照（普通对象 → $state，供模板响应） */
  let s = $state({ ...fwState });
  let vehicles = $state<string[]>([]);
  let platforms = $state<string[]>([]);
  let entries = $state([...manifestCache.entries]);

  onMount(() => {
    void refresh();
    void loadManifest(vehicle);
    const timer = window.setInterval(() => {
      s = { ...fwState };
      vehicles = [...manifestCache.vehicles];
      platforms = [...manifestCache.platforms];
      entries = [...manifestCache.entries];
      // 端口默认选第一个（多半就是飞控的 USB CDC）
      if (port === '' && s.ports.length > 0) {
        const usb = s.ports.find((p) => p.kind === 'usb');
        port = usb !== undefined ? usb.name : s.ports[0]!.name;
      }
    }, 150);
    return () => window.clearInterval(timer);
  });

  const busy = $derived(s.busy);
  // 上面 const 与模板里的 s.* 混用：busy 只取一次，避免模板里写 s.busy 两遍
  const canStart = $derived(
    !busy && confirmed && s.filePath !== '' && (port !== '' || s.linkEndpoint.startsWith('serial:'))
  );

  function pickVehicle(v: string): void {
    vehicle = v;
    platform = '';
    void loadManifest(v);
  }

  function pickPlatform(p: string): void {
    platform = p;
    void loadManifest(vehicle, p);
  }

  function search(): void {
    void loadManifest('', '', q);
  }

  async function downloadUrl(u: string): Promise<void> {
    msg = '';
    const err = await startDownload(u);
    if (err !== '') msg = err;
    else msg = '已开始下载（进度见上方）';
  }

  async function onFile(ev: Event): Promise<void> {
    const input = ev.currentTarget as HTMLInputElement;
    const f = input.files?.[0];
    if (f === undefined) return;
    busyUpload = true;
    msg = '上传中… ' + (f.size / 1024).toFixed(0) + ' KB';
    const r = await upload(f);
    busyUpload = false;
    if (r.error !== '') {
      msg = '上传失败：' + r.error;
      return;
    }
    filePath = r.path;
    fwState.filePath = r.path;
    msg = '已上传到后端缓存：' + r.path;
  }

  async function doFlash(): Promise<void> {
    const file = filePath !== '' ? filePath : s.filePath;
    if (file === '') {
      msg = '还没有选固件';
      return;
    }
    const bid = boardIdText.trim() === '' ? null : Number(boardIdText.trim());
    if (bid !== null && (!Number.isFinite(bid) || bid <= 0)) {
      msg = 'board_id 必须是正整数';
      return;
    }
    msg = '';
    confirmed = false;
    const err = await startFlash({
      port,
      baud,
      file,
      boardId: bid,
      force,
      fullErase,
      restoreLink,
      rebootToBootloader: rebootToBl
    });
    msg = err === '' ? '已开始刷写（会先断开当前链路）' : err;
  }

  function chosenEntry(): {
    url: string;
    platform: string;
    version: string;
    boardId: number;
  } | null {
    const e = entries.find((x) => x.platform === platform && x.latest);
    if (e === undefined) return null;
    return { url: e.url, platform: e.platform, version: e.version, boardId: e.board_id };
  }
</script>

<div class="fw">
  <div class="hdr">
    <span class="stage">{stageText(s.stage)}</span>
    {#if s.busy}<span class="spin">●</span>{/if}
    <span class="grow"></span>
    <span class="link">
      {#if s.linkEndpoint === ''}
        链路未连接
      {:else}
        {s.linkPhase} · {s.linkEndpoint}
      {/if}
    </span>
  </div>

  <div
    class="bar"
    role="progressbar"
    aria-valuenow={Math.round(s.progress * 100)}
    aria-valuemin="0"
    aria-valuemax="100"
  >
    <div class="fill" style:width={Math.round(s.progress * 100) + '%'}></div>
  </div>
  <div class="detail">
    {#if s.detail !== ''}{s.detail}{:else}—{/if}
  </div>

  <!-- ---- 来源 ---- -->
  <div class="tabs">
    <button class:cur={src === 'index'} onclick={() => (src = 'index')}>官方索引</button>
    <button class:cur={src === 'url'} onclick={() => (src = 'url')}>URL</button>
    <button class:cur={src === 'file'} onclick={() => (src = 'file')}>本机文件</button>
  </div>

  {#if src === 'index'}
    <div class="row">
      <select value={vehicle} onchange={(e) => pickVehicle((e.currentTarget as HTMLSelectElement).value)}>
        {#each vehicles.length > 0 ? vehicles : ['Copter', 'Plane', 'Rover', 'Sub'] as v (v)}
          <option value={v}>{v}</option>
        {/each}
      </select>
      <select value={platform} onchange={(e) => pickPlatform((e.currentTarget as HTMLSelectElement).value)}>
        <option value="">（选板子）</option>
        {#each platforms as p (p)}
          <option value={p}>{p}</option>
        {/each}
      </select>
      <button onclick={() => void downloadUrl(chosenEntry()?.url ?? '')} disabled={chosenEntry() === null || busy}>
        下载
      </button>
    </div>
    <div class="row">
      <input
        placeholder="按名字搜板子（Matek / Cube / Pixhawk…）"
        bind:value={q}
        onkeydown={(e) => e.key === 'Enter' && search()}
      />
      <button onclick={search} disabled={busy}>搜索</button>
      <button onclick={() => void refreshManifest()} disabled={busy}>刷新索引</button>
    </div>
    <div class="hint">
      {#if s.manifestLoaded}
        索引已就绪（{s.manifestEntries} 条）· 官方 {s.manifestUrl}
      {:else}
        还没有索引：点「刷新索引」（约 2 MB，国内首次可能要 1–2 分钟）
      {/if}
    </div>
  {:else if src === 'url'}
    <div class="row">
      <input placeholder="https://…/Copter.apj" bind:value={urlText} />
      <button onclick={() => void downloadUrl(urlText.trim())} disabled={busy || urlText.trim() === ''}>下载</button>
    </div>
    <div class="hint">也可以填镜像地址；下载完就能直接刷，不必先存到本机</div>
  {:else}
    <div class="row">
      <input type="file" accept=".apj,.px4,.bin,.hex" onchange={onFile} disabled={busyUpload} />
    </div>
    <div class="hint">文件会上传到后端缓存目录（浏览器拿不到本地真实路径）</div>
  {/if}

  <!-- ---- 固件 ---- -->
  <div class="file">
    {#if s.filePath !== ''}
      <span class="ok">✔</span>
      <span class="path" title={s.filePath}>{s.filePath}</span>
      <span class="dim">
        {(s.downloadedBytes / 1024).toFixed(0)} KB
        {#if s.downloadedFromCache}· 缓存{/if}
        {#if s.downloadedSource !== ''}· {s.downloadedSource}{/if}
      </span>
    {:else}
      <span class="dim">还没有固件</span>
    {/if}
  </div>

  <!-- ---- 刷写 ---- -->
  <div class="row">
    <select bind:value={port} disabled={busy}>
      {#if s.ports.length === 0}
        <option value="">（没有检测到串口）</option>
      {/if}
      {#each s.ports as p (p.name)}
        <option value={p.name}>{p.name}{p.desc !== '' ? ' · ' + p.desc : ''}</option>
      {/each}
    </select>
    <input class="baud" bind:value={baud} disabled={busy} title="bootloader 波特率（多数板子 115200）" />
    <input
      class="bid"
      placeholder="board_id"
      bind:value={boardIdText}
      disabled={busy}
      title="留空 = 用固件里带的 board_id"
    />
  </div>

  <div class="opts">
    <label><input type="checkbox" bind:checked={force} disabled={busy} /> 型号不匹配也强制</label>
    <label><input type="checkbox" bind:checked={fullErase} disabled={busy} /> 整片擦（跳过磨损优化）</label>
    <label><input type="checkbox" bind:checked={rebootToBl} disabled={busy} /> 先让飞控进 bootloader</label>
    <label><input type="checkbox" bind:checked={restoreLink} disabled={busy} /> 刷完自动重连</label>
  </div>

  <div class="warnbox">
    刷写会<b>整片擦除</b>飞控 flash。开始前确认：电池已拆 / 不关机 / USB 不拔。
  </div>
  <label class="confirm">
    <input type="checkbox" bind:checked={confirmed} disabled={busy} />
    我确认：上面显示的是要刷的那块板子，不是别的设备
  </label>

  <div class="row">
    <button class="big ok" onclick={doFlash} disabled={!canStart}>开始刷写</button>
    <button class="big warn" onclick={() => void cancel()} disabled={!busy}>取消</button>
  </div>

  {#if msg !== ''}<div class="note">{msg}</div>{/if}
  {#if s.resultOk !== null}
    <div class="note" class:bad={!s.resultOk}>{s.resultText}</div>
  {/if}
  {#if s.ports.length === 0}
    <div class="hint">没有串口：USB 没插好 / 驱动没装 / 飞控已在 bootloader 但设备没枚举</div>
  {/if}
</div>

<style>
  .fw {
    height: 100%;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px;
    font-size: 12px;
    overflow: auto;
  }
  .hdr {
    display: flex;
    align-items: baseline;
    gap: 6px;
  }
  .stage {
    font-size: 16px;
    font-weight: 600;
  }
  .spin {
    color: #4ea3ff;
    animation: pulse 1s infinite alternate;
  }
  @keyframes pulse {
    from {
      opacity: 0.25;
    }
    to {
      opacity: 1;
    }
  }
  .grow {
    flex: 1;
  }
  .link {
    color: #5d7486;
    font-size: 11px;
    font-family: ui-monospace, monospace;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 55%;
  }
  .bar {
    height: 8px;
    background: #16202a;
    border-radius: 4px;
    overflow: hidden;
  }
  .fill {
    height: 100%;
    background: linear-gradient(90deg, #2b7fd4, #4ea3ff);
    transition: width 120ms linear;
  }
  .detail {
    color: #8aa4bb;
    font-size: 11px;
    min-height: 14px;
  }
  .tabs {
    display: flex;
    gap: 4px;
  }
  .tabs button {
    flex: 1;
  }
  .tabs button.cur {
    background: #24425c;
    color: #e6f0f8;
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
  .row .baud {
    flex: 0 0 84px;
  }
  .row .bid {
    flex: 0 0 82px;
  }
  .hint {
    color: #5d7486;
    font-size: 11px;
  }
  .file {
    display: flex;
    gap: 6px;
    align-items: baseline;
    background: #16202a;
    border-radius: 4px;
    padding: 4px 6px;
  }
  .path {
    font-family: ui-monospace, monospace;
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    direction: rtl;
    flex: 1;
  }
  .ok {
    color: #43c08a;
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
    color: #e0c060;
  }
  .warnbox {
    border-left: 2px solid #d4823c;
    background: #2a2118;
    padding: 4px 6px;
    color: #e8c9a0;
    font-size: 11px;
  }
  .big {
    flex: 1;
    padding: 7px 0;
    font-weight: 600;
  }
  .big.ok {
    background: #1f5b3a;
  }
  .big.warn {
    background: #5b2a2a;
  }
  .note {
    font-size: 11px;
    color: #8aa4bb;
    word-break: break-all;
  }
  .note.bad {
    color: #ff9a9a;
  }
  button:disabled {
    opacity: 0.45;
  }
</style>

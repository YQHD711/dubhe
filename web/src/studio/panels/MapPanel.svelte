<script lang="ts">
  /**
   * 地图面板 + 任务（航点）编辑。
   *
   * 渲染仍在 render/map.ts；这里只负责图源选择、任务工具栏、选中项编辑、上传前 diff 与二次确认。
   *
   * 三条不可省的安全措施（proto/mission.md §7）：
   *   1. **上传前必须先下载**（没下载过就点上传 → 直接拦并给原因）；
   *   2. **上传是整体替换**，不是增量 → 二次确认里写明；
   *   3. 上传完成自动再下载核对（missionFeed 里做）。
   *
   * home（seq=0）：飞控静默丢弃对它的写入（PITFALLS A7），所以这里只读地把它画成 H 图标，
   * 编号从 1 开始，编辑完全不碰它。
   */
  import { onMount } from 'svelte';
  import { createMap, type MapHandle } from '../../render/map';
  import { registerPanelFps } from '../fpsBus';
  import { PROVIDERS, providerById, resolveProvider } from '../../lib/providers';
  import { acquireParams, getParamValue } from '../paramsFeed';
  import { sendRawFrame } from '../commandFeed';
  import { guidedState, onGuided } from '../guidedFeed';
  import { get, hasSeen } from '../../state/telemetry';
  import { AUTOPILOT_PX4, modeName, readAutopilot } from '../../lib/vehicleMode';
  import type { PanelProps } from '../registry';
  import {
    CMD_NAMES,
    FRAME_NAMES,
    addWaypoint,
    canUpload,
    clearLocal,
    diffWithRemote,
    missionState,
    moveWaypoint,
    coordsUsed,
    paramLabels,
    patchWaypoint,
    removeWaypoint,
    requestDownload,
    submitUpload
  } from '../missionFeed';

  let { config, panelId, updateConfig }: PanelProps = $props();
  // updateConfig 可能是 undefined（单独渲染面板做测试时），所以用可选调用
  const setConfig = (patch: Record<string, unknown>) => updateConfig?.(patch);
  let el: HTMLCanvasElement | undefined = $state();
  let map: MapHandle | null = null;

  let edit = $state(false);
  let selected = $state(0);
  let confirmOpen = $state(false);
  let altDraft = $state('50');
  let latDraft = $state('');
  /** param1..4 的输入缓冲（4 个字符串，随选中项刷新） */
  let paramDraft = $state(['', '', '', '']);
  /** 地图内部状态（跟随/缩放）的只读镜像，供按钮高亮用 */
  let mapDebug = $state({ editEnabled: false, missionCount: 0, hasHome: false, follow: true });

  /**
   * 右键菜单。`null` = 关着。
   *
   * 存了屏幕坐标（x/y）用来定位，也存了地理坐标用来发命令——
   * 两样都要，因为菜单弹出时地图可能还在动（跟随模式）。
   */
  let ctxMenu = $state<{ lat: number; lon: number; x: number; y: number } | null>(null);
  /** 飞到此处时用的相对高度，默认取当前高度 */
  let gotoAlt = $state(20);
  let gotoNote = $state('');

  /** 打开菜单时把高度默认成当前相对高度（字段 10，没数据就 20 m） */
  function openCtxMenu(lat: number, lon: number, x: number, y: number): void {
    ctxMenu = { lat, lon, x, y };
    gotoAlt = Math.max(1, Math.round(currentAltRel()));
    gotoNote = '';
  }

  function currentAltRel(): number {
    const v = get();
    return hasSeen(10) ? v[10]! : 20;
  }

  /**
   * 飞到此处。
   *
   * **前置检查在客户端也做一遍**（后端还会校验一次）：
   * 不一致的模式下点了没反应，用户会以为功能坏了。
   */
  function flyToHere(): void {
    const m = ctxMenu;
    if (m === null) return;
    const v = get();
    const armed = hasSeen(36) && v[36]! > 0.5;
    const ap = readAutopilot();
    const mode = hasSeen(37) ? modeName(ap, v[37]!) : '未知';
    // **"该切到哪个模式"按固件说**：PX4 里根本没有叫 GUIDED 的模式，
    // 位置目标走 OFFBOARD（后端 guided_cmd::is_guided 也认 6<<16）。
    // 统一说"切到 GUIDED"会让 PX4 用户在菜单里找不到这个模式。
    const needMode = ap === AUTOPILOT_PX4 ? 'OFFBOARD' : 'GUIDED';
    if (!armed) {
      gotoNote = '未解锁：' + needMode + ' 飞到此处需要先解锁';
      return;
    }
    if (mode !== needMode) {
      gotoNote = '当前模式是 ' + mode + '，请先切到 ' + needMode;
      return;
    }
    const ok = sendRawFrame({
      type: 'guided.goto',
      lat: m.lat,
      lon: m.lon,
      alt: gotoAlt
    });
    // **只显示「已投递」**：飞控不回 ACK 位置目标，说「已发送/已到达」是撒谎。
    // 真正的回执由 guided.ack 帧回来后再更新（guidedFeed 里做）。
    gotoNote = ok
      ? '已投递：' + m.lat.toFixed(6) + ', ' + m.lon.toFixed(6) + ' @ ' + gotoAlt + ' m'
      : '发送失败：链路不可用';
    if (ok) ctxMenu = null;
  }

  function refreshDebug(): void {
    const d = map?.debug;
    if (d !== undefined) mapDebug = { ...d, follow: map?.follow ?? true };
  }

  /** 把 param1..4 写回。空字符串按 0 处理（清空 = 不用这一位）。 */
  function applyParams(): void {
    if (selectedItem === null) return;
    const nums = paramDraft.map((s) => {
      const n = Number(s);
      return Number.isFinite(n) ? n : 0;
    });
    patchWaypoint(selectedItem.seq, {
      param1: nums[0]!,
      param2: nums[1]!,
      param3: nums[2]!,
      param4: nums[3]!
    });
    refresh();
  }
  let lonDraft = $state('');

  /** 把输入的纬度/经度写回航点。任一非法就整个放弃，不做部分应用。 */
  function applyCoord(): void {
    if (selectedItem === null) return;
    const lat = Number(latDraft);
    const lon = Number(lonDraft);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return;
    moveWaypoint(selectedItem.seq, lat, lon);
    refresh();
  }
  let hover = $state('');
  let rev = $state(0);

  let snap = $state({
    localCount: 0,
    remoteCount: 0,
    touched: false,
    available: false,
    dir: '' as string,
    stage: 'idle' as string,
    received: 0,
    total: 0,
    error: '',
    downloadedOnce: false,
    hasHome: false,
    // **必须在这里放一份**：missionState.local 是普通对象，{#each} 遍历它不会响应变化。
    // 症状是标题计数在变、列表却一直是空的（第一版就是这样）。
    items: [] as { seq: number; command: number; alt: number; lat: number; lon: number }[],
    selectedItem: null as null | {
      seq: number;
      command: number;
      frame: number;
      lat: number;
      lon: number;
      alt: number;
      param1: number;
      param2: number;
      param3: number;
      param4: number;
      current: boolean;
      autocontinue: boolean;
    }
  });

  /**
   * 当前选中的航点。
   *
   * **不能写成 $derived(missionState.local.find(...))**：missionState 是普通对象，
   * $derived 追踪不到它的变化，改动作/改参数后卡片不会刷新
   * （实测：动作从 16 切到 20，卡片上的输入框仍然可编辑）。
   * 所以由 refresh() 显式同步到 snap 里。
   */
  const selectedItem = $derived(snap.selectedItem);
  /** 当前动作是否读经纬度/高度（RTL/LAND/JUMP 不读，TAKEOFF 只读高度） */
  const coordUse = $derived(coordsUsed(selectedItem?.command ?? 16));

  /**
   * 给「无坐标」的行一个说明。光显示 `—` 用户会以为是数据没到，
   * 得说清楚这类动作本来就不用坐标。
   */
  function coordTooltip(command: number): string {
    const name = CMD_NAMES[command] ?? String(command);
    return name + ' 不使用经纬度——它在当前位置执行，或者只是流程控制';
  }

  function pushMission(): void {
    if (map === null) return;
    const n = missionState.local.length;
    const lat = new Float64Array(n);
    const lon = new Float64Array(n);
    const alt = new Float32Array(n);
    /**
     * 哪些点真的要用坐标。
     *
     * DO_ 系动作（改变速/延时/设舵机…）的 lat/lon 是 0，
     * 不告诉地图的话它会画在 (0,0)，连线甩到非洲西海岸。
     */
    const hasCoord = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const it = missionState.local[i]!;
      const use = coordsUsed(it.command);
      lat[i] = it.lat;
      lon[i] = it.lon;
      alt[i] = it.alt;
      hasCoord[i] = use.lat ? 1 : 0;
    }
    const home = missionState.remoteHome;
    map.setMission(lat, lon, alt, n, home?.lat ?? Number.NaN, home?.lon ?? Number.NaN, home !== null, hasCoord);
  }

  /** 列表里点一行：选中它，并让地图居中到该航点（MP 的交互习惯）。 */
  function selectWp(seq: number): void {
    missionState.selected = seq;
    selected = seq;
    map?.setSelected(seq);
    map?.recenter();
    refresh();
  }

  function refresh(): void {
    snap = {
      localCount: missionState.local.length,
      remoteCount: missionState.remote.length,
      touched: missionState.touched,
      available: missionState.available,
      dir: missionState.dir,
      stage: missionState.stage,
      received: missionState.received,
      total: missionState.total,
      error: missionState.error,
      downloadedOnce: missionState.downloadedOnce,
      hasHome: missionState.remoteHome !== null,
      items: missionState.local.map((x) => ({
        seq: x.seq,
        command: x.command,
        alt: x.alt,
        lat: x.lat,
        lon: x.lon
      })),
      // 深拷贝一份：直接引用原对象的话，改属性不会触发 Svelte 更新
      selectedItem: (() => {
        const hit = missionState.local.find((x) => x.seq === selected);
        return hit === undefined ? null : { ...hit };
      })()
    };
    selected = missionState.selected;
    const it = selectedItem;
    if (it !== null && document.activeElement?.tagName !== 'INPUT') {
      altDraft = String(it.alt);
      latDraft = it.lat.toFixed(7);
      lonDraft = it.lon.toFixed(7);
      paramDraft = [String(it.param1), String(it.param2), String(it.param3), String(it.param4)];
    }
    pushMission();
    refreshDebug();
    // 围栏：参数一变就更新地图上的圈（FENCE_ENABLE=0 时自动清除）
    const fe = getParamValue('FENCE_ENABLE') ?? 0;
    const fr = getParamValue('FENCE_RADIUS') ?? 0;
    map?.setFence(fe > 0.5, fr);
    rev++;
  }

  onMount(() => {
    // **必须先 acquireParams**：paramsFeed 只在有人订阅时才拉数据，
    // 否则 getParamValue 恒为 null —— 围栏参数明明写进去了，地图却读不到。
    // 这里是引用计数，多个面板同时订阅不会重复拉取。
    const releaseParams = acquireParams();
    // 围栏参数可能被另一个面板（地理围栏面板）改动，本面板不会收到任何回调。
    // 所以单独轮询：1.5 秒一次，只读两个参数，代价可忽略。
    const fenceTimer = window.setInterval(() => {
      const fe = getParamValue('FENCE_ENABLE') ?? 0;
      const fr = getParamValue('FENCE_RADIUS') ?? 0;
      map?.setFence(fe > 0.5, fr);
    }, 1500);
    if (el === undefined) {
      window.clearInterval(fenceTimer);
      return;
    }
    const params = new URLSearchParams(location.search);
    const wanted = typeof config.provider === 'string' ? config.provider : null;
    const resolved = resolveProvider(wanted);
    const zParam = params.get('z');
    const z = zParam !== null && zParam !== '' ? Number(zParam) : Number.NaN;
    const m = createMap(el, { provider: resolved.provider, initialZoom: Number.isFinite(z) ? z : 16 });
    map = m;
    m.start();

    m.onAddWaypoint = (lat: number, lon: number) => {
      addWaypoint(lat, lon, missionState.selected);
      refresh();
    };
    m.onMoveWaypoint = (seq: number, lat: number, lon: number) => {
      moveWaypoint(seq, lat, lon);
      hover = lat.toFixed(6) + ', ' + lon.toFixed(6);
      pushMission();
    };
    m.onSelectWaypoint = (seq: number) => {
      missionState.selected = seq;
      selected = seq;
      // 必须 refresh：snap.selectedItem 是 refresh() 里同步的，
      // 少了这一步点地图上的航点不会弹出卡片。
      refresh();
    };
    m.onDeleteWaypoint = (seq: number) => {
      removeWaypoint(seq);
      if (missionState.selected === seq) missionState.selected = 0;
      refresh();
    };
    m.onContextMenu = (lat: number, lon: number, x: number, y: number) => {
      openCtxMenu(lat, lon, x, y);
    };
    m.setEditEnabled(false);

    // GUIDED 目标点：状态变化时同步给地图（目标可能由别处设置，比如状态栏按钮）
    const syncGuided = (): void => {
      const t = guidedState.target;
      m.setGuidedTarget(t?.lat ?? 0, t?.lon ?? 0, t !== null);
    };
    syncGuided();
    const offGuided = onGuided(syncGuided);

    const unregister = registerPanelFps(panelId, () => map?.fps ?? 0);

    const wpParam = params.get('waypoints');
    const count = wpParam !== null ? Math.max(0, Math.floor(Number(wpParam))) : 0;
    if (count > 0) m.setWaypoints(syntheticWaypoints(count), count);

    const poll = window.setInterval(refresh, 200);
    refresh();

    return () => {
      window.clearInterval(poll);
      window.clearInterval(fenceTimer);
      releaseParams();
      unregister();
      offGuided();
      m.stop();
      map = null;
    };
  });

  $effect(() => {
    map?.setEditEnabled(edit && snap.available);
  });

  $effect(() => {
    const wanted = typeof config.provider === 'string' ? config.provider : '';
    const next = providerById(wanted);
    if (next === undefined) return;
    if (map !== null && map.provider.id !== next.id) map.setProvider(next);
  });

  function syntheticWaypoints(n: number): Float32Array {
    const pts = new Float32Array(n * 2);
    let seed = 0x2545f491;
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let i = 0; i < n; i++) {
      pts[i * 2] = 39.9087 + (rnd() - 0.5) * 0.012;
      pts[i * 2 + 1] = 116.3975 + (rnd() - 0.5) * 0.012;
    }
    return pts;
  }

  function onUploadClick(): void {
    const gate = canUpload();
    if (!gate.ok) {
      missionState.error = gate.reason;
      refresh();
      return;
    }
    confirmOpen = true;
  }

  function doUpload(): void {
    confirmOpen = false;
    submitUpload();
    refresh();
  }

  function applyAlt(): void {
    const it = selectedItem;
    if (it === null) return;
    const v = Number(altDraft);
    if (!Number.isFinite(v) || v < -100 || v > 10000) return;
    patchWaypoint(it.seq, { alt: v });
    refresh();
  }

  const diff = $derived.by(() => {
    void rev;
    return diffWithRemote();
  });

  const statusText = $derived(
    (() => {
      if (!snap.available) return '任务通道不可用（回放/离线：没有飞控可写）';
      if (snap.stage === 'running') return snap.dir + ' ' + snap.received + ' / ' + (snap.total > 0 ? snap.total : '?');
      if (snap.stage === 'failed' && snap.error !== '') return '失败：' + snap.error;
      if (snap.error !== '') return snap.error;
      return '';
    })()
  );
</script>

<div class="mp">
  <div class="bar">
    <!-- 地图源选择：改 config.provider 会持久化到布局里 -->
    <select
      class="src"
      title="地图源（混合图 = 底图 + 透明注记层）"
      onchange={(e) => setConfig({ provider: (e.currentTarget as HTMLSelectElement).value })}
    >
      {#each PROVIDERS as pv (pv.id)}
        <option value={pv.id} selected={config.provider === pv.id}>
          {pv.name}{pv.overlayTemplate ? '（混合）' : ''}
        </option>
      {/each}
    </select>
    <button
      class="tb"
      disabled={!snap.available}
      onclick={() => {
        requestDownload();
        refresh();
      }}
    >
      下载
    </button>
    <button
      class="tb"
      class:on={edit}
      disabled={!snap.available}
      onclick={() => {
        edit = !edit;
      }}
    >
      编辑
    </button>
    <button class="tb warn" disabled={!snap.available || !edit} onclick={onUploadClick}>上传</button>
    <span class="grow"></span>
    <!-- 飞机居中 / 跟随：飞行时最常用的两个动作，放工具栏右侧固定位置 -->
    <button
      class="tb"
      class:on={mapDebug.follow}
      title="视角锁定飞机（拖动地图会自动取消）"
      onclick={() => {
        map?.setFollow(!mapDebug.follow);
        refreshDebug();
      }}
    >
      跟随
    </button>
    <button
      class="tb"
      title="把飞机移回地图中心（不改变跟随状态）"
      onclick={() => {
        map?.centerOnAircraft();
        refreshDebug();
      }}
    >
      回中
    </button>
    <button
      class="tb"
      disabled={!snap.available || !edit}
      onclick={() => {
        clearLocal();
        refresh();
      }}
    >
      清空
    </button>
    <span class="grow"></span>
    <span class="cnt">
      本地 <b>{snap.localCount}</b> / 飞控 <b>{snap.remoteCount}</b>
      {#if snap.hasHome}<span class="home">H</span>{/if}
      {#if snap.touched}<span class="dirty">未上传改动</span>{/if}
    </span>
  </div>

  {#if statusText !== ''}
    <div class="note" class:err={snap.stage === 'failed' || snap.error !== ''} class:run={snap.stage === 'running'}>
      {statusText}
    </div>
  {/if}

  {#if hover !== '' && edit}
    <div class="hover">{hover}</div>
  {/if}

  <div class="body">
    <!-- 航点列表：MP 的航点管理就是左边一张表、右边一张图。
         列表与地图双向联动：点行选中并居中，点图上的点选中对应行。 -->
    <div class="wplist">
      <div class="wl-h">
        <b>航点</b>
        <span class="grow"></span>
        <span class="wl-n">{snap.localCount}</span>
      </div>
      <div class="wl-scroll">
        {#each snap.items as it (it.seq)}
          <div
            class="wl-row"
            class:sel={selected === it.seq}
            role="button"
            tabindex="0"
            onclick={() => selectWp(it.seq)}
            onkeydown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') selectWp(it.seq);
            }}
          >
            <span class="wl-seq">{it.seq}</span>
            <span class="wl-cmd" title={CMD_NAMES[it.command] ?? String(it.command)}>
              {CMD_NAMES[it.command] ?? it.command}
            </span>
            <!--
              **不带坐标的命令不显示经纬度**。
              DO_ 系（改变速/延时/设舵机…）的 mission item 里 lat/lon 是 0，
              照原样打出来就是 `0.00000 / 0.00000`——
              用户会以为这一项在大西洋上，而且会疑惑「为什么它不飞过去」。
              显示 `—` 并在 title 里说明原因。
            -->
            {#if coordsUsed(it.command).lat}
              <span class="wl-alt">{it.alt.toFixed(0)}m</span>
              <span class="wl-ll">{it.lat.toFixed(5)}<br />{it.lon.toFixed(5)}</span>
            {:else}
              <span class="wl-alt dimmed" title={coordTooltip(it.command)}>—</span>
              <span class="wl-ll dimmed">无坐标</span>
            {/if}
          </div>
        {/each}
        {#if snap.items.length === 0}
          <div class="wl-empty">
            {#if edit}双击地图空白处添加航点{:else}点「编辑」后可以增加/移动航点{/if}
          </div>
        {/if}
      </div>
      {#if missionState.remoteHome !== null}
        <div class="wl-home" title="起飞点（seq=0，不可编辑）">
          <span class="wl-seq h">H</span>
          <span class="wl-ll">
            {missionState.remoteHome.lat.toFixed(5)}<br />{missionState.remoteHome.lon.toFixed(5)}
          </span>
        </div>
      {/if}
    </div>

    <div class="cw">
      <canvas bind:this={el}></canvas>

      <!-- 右键菜单。定位用屏幕坐标（地图可能还跟着飞机动），
           但发命令用地理坐标——两样都要。 -->
      {#if ctxMenu !== null}
        <div class="ctxmenu" style:left={ctxMenu.x + 'px'} style:top={ctxMenu.y + 'px'}>
          <div class="ctxcoord">{ctxMenu.lat.toFixed(6)}, {ctxMenu.lon.toFixed(6)}</div>
          <div class="ctxalt">
            <span>高度</span>
            <input type="number" min="1" max="500" bind:value={gotoAlt} />
            <span class="unit">m</span>
          </div>
          <button class="ctxitem primary" onclick={flyToHere}>✈ 飞到此处</button>
          <button
            class="ctxitem"
            disabled={!edit}
            title={edit ? '' : '需要先开启航点编辑'}
            onclick={() => {
              if (ctxMenu !== null) addWaypoint(ctxMenu.lat, ctxMenu.lon, missionState.selected);
              refresh();
              ctxMenu = null;
            }}
          >
            ＋ 在此加航点
          </button>
          <button class="ctxitem" onclick={() => (ctxMenu = null)}>取消</button>
          {#if gotoNote !== ''}<div class="ctxnote">{gotoNote}</div>{/if}
        </div>
      {/if}

      <!-- 航点参数卡片：点地图上的航点就浮出来，不用去顶部工具栏找。
         放地图上是因为'改的是地图上的那个点'，位置本身就是上下文。 -->
      {#if selectedItem !== null && edit}
        <div class="wpcard">
          <div class="wc-h">
            <b>航点 #{selectedItem.seq}</b>
            <span class="grow"></span>
            <button
              class="wc-x"
              title="关闭"
              onclick={() => {
                missionState.selected = 0;
                refresh();
              }}
            >
              ×
            </button>
          </div>
          {#if !coordUse.lat}
            <div class="wc-hint">这个动作不用经纬度（用 home 或当前位置），改了不起作用</div>
          {/if}
          <label class="wc-row" class:off={!coordUse.lat}>
            <span>纬度</span>
            <input
              type="text"
              inputmode="decimal"
              disabled={!coordUse.lat}
              value={latDraft}
              oninput={(e) => (latDraft = (e.currentTarget as HTMLInputElement).value)}
              onkeydown={(e) => {
                if (e.key === 'Enter') applyCoord();
              }}
            />
          </label>
          <label class="wc-row" class:off={!coordUse.lon}>
            <span>经度</span>
            <input
              type="text"
              inputmode="decimal"
              disabled={!coordUse.lon}
              value={lonDraft}
              oninput={(e) => (lonDraft = (e.currentTarget as HTMLInputElement).value)}
              onkeydown={(e) => {
                if (e.key === 'Enter') applyCoord();
              }}
            />
          </label>
          <label class="wc-row" class:off={!coordUse.alt}>
            <span>高度</span>
            <input
              type="text"
              inputmode="decimal"
              disabled={!coordUse.alt}
              value={altDraft}
              oninput={(e) => (altDraft = (e.currentTarget as HTMLInputElement).value)}
              onkeydown={(e) => {
                if (e.key === 'Enter') applyAlt();
              }}
            />
            <i>m</i>
          </label>
          <label class="wc-row">
            <span>动作</span>
            <select
              onchange={(e) => {
                patchWaypoint(selectedItem.seq, { command: Number((e.currentTarget as HTMLSelectElement).value) });
                refresh();
              }}
            >
              {#each Object.entries(CMD_NAMES) as [k, v] (k)}
                <option value={k} selected={selectedItem.command === Number(k)}>{v} ({k})</option>
              {/each}
            </select>
          </label>
          <label class="wc-row">
            <span>坐标系</span>
            <select
              title="高度基准：相对高度 = 相对 home；绝对高度 = 海拔"
              onchange={(e) => {
                patchWaypoint(selectedItem.seq, { frame: Number((e.currentTarget as HTMLSelectElement).value) });
                refresh();
              }}
            >
              {#each Object.entries(FRAME_NAMES) as [k, v] (k)}
                <option value={k} selected={selectedItem.frame === Number(k)}>{v} ({k})</option>
              {/each}
            </select>
          </label>

          <!-- param1..4：含义**随动作变化**，标签从 PARAM_LABELS 取；不适用的位灰掉 -->
          {#each paramLabels(selectedItem.command) as label, i (i)}
            <label class="wc-row" class:off={label === ''}>
              <span title={label}>{label === '' ? '—' : 'p' + (i + 1)}</span>
              <input
                type="text"
                inputmode="decimal"
                disabled={label === ''}
                value={paramDraft[i]}
                oninput={(e) => (paramDraft[i] = (e.currentTarget as HTMLInputElement).value)}
                onkeydown={(e) => {
                  if (e.key === 'Enter') applyParams();
                }}
              />
              <i>{label}</i>
            </label>
          {/each}

          <label class="wc-row">
            <span>继续</span>
            <input
              type="checkbox"
              checked={selectedItem.autocontinue}
              onchange={(e) => {
                patchWaypoint(selectedItem.seq, { autocontinue: (e.currentTarget as HTMLInputElement).checked });
                refresh();
              }}
            />
            <i>关 = 到点停住等指令</i>
          </label>

          <div class="wc-f">
            <span class="grow"></span>
            <button
              class="wc-del"
              onclick={() => {
                removeWaypoint(selectedItem.seq);
                missionState.selected = 0;
                refresh();
              }}
            >
              删除
            </button>
          </div>
        </div>
      {/if}
    </div>
  </div>

  {#if confirmOpen}
    <div class="modal">
      <div class="box">
        <h4>确认上传任务？</h4>
        <p class="danger">这会<b>整体替换</b>飞控上的任务（不是增量）。</p>
        <p>
          与飞控现有任务对比：新增 <b>{diff.added}</b> · 删除 <b>{diff.removed}</b> · 移动 <b>{diff.moved}</b> · 合计
          <b>{diff.total}</b> 条
        </p>
        <p class="dim">上传完成后会自动再下载一次核对。飞行中请勿上传。</p>
        <div class="row">
          <button class="tb warn" onclick={doUpload}>确认上传</button>
          <button class="tb" onclick={() => (confirmOpen = false)}>取消</button>
        </div>
      </div>
    </div>
  {/if}
</div>

<style>
  /* 主体：左列表 + 右地图 */
  .body {
    flex: 1;
    min-height: 0;
    display: flex;
  }
  .wplist {
    width: 15rem;
    min-width: 12rem;
    display: flex;
    flex-direction: column;
    border-right: 1px solid #1b2733;
    background: #0b131a;
  }
  .wl-h {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 8px;
    font-size: 11px;
    color: #8aa4bb;
    border-bottom: 1px solid #1b2733;
  }
  .wl-n {
    color: #4aa3ff;
    font-family: ui-monospace, monospace;
  }
  .wl-scroll {
    flex: 1;
    overflow-y: auto;
    overflow-x: hidden;
  }
  .wl-row {
    display: grid;
    grid-template-columns: 1.6rem 1fr 3rem;
    grid-template-rows: auto auto;
    gap: 0 6px;
    padding: 4px 8px;
    font-size: 11px;
    color: #cfe3f5;
    cursor: pointer;
    border-left: 2px solid transparent;
  }
  .wl-row:hover {
    background: #121c26;
  }
  .wl-row.sel {
    background: #16283a;
    border-left-color: #4aa3ff;
  }
  .dimmed {
    color: #3d4f5e;
    font-style: italic;
  }
  .wl-seq {
    grid-row: span 2;
    color: #4aa3ff;
    font-family: ui-monospace, monospace;
    align-self: center;
  }
  .wl-cmd {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .wl-alt {
    color: #ffb020;
    font-family: ui-monospace, monospace;
    text-align: right;
  }
  .wl-ll {
    grid-column: 2 / span 2;
    color: #6c8399;
    font-family: ui-monospace, monospace;
    font-size: 10px;
    line-height: 1.25;
  }
  .wl-empty {
    padding: 12px 10px;
    font-size: 11px;
    color: #5d7486;
    line-height: 1.6;
  }
  .wl-home {
    display: grid;
    grid-template-columns: 1.6rem 1fr;
    gap: 6px;
    padding: 4px 8px;
    border-top: 1px solid #1b2733;
    font-size: 11px;
  }
  .wl-seq.h {
    color: #ffb020;
    font-family: ui-monospace, monospace;
  }

  .mp {
    position: relative;
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 3px 5px;
    border-bottom: 1px solid #101a24;
    flex: 0 0 auto;
    flex-wrap: wrap;
  }
  .tb {
    font: inherit;
    font-size: 10px;
    color: #8ea4b5;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 8px;
    cursor: pointer;
  }
  .tb.on {
    color: #06090d;
    background: #35d07f;
    border-color: #35d07f;
  }
  /* 地图源下拉：宽度随内容，别让它挤掉按钮 */
  .src {
    max-width: 15rem;
    padding: 2px 4px;
    background: #111a24;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-size: 11px;
  }

  .tb.warn {
    color: #ffb020;
    border-color: #4a3a12;
  }
  .tb:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }
  .grow {
    flex: 1 1 auto;
  }
  .cnt {
    font-size: 10px;
    color: #5d7486;
    white-space: nowrap;
  }
  .cnt b {
    color: #c9d7e2;
  }
  .cnt .home {
    color: #ffb020;
    border: 1px solid #4a3a12;
    border-radius: 3px;
    padding: 0 4px;
    margin-left: 5px;
  }
  .dirty {
    color: #ffb020;
    margin-left: 6px;
  }
  .note {
    padding: 2px 6px;
    font-size: 10px;
    color: #5d7486;
    background: #0a1219;
    border-bottom: 1px solid #101a24;
  }
  .note.run {
    color: #ffb020;
  }
  .note.err {
    color: #ff6b6b;
  }
  .hover {
    position: absolute;
    left: 8px;
    top: 30px;
    font-size: 10px;
    color: #4aa3ff;
    background: rgba(6, 9, 13, 0.8);
    padding: 1px 5px;
    border-radius: 3px;
    pointer-events: none;
    z-index: 3;
  }
  /* 航点参数卡片：浮在地图右下角 */
  .wpcard {
    position: absolute;
    right: 8px;
    bottom: 8px;
    width: 15rem;
    padding: 6px 8px;
    background: rgba(10, 18, 26, 0.94);
    border: 1px solid #2b3d4f;
    border-radius: 5px;
    box-shadow: 0 6px 20px #0008;
    font-size: 11px;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .wc-h {
    display: flex;
    align-items: center;
    gap: 4px;
    color: #4aa3ff;
    padding-bottom: 2px;
  }
  .wc-x {
    background: none;
    border: none;
    color: #6c8399;
    font-size: 14px;
    line-height: 1;
    cursor: pointer;
    padding: 0 2px;
  }
  .wc-x:hover {
    color: #ff6b6b;
  }
  .wc-row {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .wc-row > span {
    width: 2.2rem;
    color: #8aa4bb;
  }
  .wc-row > input {
    flex: 1;
    min-width: 0;
    padding: 2px 4px;
    background: #0a1218;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
  }
  .wc-row > select {
    flex: 1;
    min-width: 0;
    padding: 2px 4px;
    background: #0a1218;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-size: 11px;
  }
  .wc-row > i {
    color: #6c8399;
    font-style: normal;
  }
  .wc-hint {
    font-size: 10px;
    color: #d9a441;
    background: #2a2113;
    border: 1px solid #4a3a1d;
    border-radius: 3px;
    padding: 3px 5px;
    line-height: 1.35;
  }
  .wc-row.off > input,
  .wc-row.off > span,
  .wc-row.off > i {
    opacity: 0.35;
  }

  .wc-f {
    display: flex;
    align-items: center;
    gap: 4px;
    padding-top: 2px;
  }
  .wc-del {
    padding: 2px 8px;
    background: #3a1d1d;
    color: #ffb0b0;
    border: 1px solid #5a2a2a;
    border-radius: 3px;
    font-size: 11px;
    cursor: pointer;
  }
  .wc-del:hover {
    background: #4a2424;
  }

  .ctxmenu {
    position: absolute;
    z-index: 20;
    min-width: 178px;
    background: #0b131a;
    border: 1px solid #24303d;
    border-radius: 4px;
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.55);
    padding: 5px;
    font-size: 11px;
    /* 菜单不要超出地图右/下边缘 */
    max-width: 240px;
  }
  .ctxcoord {
    font-family: ui-monospace, monospace;
    font-size: 10px;
    color: #5d7486;
    padding: 2px 4px 4px;
    border-bottom: 1px solid #16222d;
    margin-bottom: 4px;
  }
  .ctxalt {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 2px 4px 5px;
    color: #8aa4bb;
  }
  .ctxalt input {
    width: 4.2rem;
    background: #0a1218;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-size: 11px;
    padding: 1px 4px;
  }
  .ctxalt .unit {
    font-size: 9px;
    color: #5d7486;
  }
  .ctxitem {
    display: block;
    width: 100%;
    text-align: left;
    background: none;
    border: none;
    color: #c9d7e2;
    font-size: 11px;
    padding: 4px 6px;
    border-radius: 3px;
    cursor: pointer;
  }
  .ctxitem:hover:not(:disabled) {
    background: #16222e;
  }
  .ctxitem:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .ctxitem.primary {
    color: #79c0ff;
    font-weight: 600;
  }
  .ctxnote {
    font-size: 10px;
    color: #ffb020;
    padding: 4px 6px 2px;
    line-height: 1.5;
    border-top: 1px solid #16222d;
    margin-top: 3px;
  }
  .cw {
    flex: 1 1 auto;
    min-height: 0;
    position: relative;
  }
  canvas {
    display: block;
    width: 100%;
    height: 100%;
    touch-action: none;
  }
  .modal {
    position: absolute;
    inset: 0;
    background: rgba(4, 7, 10, 0.72);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 10;
  }
  .box {
    max-width: 380px;
    background: #0d1822;
    border: 1px solid #4a3a12;
    border-radius: 6px;
    padding: 12px 14px;
    font-size: 11px;
    color: #c9d7e2;
    line-height: 1.6;
  }
  .box h4 {
    margin: 0 0 6px;
    color: #ffb020;
    font-size: 12px;
  }
  .box p {
    margin: 4px 0;
  }
  .danger {
    color: #ff9d9d;
  }
  .dim {
    color: #5d7486;
    font-size: 10px;
  }
  .row {
    display: flex;
    gap: 8px;
    margin-top: 10px;
  }
</style>

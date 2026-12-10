<script lang="ts">
  /**
   * 工作台外壳（docs/STUDIO.md §4）。
   *
   * 三层责任分得很清：
   *   1. 数据源（ws / mock）—— 只往 state/telemetry 的 Float32Array 里写；
   *   2. 布局（本文件 + studio/）—— 只在用户操作时变，低频；
   *   3. 面板（studio/panels/）—— 高频面板自己在 rAF 里读数组，不经过 Svelte。
   * 这三层之间没有"数据流"，只有两个共享点：telemetry 的缓冲区、控制帧回调。
   */
  import { onMount } from 'svelte';
  import Layout from './studio/Layout.svelte';
  import AiDock from './studio/AiDock.svelte';
  import SettingsDock from './studio/SettingsDock.svelte';
  import type { PanelActions } from './studio/PanelFrame.svelte';
  import type { LayoutDoc, LayoutNode } from './studio/types';
  import { changePanelType, removePanel, splitPanel, validateLayout } from './studio/layout';
  import { PRESETS, PRESET_GROUPS, presetById, presetsInGroup } from './studio/presets';
  import { getPanel } from './studio/registry';
  import {
    clearPresetLayout,
    clearStorage,
    loadCurrentPresetId,
    loadFromStorage,
    loadFromUrl,
    loadPresetLayout,
    saveCurrentPresetId,
    savePresetLayout,
    saveToStorage,
    shareUrl
  } from './studio/storage';
  import { migrateLayout } from './studio/panelMigration';
  import { createLink, type LinkHandle, type LinkUiState } from './lib/ws';
  import { startMockSource, type MockHandle } from './lib/mock';
  import { ingestStatustext } from './studio/messagesFeed';
  import { currentLang, toggleLang } from './lib/i18n/lang.svelte';
  import { ingestDropped, ingestRaw, getSubscription, setRawSource, type RawSource } from './studio/rawFeed';
  import { createMockRawSource } from './studio/mockRaw';
  import {
    ingestParamsFrame,
    ingestParamsJson,
    setParamsSource,
    noteAutopilot,
    setParamsTransport,
    onLinkReady,
    type ParamsSource
  } from './studio/paramsFeed';
  import { ingestMissionFrame, missionState, setMissionAvailable, setMissionTransport } from './studio/missionFeed';
  import { ingestLogFrame, onLogLinkReady, setLogAvailable, setLogTransport } from './studio/logFeed';
  import { ingestCommandFrame, setCommandAvailable, setCommandTransport } from './studio/commandFeed';
  import { ingestFirmwareFrame } from './studio/firmwareFeed';
  import { ingestCommandLong, ingestMagCalProgress, ingestMagCalReport } from './studio/calibFeed';
  import { ingestManualError, setManualTransport } from './studio/manualFeed';
  import { ingestGuidedAck, ingestGuidedCancelled, ingestGuidedError } from './studio/guidedFeed';
  import { ingestRtkGps, ingestRtkStatus } from './studio/rtkFeed.svelte.ts';
  import { setStreams } from './studio/streamFeed';
  import { createMockParamsSource, mockParamsWrite } from './studio/paramsMock';
  import { encodeParamsList, encodeParamsSearch } from './lib/decode';
  import Timeline from './studio/Timeline.svelte';
  import {
    ingestReplayFrame,
    noteEndpoint,
    noteNotReplay,
    replay,
    requestInfo,
    setReplayTransport,
    setSnapshotRequester
  } from './studio/replay';
  import { stats } from './state/telemetry';
  import type { ControlFrame, LinkPhase, VehicleInfoFrame } from './lib/decode';
  // 飞控身份的共享落点：参数面板要靠它说清「pdef 与固件不匹配」是跟哪个版本不匹配
  import { noteVehicleInfo } from './lib/vehicleInfo';

  type Source = 'url' | 'storage' | 'preset';

  /**
   * 这台设备该用哪套预设。
   *
   * 手机竖屏的 CSS 宽度约 412 px，三栏布局每栏只剩 137 px（标题栏都会截断），
   * 所以**首次打开**直接给移动预设；横屏手机（约 892 px）足够看三栏，仍走「飞行」。
   * 只在没有存档/分享链接时生效——用户自己排过的布局永远优先。
   */
  function defaultPresetId(): string {
    // 手机（含横屏）与小平板：宽度不足 1100 或高度不足 700，三栏里每栏只剩 300 px，
    // 标题栏都要截断，直接给移动预设。
    if (window.innerWidth < 1100 || window.innerHeight < 700) return 'mobile';
    return 'flight';
  }

  /** 优先级：分享链接 > 本地存储 > 预设（见 studio/storage.ts 头注释） */
  function initialLayout(): { doc: LayoutDoc; source: Source; presetId: string | null } {
    const fromUrl = loadFromUrl(location.search);
    // 分享链接里的旧面板类型也要接住（链接可能是几天前生成的）
    if (fromUrl !== null) return { doc: migrateLayout(fromUrl).doc, source: 'url', presetId: null };
    const stored = loadFromStorage();
    if (stored !== null) {
      const m = migrateLayout(stored);
      // 迁移结果写回：否则每次刷新都要再算，而且用户下次打开还是旧的
      if (m.changed) saveToStorage(m.doc);
      // 记着「这份布局是从哪套预设改出来的」：刷新后再编辑要能写回那套的存档
      return { doc: m.doc, source: 'storage', presetId: loadCurrentPresetId() };
    }
    const id = defaultPresetId();
    const saved = loadPresetLayout(id);
    const doc = saved ?? (presetById(id) ?? presetById('flight')!).build();
    return { doc, source: 'preset', presetId: id };
  }

  const initial = initialLayout();

  // 布局是低频状态：只在用户操作时变，和遥测完全无关（PITFALLS F2）。
  let layout = $state<LayoutDoc>(initial.doc);
  let editing = $state(false);
  let layoutSource = $state<Source>(initial.source);
  /** 当前这份布局是从哪套预设改出来的（null = 分享链接导入的自定义布局） */
  let currentPresetId = $state<string | null>(initial.presetId);
  let hint = $state('');

  let ui = $state({
    missionLocal: 0,
    missionRemote: 0,
    missionTouched: false,
    missionAvailable: false,
    link: 'disconnected' as LinkUiState,
    rxFps: 0,
    seq: -1,
    drop: 0,
    seen: 0,
    server: '',
    proto: 0,
    /** 数据源：live / replay（从 status.endpoint 与 replay.* 帧综合判断） */
    datasource: 'unknown' as 'unknown' | 'live' | 'replay',
    endpoint: '',
    /** 飞控模式名（status.mode，§3 field 43 的字符串落点） */
    mode: '',
    /**
     * 飞控身份（vehicle.info）。`null` = 还没收到。
     *
     * 取自 AUTOPILOT_VERSION，每条链路只请求一次，
     * 所以 `hello` 里也带一份——否则刷新页面后这里永远是空的。
     */
    vehicle: null as VehicleInfoFrame | null,
    lastError: ''
  });

  // ---- 连接管理：不重启 gcsd 就能换数据源 ----
  //
  // 这里**不放预设清单**。原来那五个固定项（SITL / UDP 14550 / COM3 ...）看着方便，
  // 实际是让人在一堆跟自己无关的条目里找，而且一旦哪一项写死错了（比如 COM3 根本
  // 不存在），点它就是一次失败的连接，还看不出错在哪。
  //
  // 取而代之两条路：
  //   1. 「自动连接」—— 后端按 Mission Planner 的顺序挨个探测（TCP 5760/5763/5762 →
  //      本机串口 115200/57600 → UDP 14550），找到哪个就连哪个，并把结果告诉你；
  //   2. 「最近使用」—— 只记你自己连过的端点，不是我们猜的。

  /**
   * 用户自己加过的数据源（持久化到 localStorage）。
   *
   * 与 `LINK_PRESETS` 分开：那五个是内置的、**不能删**（删了下次还得手打），
   * 这里的是用户在现场临时加的（比如某个固定的机载 IP）。
   */
  const LINK_CUSTOM_KEY = 'rgcs.links.custom';
  let linkCustom: string[] = $state(loadCustomLinks());

  function loadCustomLinks(): string[] {
    try {
      const raw = localStorage.getItem(LINK_CUSTOM_KEY);
      if (raw === null) return [];
      const arr: unknown = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      return arr.filter((x): x is string => typeof x === 'string').slice(0, 20);
    } catch {
      return [];
    }
  }

  function saveCustomLinks(next: string[]): void {
    linkCustom = next;
    try {
      localStorage.setItem(LINK_CUSTOM_KEY, JSON.stringify(next));
    } catch {
      /* 存不下（隐私模式/配额满）不影响本次会话 */
    }
  }

  /** 连接成功后把该端点记进「最近使用」（去重，最多 20 条） */
  function rememberLink(source: string): void {
    const s = source.trim();
    if (s === '') return;
    if (linkCustom.includes(s)) return;
    saveCustomLinks([s, ...linkCustom].slice(0, 20));
  }
  let linkOpen = $state(false);

  // ---- 结构化连接表单 ----
  //
  // 为什么做成表单而不是让用户手打 `serial:COM14:57600`：
  // 那个格式有三种冒号、顺序还不同（`udpin:0.0.0.0:14550` vs `serial:COM:BAUD`），
  // 现场手打极易出错，而**错一个字符的表现是「连不上」，看不出错在哪**。
  type LinkKind = 'serial' | 'btspp' | 'btle' | 'tcp' | 'udpin' | 'udpout';
  let formKind = $state<LinkKind>('serial');
  let formPort = $state('COM14');
  let formBaud = $state(57600);
  let formHost = $state('127.0.0.1');
  let formNetPort = $state(5760);
  /** BLE 设备名（btle: 后缀） */
  let formBt = $state('');
  /** 扫描到的 BLE 设备（bt.devices 帧） */
  let btDevices = $state<{ name: string; addr: string; rssi: number }[]>([]);
  let btScanning = $state(false);

  /** 本机串口（来自 serial.list）。kind 用来把蓝牙 SPP 口单独分出来 */
  let serialPorts = $state<{ name: string; desc: string; kind?: string }[]>([]);

  const btSppPorts = $derived(serialPorts.filter((p) => p.kind === 'bluetooth'));

  const BAUD_RATES = [57600, 115200, 921600, 460800, 230400, 38400] as const;

  /** 按当前表单拼出 source 字符串。**拼法必须与后端 Endpoint::from_str 一致**。 */
  const formSource = $derived.by(() => {
    switch (formKind) {
      case 'serial':
      case 'btspp':
        // 蓝牙 SPP 配对后就是一个 COM 口，端点写法与普通串口完全一样。
        // 这里不另造 bt: 协议，是因为后端也确实是当串口打开的。
        return 'serial:' + formPort + ':' + formBaud;
      case 'btle':
        return formBt.trim() === '' ? '' : 'btle:' + formBt.trim();
      case 'tcp':
        return 'tcp:' + formHost + ':' + formNetPort;
      case 'udpin':
        return 'udpin:0.0.0.0:' + formNetPort;
      case 'udpout':
        return 'udpout:' + formHost + ':' + formNetPort;
    }
  });

  function refreshSerialPorts(): void {
    controlSink?.(JSON.stringify({ type: 'serial.list' }));
  }
  /** 切换请求提交后的短暂反馈 */
  let linkNote = $state('');
  /**
   * 发控制帧的出口。`link` 是初始化函数里的局部变量，模块级拿不到，
   * 所以这里存一份引用（初始化时赋值）。
   */
  let controlSink: ((text: string) => boolean) | null = null;

  const LINK_LABEL: Record<LinkUiState, string> = {
    connected: 'connected',
    connecting: 'connecting',
    reconnecting: 'reconnecting',
    disconnected: 'disconnected',
    offline: 'offline',
    mock: 'mock'
  };

  /**
   * 链路状态 —— 来自 `link.status` 帧（1 Hz + 阶段变化时立即推送）。
   *
   * 为什么不复用 `ui.link`：那个是**浏览器 ↔ gcsd** 的 WebSocket 状态。
   * 用户看到「connected」时以为飞机连上了，其实只是页面连上了本地进程。
   * 真正的飞控链路是这一个，两者必须分开显示。
   */
  let ls = $state({
    phase: 'idle' as LinkPhase,
    endpoint: '',
    hbAge: null as number | null,
    vehicle: false,
    error: ''
  });

  const PHASE_LABEL: Record<LinkPhase, string> = {
    idle: '未连接',
    connecting: '连接中',
    connected: '已连接',
    disconnected: '已断开'
  };

  /** 顶部胶囊的颜色语义：连上但飞控不说话是**警告色**，不是绿色 */
  const phaseColor = $derived(
    ls.phase === 'connected' ? (ls.vehicle ? 'ok' : 'warn') : ls.phase === 'connecting' ? 'wait' : 'off'
  );
  const phaseText = $derived(ls.phase === 'connected' ? (ls.vehicle ? '飞控在线' : '无心跳') : PHASE_LABEL[ls.phase]);
  const linkTip = $derived(
    [
      '页面 ↔ gcsd：' + (LINK_LABEL[ui.link] ?? ui.link),
      'gcsd ↔ 飞控：' + PHASE_LABEL[ls.phase],
      ls.endpoint ? '端点：' + ls.endpoint : '',
      ls.hbAge === null ? '心跳：还没收到' : '心跳：' + ls.hbAge.toFixed(1) + ' 秒前',
      ls.error ? '上次错误：' + ls.error : ''
    ]
      .filter((x) => x !== '')
      .join('\n')
  );

  /**
   * 顶部只留**一个**胶囊：把「页面 ↔ gcsd ↔ 飞控」压成一句。
   *
   * 原来拆成两个（一个 WS 状态 + 一个链路状态），两个都写 connected 时现场看起来
   * 就是「同一个字段显示了两次」，而且很容易被读成「飞机连上了」。现在一句话
   * 交代完整条链路；细节（端点、心跳秒数、上次错误）放 hover。
   */
  const pillText = $derived.by(() => {
    if (ui.link === 'mock') return 'mock';
    if (ui.link !== 'connected') return LINK_LABEL[ui.link] ?? ui.link;
    if (ls.phase === 'connected') return ls.vehicle ? '飞控在线' : '已连接 · 无心跳';
    if (ls.phase === 'disconnected') return '已断开 · 重连中';
    return PHASE_LABEL[ls.phase];
  });
  const pillTone = $derived.by(() => {
    if (ui.link === 'mock') return 'off';
    if (ui.link !== 'connected') return 'off';
    if (ls.phase === 'connected') return ls.vehicle ? 'ok' : 'warn';
    if (ls.phase === 'connecting' || ls.phase === 'disconnected') return 'wait';
    return 'off';
  });

  /** 提交切换请求。失败时不关浮层，让用户能改输入再试。 */
  function switchLink(source: string): void {
    const s = source.trim();
    if (s === '') {
      linkNote = '还没选端点';
      return;
    }
    const ok = controlSink?.(JSON.stringify({ type: 'link.connect', source: s })) ?? false;
    linkNote = ok ? '' : '没有可用的连接，无法提交切换';
    if (ok) {
      rememberLink(s);
    }
  }

  /** 断开。断开后**不会自动重连**，要用户再点一次连接。 */
  function disconnectLink(): void {
    const ok = controlSink?.(JSON.stringify({ type: 'link.disconnect' })) ?? false;
    linkNote = ok ? '' : '没有可用的连接，无法断开';
  }

  /** 自动连接（对标 Mission Planner 的 AutoConnect） */
  function autoConnect(): void {
    switchLink('auto');
  }

  /** 扫 BLE 设备 */
  function scanBt(): void {
    btScanning = true;
    controlSink?.(JSON.stringify({ type: 'bt.scan', secs: 3 }));
    // 3 秒扫描 + 一点传输余量；后端扫完会推 bt.devices / bt.error，这里只防「一直转」
    window.setTimeout(() => (btScanning = false), 6000);
  }

  /** 飞控身份的 hover 详情。板名不编——board_version 只是一串编号 */
  function vehicleTip(v: VehicleInfoFrame): string {
    return [
      '固件 ' + v.fw_name + ' ' + v.fw_version,
      '机型 ' + v.vehicle_type_name,
      '中间件 ' + v.middleware_version,
      '系统 ' + v.os_version,
      'board_version ' + v.board_version,
      'vendor ' + v.vendor_id + ' / product ' + v.product_id,
      'uid ' + v.uid
    ].join('\n');
  }

  function findPanel(node: LayoutNode, id: string): { type: string; config: Record<string, unknown> } | null {
    if (node.kind === 'panel') return node.id === id ? node : null;
    for (const child of node.children) {
      const hit = findPanel(child, id);
      if (hit !== null) return hit;
    }
    return null;
  }

  /** 拆分出来的新面板：和当前面板不同才有意义（hud↔map 互拆最常用） */
  function splitTypeFor(current: string): string {
    if (current === 'hud') return 'map';
    if (current === 'map') return 'hud';
    return 'hud';
  }

  function persist(): void {
    saveToStorage(layout);
    // **按预设分别存**：只存「当前这一份」的话，切到别的预设再切回来，
    // 就会用 preset.build() 重建默认值，用户刚才的编辑全没了（实测就是这么丢的）。
    if (currentPresetId !== null) savePresetLayout(currentPresetId, layout);
    layoutSource = 'preset';
  }

  const actions: PanelActions = {
    split(id, direction) {
      const target = findPanel(layout.root, id);
      const type = splitTypeFor(target?.type ?? 'hud');
      const cfg = getPanel(type)?.defaultConfig ?? {};
      const next = splitPanel(layout.root, id, direction, type, cfg);
      layout.root = next;
      persist();
    },
    close(id) {
      const next = removePanel(layout.root, id);
      if (next === null) {
        hint = '最后一个面板不能关——布局会变成空的';
        return;
      }
      layout.root = next;
      persist();
    },
    changeType(id, type) {
      const cfg = getPanel(type)?.defaultConfig ?? {};
      // **接返回值**：changePanelType 现在返回新对象（不可变更新），
      // 原地改不会让 Svelte 知道变了——那正是"切换失败"的根因。
      layout.root = changePanelType(layout.root, id, type, cfg);
      persist();
    },
    changeConfig(id, patch) {
      const node = findPanel(layout.root, id);
      if (node === null) return;
      node.config = { ...node.config, ...patch };
      persist();
    },
    changed() {
      persist();
    }
  };

  function applyPreset(id: string): void {
    const preset = presetById(id);
    if (preset === undefined) return;
    // 这套预设改过就用改过的，没改过才用默认布局
    layout = loadPresetLayout(id) ?? preset.build();
    currentPresetId = id;
    saveCurrentPresetId(id);
    persist();
  }

  function exportLayout(): void {
    const blob = new Blob([JSON.stringify(layout, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'rgcs-layout.json';
    a.click();
    URL.revokeObjectURL(url);
  }

  function importLayout(file: File): void {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        // 导入别人的布局和读 URL 参数一样不可信，走同一套校验
        const ok = validateLayout(JSON.parse(String(reader.result)));
        if (ok === null) {
          hint = '导入失败：不是合法的布局 JSON';
          return;
        }
        layout = ok;
        // 导入的是「别人的布局」，不挂到任何预设上，否则会把当前预设的存档覆盖掉
        currentPresetId = null;
        saveCurrentPresetId(null);
        saveToStorage(layout);
        layoutSource = 'preset';
        hint = '已导入布局';
      } catch {
        hint = '导入失败：JSON 解析错误';
      }
    };
    reader.readAsText(file);
  }

  function copyShareLink(): void {
    const url = shareUrl(layout, location.search);
    const p = navigator.clipboard?.writeText(url);
    if (p === undefined) {
      window.prompt('复制这个链接', url);
      return;
    }
    void p.then(
      () => {
        hint = '分享链接已复制';
      },
      () => {
        window.prompt('复制这个链接', url);
      }
    );
  }

  function resetLayout(): void {
    // 只重置**当前这一套**：别的预设的编辑不该被一起清掉
    const id = currentPresetId ?? defaultPresetId();
    clearPresetLayout(id);
    clearStorage();
    const preset = presetById(id) ?? presetById('flight')!;
    layout = preset.build();
    currentPresetId = preset.id;
    saveCurrentPresetId(preset.id);
    layoutSource = 'preset';
    hint = '已重置为「' + preset.name + '」预设';
  }

  onMount(() => {
    // 分享链接只用一次：直接把 ?layout= 从地址栏摘掉。
    // 否则用户改了布局、刷新页面，又会被 URL 里的旧布局覆盖回去（很难解释的"丢布局"）。
    if (initial.source === 'url') {
      const url = new URL(location.href);
      url.searchParams.delete('layout');
      history.replaceState(null, '', url.toString());
    }

    const params = new URLSearchParams(location.search);
    const useMock = params.get('mock') === '1';
    let link: LinkHandle | null = null;
    let mock: MockHandle | null = null;
    let rawSource: RawSource | null = null;
    let paramsSource: ParamsSource | null = null;

    if (useMock) {
      ui.link = 'mock';
      ui.server = 'mock';
      // ?hz=50 可把合成源提到 50 Hz（真机流率量级），用于"60 秒 × 50 Hz = 3000 点"的容量验收
      const hz = Number(params.get('hz'));
      mock = startMockSource(Number.isFinite(hz) && hz > 0 ? Math.min(120, hz) : 30);
      // raw 通道的合成源：字段名与原始单位对齐 proto/frames.md 的 source 列
      rawSource = createMockRawSource(ingestRaw, ingestDropped);
      // 参数合成源：5855 条元数据 30 页 + 1370 条值 7 帧，形状与真机一致
      paramsSource = createMockParamsSource(ingestParamsJson);
    } else {
      link = createLink({
        onState(state) {
          ui.link = state;
          // 断线重连后要重新订阅 raw：服务端不保留连接状态（proto/frames.md §4）
          if (state === 'connected' && rawSource !== null) {
            const sub = getSubscription();
            rawSource.configure(sub.names, sub.maxHz);
          }
          // rate 与 position 是服务端全局状态、跨连接保持（proto/replay.md §3 规则 5），
          // 所以每次连上都要重新问一次真实状态，不能假设从头开始。
          if (state === 'connected') requestInfo();
          // 面板 onMount 早于 WS OPEN 时那次 params.list 会被丢掉，这里补一次
          if (state === 'connected') onLinkReady();
          // 链路状态也补问一次：hello 里带的那份可能是断线前的旧值
          if (state === 'connected') controlSink?.(JSON.stringify({ type: 'link.status' }));
          // 任务通道只在真有飞控时可用；replay/mock 下服务端回 not_supported，
          // 所以直接按连接状态禁用编辑与上传（UI 要说明原因，而不是点了才报错）。
          setMissionAvailable(state === 'connected' && ui.datasource !== 'replay');
          setLogAvailable(state === 'connected');
          // 命令通道要真飞控：回放/合成源下服务端回 not_supported（proto/command.md §4）
          setCommandAvailable(state === 'connected' && ui.datasource !== 'replay');
          if (state === 'connected') onLogLinkReady();
        },
        onControl(frame: ControlFrame) {
          // replay.* / params.* 各有自己的状态机，先让它们吃掉
          if (ingestReplayFrame(frame)) return;
          if (ingestParamsFrame(frame)) return;
          if (ingestMissionFrame(frame as unknown as { type: string } & Record<string, unknown>)) return;
          if (ingestLogFrame(frame)) return;
          if (ingestCommandFrame(frame)) return;
          if (ingestFirmwareFrame(frame)) return;
          if (frame.type === 'hello') {
            ui.server = frame.server;
            ui.proto = frame.proto;
            // hello 里可能带一份 vehicle：那条消息每条链路只请求一次，
            // 不在这里恢复的话刷新页面后状态栏就空了
            if (frame.vehicle !== undefined) {
              ui.vehicle = frame.vehicle;
              noteVehicleInfo(frame.vehicle);
              // 元数据源跟着固件走：知道是 PX4 就要按 PX4 的参数表重拉一次
              noteAutopilot(frame.vehicle.autopilot);
            }
            // 数据流表：目标 vs 实际的「目标」那一半
            if (frame.streams !== undefined) setStreams(frame.streams);
          } else if (frame.type === 'status') {
            noteEndpoint(frame.endpoint);
            ui.endpoint = frame.endpoint;
            if (frame.mode !== undefined) ui.mode = frame.mode;
          } else if (frame.type === 'error') {
            if (frame.code === 'not_replay') noteNotReplay();
            if (frame.code === 'auth_failed') {
              // 直接告诉用户怎么解决，而不是把后端的原文丢到状态栏
              ui.lastError = '需要访问 token：在地址后加 ?token=XXX（与 gcsd 启动时的 --token 一致）';
            } else {
              ui.lastError = frame.code + (frame.message ? ': ' + frame.message : '');
            }
          } else if (frame.type === 'link.status') {
            ls.phase = frame.phase;
            ls.endpoint = frame.endpoint;
            ls.hbAge = frame.hb_age_s;
            ls.vehicle = frame.vehicle;
            ls.error = frame.error;
            // 端点也同步给「数据源」那一栏：两者本来就是同一个东西
            if (frame.endpoint !== '') ui.endpoint = frame.endpoint;
          } else if (frame.type === 'link.disconnected') {
            linkNote = '已断开';
          } else if (frame.type === 'rtk.status') {
            ingestRtkStatus(frame);
          } else if (frame.type === 'rtk.gps') {
            ingestRtkGps(frame);
          } else if (frame.type === 'bt.devices') {
            btDevices = frame.devices;
            btScanning = false;
            if (frame.devices.length === 0) linkNote = '没扫到 BLE 设备：确认模块已上电、没被手机连着';
            else if (formBt === '' && frame.devices[0] !== undefined) formBt = frame.devices[0].name;
          } else if (frame.type === 'bt.error') {
            btScanning = false;
            linkNote = frame.message;
          } else if (frame.type === 'serial.ports') {
            serialPorts = frame.ports;
            // 第一次拿到列表时，如果当前值不在列表里就自动选中第一个——
            // 让用户少点一次
            // 选一个「最可能是飞控」的口：USB 优先，其次未知，蓝牙 SPP 最后。
            // 用户点开下拉之前就该看到一个合理的默认值。
            if (frame.ports.length > 0 && !frame.ports.some((p) => p.name === formPort)) {
              const rank = (k?: string) => (k === 'usb' ? 0 : k === 'bluetooth' ? 2 : 1);
              const sorted = [...frame.ports].sort((a, b) => rank(a.kind) - rank(b.kind));
              formPort = sorted[0]!.name;
            }
          } else if (frame.type === 'vehicle.info') {
            ui.vehicle = frame;
            noteVehicleInfo(frame);
            noteAutopilot(frame.autopilot);
          } else if (frame.type === 'guided.ack') {
            ingestGuidedAck(frame);
          } else if (frame.type === 'guided.error') {
            ingestGuidedError(frame);
          } else if (frame.type === 'guided.cancelled') {
            ingestGuidedCancelled(frame);
          } else if (frame.type === 'manual.error') {
            // 两个参数分开传：`not_armed`/`forbidden` 要翻译成中文
            ingestManualError(frame.code, frame.message);
          } else if (frame.type === 'statustext') {
            ingestStatustext(frame);
          } else if (frame.type === 'command.long') {
            ingestCommandLong(frame);
          } else if (frame.type === 'magcal.progress') {
            ingestMagCalProgress(frame);
          } else if (frame.type === 'magcal.report') {
            ingestMagCalReport(frame);
          } else if (frame.type === 'raw') {
            ingestRaw(frame);
          } else if (frame.type === 'raw.dropped') {
            ingestDropped(frame.dropped);
          } else if (frame.type === 'raw.error') {
            console.warn('[raw] ' + frame.code + ': ' + frame.message);
          }
        }
      });
      controlSink = (text: string) => link?.sendControl(text) ?? false;
      // 手动控制走同一条控制通道，但语义独立（见 manualFeed.ts 顶部）
      setManualTransport(controlSink);
      link.start();
      rawSource = {
        configure(rawNames: string[], rawMaxHz: number) {
          if (rawMaxHz <= 0) link?.rawUnsubscribe();
          else link?.rawSubscribe(rawNames, rawMaxHz);
        },
        stop() {
          link?.rawUnsubscribe();
        }
      };
    }

    if (rawSource !== null) setRawSource(rawSource);
    if (paramsSource === null && link !== null) {
      // 真链路：参数帧走文本控制帧
      paramsSource = {
        requestList: () => void link?.sendControl(encodeParamsList()),
        search: (q: string, limit: number) => void link?.sendControl(encodeParamsSearch(q, limit)),
        // 非查询类指令（目前只有 params.meta-update）直接透传
        sendRaw: (json: string) => void link?.sendControl(json),
        stop: () => {}
      };
    }
    if (paramsSource !== null) setParamsSource(paramsSource);
    // 写入通道：真链路直接发；mock 模式下走本地模拟（queued→pending→done），
    // 这样 DSL 的 cond 联动 / bitmask 合成 / 写入状态机在离线环境也能被完整验证。
    setMissionTransport(link !== null ? (text: string) => link.sendControl(text) : null);
    // 日志通道不依赖飞控：只要有连接就能用（--synth / 回放模式同样可以）
    setLogTransport(link !== null ? (text: string) => link.sendControl(text) : null);
    setCommandTransport(link !== null ? (text: string) => link.sendControl(text) : null);
    setParamsTransport(
      link !== null
        ? (text: string) => link.sendControl(text)
        : useMock
          ? (text: string) => {
              try {
                const m = JSON.parse(text) as { type?: string; name?: string; value?: number };
                if (m.type === 'params.set' && typeof m.name === 'string' && typeof m.value === 'number') {
                  mockParamsWrite(m.name, m.value, ingestParamsJson);
                  return true;
                }
              } catch {
                /* 非 JSON，忽略 */
              }
              return false;
            }
          : null
    );
    // 回放控制帧从 studio/replay.ts 构造，这里只给它一个发送口
    if (link !== null) {
      setReplayTransport((text) => link.sendControl(text));
      // seek 后补一次全量快照：脏字段增量不足以让画面"跳到那一刻"
      setSnapshotRequester(() => link.requestSnapshot());
    }

    // 5 Hz 轮询裸统计对象：不把 20 Hz 遥测塞进响应式
    const poll = window.setInterval(() => {
      ui.rxFps = Math.round(stats.fps);
      ui.seq = stats.seq;
      ui.drop = stats.dropFrames;
      ui.seen = stats.seenCount;
      // replay 的状态是普通对象（高频外推不经过响应式），这里 5 Hz 镜像一次给 UI
      ui.datasource = replay.mode;
      ui.endpoint = replay.endpoint !== '' ? replay.endpoint : ui.endpoint;
      // 任务状态同样是普通对象，5 Hz 镜像（不是高频遥测，不用走 Float32Array）
      ui.missionLocal = missionState.local.length;
      ui.missionRemote = missionState.remote.length;
      ui.missionTouched = missionState.touched;
      ui.missionAvailable = missionState.available;
      // 命令通道的可用性跟着连接与数据源走：放在轮询里最稳（onState 只有状态变化才触发）
      setCommandAvailable(ui.link === 'connected' && ui.datasource !== 'replay');
      setLogAvailable(ui.link === 'connected');
    }, 200);

    const clearHint = window.setInterval(() => {
      if (hint !== '') hint = '';
    }, 4000);

    return () => {
      window.clearInterval(poll);
      window.clearInterval(clearHint);
      rawSource?.stop();
      setRawSource(null);
      link?.stop();
      mock?.stop();
    };
  });
</script>

<main class="app">
  <header class="bar">
    <span class="brand">rgcs</span>
    <!-- 中文 / 英文原文切换：英文是"对照官方文档"用的，不是给外国人用的界面翻译 -->
    <button
      class="mini lang"
      title={currentLang() === 'zh' ? '当前显示中文译文，点击查看英文原文' : '当前显示英文原文，点击回到中文'}
      onclick={toggleLang}
    >
      {currentLang() === 'zh' ? '中文' : 'EN'}
    </button>
    <!-- 一个胶囊说完整条链路：页面 ↔ gcsd ↔ 飞控。hover 看端点 / 心跳秒数 / 上次错误。 -->
    <span class="pill" data-tone={pillTone} title={linkTip}>{pillText}</span>
    <span class="kv sm-hide"><b>RX</b> {ui.rxFps} fps</span>
    <span class="kv sm-hide"><b>seq</b> {ui.seq < 0 ? '—' : ui.seq}</span>
    <span class="kv sm-hide" class:warn={ui.drop > 0}><b>丢帧</b> {ui.drop}</span>
    <span class="kv sm-hide"><b>字段</b> {ui.seen}</span>
    {#if ui.missionAvailable || ui.missionLocal > 0 || ui.missionRemote > 0}
      <span class="kv mission sm-hide" class:dirty={ui.missionTouched}>
        <b>任务</b>
        本地 {ui.missionLocal} / 飞控 {ui.missionRemote}
        {#if ui.missionTouched}<span class="dim">· 未上传</span>{/if}
      </span>
    {/if}
    <!-- 「数据源」= gcsd 到飞控那条链路：连没连上、连在哪、心跳多久没来、上次为什么失败。 -->
    <span
      class="kv src"
      class:replay={ui.datasource === 'replay'}
      class:noheart={ui.datasource !== 'replay' && ls.phase === 'connected' && !ls.vehicle}
    >
      <b>数据源</b>
      {#if ui.datasource === 'replay'}
        replay
      {:else if ls.phase === 'connected'}
        live{ls.vehicle ? '' : ' · 无心跳'}{#if ls.endpoint}<span class="dim">({ls.endpoint})</span>{/if}
      {:else if ui.rxFps > 0}
        <!-- 有帧在推但链路是 idle：只可能是 gcsd --synth 的合成源。写清「合成源」，避免被误当成回放。 -->
        合成源<span class="dim">（无飞控，测试夹具）</span>
      {:else}
        {PHASE_LABEL[ls.phase]}{#if ls.endpoint}<span class="dim">({ls.endpoint})</span>{/if}
      {/if}
    </span>
    {#if ui.datasource !== 'replay'}
      <span class="kv conn">
        <button
          class="mini"
          class:on={linkOpen}
          title="连接 / 断开 / 切换数据源"
          onclick={() => (linkOpen = !linkOpen)}
        >
          连接
        </button>
        {#if ls.phase === 'connected'}
          <button class="mini danger" title="断开当前链路（断开后不会自动重连）" onclick={disconnectLink}>
            断开
          </button>
        {/if}
        {#if linkNote}<span class="dim">{linkNote}</span>{/if}
      </span>
    {/if}
    {#if linkOpen}
      <div class="linkpop">
        <div class="lph">
          <b>连接</b>
          <span class="st" data-tone={phaseColor}>{phaseText}</span>
        </div>

        <!-- 当前状态：这是从后端实测来的，不是前端猜的 -->
        <div class="lrow">
          <span class="lk">端点</span>
          <code class="lend">{ls.endpoint || '—'}</code>
        </div>
        <div class="lrow">
          <span class="lk">心跳</span>
          <span class="lv" class:warn={ls.phase === 'connected' && !ls.vehicle}>
            {ls.hbAge === null ? '尚未收到' : ls.hbAge.toFixed(1) + ' 秒前'}
          </span>
        </div>
        {#if ls.error !== ''}
          <div class="lerr">{ls.error}</div>
        {/if}

        <div class="lpsep">自动连接</div>
        <button class="mini wide" onclick={autoConnect}>自动连接</button>
        <div class="fnote">
          按 Mission Planner 的顺序探测：TCP 5760 / 5763 / 5762 → 本机串口 115200 / 57600 → UDP
          14550。哪个先回心跳就连哪个，连上后停在那个端点上，不会来回跳。
        </div>

        {#if linkCustom.length > 0}
          <div class="lpsep">最近使用</div>
          {#each linkCustom as s (s)}
            <div class="lprow" class:iscur={ls.endpoint === s}>
              <button class="lp" onclick={() => switchLink(s)}>
                <span>{s}</span>
              </button>
              <button
                class="lpx"
                title="从列表移除（不影响当前连接）"
                onclick={() => saveCustomLinks(linkCustom.filter((x) => x !== s))}
              >
                ×
              </button>
            </div>
          {/each}
        {/if}

        <div class="lpsep">手动连接</div>
        <div class="form">
          <label class="frow2">
            <span>方式</span>
            <select class="lpin" bind:value={formKind}>
              <option value="serial">串口 / USB</option>
              <option value="btspp">蓝牙（SPP 串口）</option>
              <option value="btle">蓝牙（BLE）</option>
              <option value="tcp">TCP</option>
              <option value="udpin">UDP 监听（飞控发给我们）</option>
              <option value="udpout">UDP 输出（我们发给飞控）</option>
            </select>
          </label>

          {#if formKind === 'serial'}
            <label class="frow2">
              <span>串口</span>
              <select class="lpin" bind:value={formPort} onfocus={refreshSerialPorts} onclick={refreshSerialPorts}>
                {#if !serialPorts.some((p) => p.name === formPort)}
                  <option value={formPort}>{formPort}</option>
                {/if}
                {#if serialPorts.some((p) => p.kind === 'usb')}
                  <optgroup label="USB">
                    {#each serialPorts.filter((p) => p.kind === 'usb') as sp (sp.name)}
                      <option value={sp.name}>{sp.name}{sp.desc ? ' · ' + sp.desc : ''}</option>
                    {/each}
                  </optgroup>
                {/if}
                {#if serialPorts.some((p) => p.kind !== 'usb' && p.kind !== 'bluetooth')}
                  <optgroup label="其它">
                    {#each serialPorts.filter((p) => p.kind !== 'usb' && p.kind !== 'bluetooth') as sp (sp.name)}
                      <option value={sp.name}>{sp.name}{sp.desc ? ' · ' + sp.desc : ''}</option>
                    {/each}
                  </optgroup>
                {/if}
              </select>
            </label>
            <label class="frow2">
              <span>波特率</span>
              <select class="lpin" bind:value={formBaud}>
                {#each BAUD_RATES as b (b)}
                  <option value={b}>{b}</option>
                {/each}
              </select>
            </label>
          {:else if formKind === 'btspp'}
            <label class="frow2">
              <span>蓝牙口</span>
              <select class="lpin" bind:value={formPort} onfocus={refreshSerialPorts} onclick={refreshSerialPorts}>
                {#if btSppPorts.length === 0}
                  <option value={formPort}>{formPort}（没找到蓝牙串口）</option>
                {/if}
                {#each btSppPorts as sp (sp.name)}
                  <option value={sp.name}>{sp.name}</option>
                {/each}
              </select>
            </label>
            <label class="frow2">
              <span>波特率</span>
              <select class="lpin" bind:value={formBaud}>
                {#each BAUD_RATES as b (b)}
                  <option value={b}>{b}</option>
                {/each}
              </select>
            </label>
            <div class="fnote">
              经典蓝牙（HC-05/06、数传电台蓝牙版）要先去系统蓝牙设置里配对， 配对成功后 Windows 会生成一个 COM
              口，就出现在上面这个列表里。
            </div>
          {:else if formKind === 'btle'}
            <label class="frow2">
              <span>设备</span>
              <input class="lpin" list="btdevices" bind:value={formBt} placeholder="设备名，如 SpeedyBee" />
            </label>
            <datalist id="btdevices">
              {#each btDevices as d (d.addr)}
                <option value={d.name}>{d.name} · {d.addr} · {d.rssi} dBm</option>
              {/each}
            </datalist>
            <div class="frow2">
              <span></span>
              <button class="mini wide" onclick={scanBt} disabled={btScanning}>
                {btScanning ? '扫描中…（3 秒）' : '扫描附近的 BLE 设备'}
              </button>
            </div>
            <div class="fnote">
              BLE 没有串口，走 GATT 透传（Nordic NUS / HM-10）。 不用先在系统里配对，直接用这里的名字连。
            </div>
          {:else if formKind === 'udpin'}
            <label class="frow2">
              <span>端口</span>
              <input class="lpin" type="number" bind:value={formNetPort} />
            </label>
            <div class="fnote">监听本机所有网卡的该端口，常见 <code>14550</code>（QGC 约定）。</div>
          {:else}
            <label class="frow2">
              <span>主机</span>
              <input class="lpin" bind:value={formHost} />
            </label>
            <label class="frow2">
              <span>端口</span>
              <input class="lpin" type="number" bind:value={formNetPort} />
            </label>
          {/if}

          <div class="frow2">
            <span>将连接</span>
            <code class="fout">{formSource || '—'}</code>
          </div>
          <div class="frow2">
            <span></span>
            <button class="mini wide" onclick={() => switchLink(formSource)} disabled={formSource === ''}>
              {ls.phase === 'connected' ? '切换到这个端点' : '连接'}
            </button>
          </div>
        </div>
        <div class="lpn">连接会先断开当前链路再重建；断开后不会自动重连，要再点一次连接。</div>
      </div>
    {/if}
    {#if ui.server}
      <span class="kv dim sm-hide">{ui.server}{ui.proto ? ' · proto ' + ui.proto : ''}</span>
    {/if}
    {#if ui.vehicle !== null}
      <!-- 飞控身份：固件名 + 版本 + uid。hover 给出硬件编号与内部版本号。 -->
      <span class="kv vehicle sm-hide" title={vehicleTip(ui.vehicle)}>
        {ui.vehicle.label}
      </span>
    {/if}

    <span class="grow"></span>

    <label class="kv">
      <b>布局</b>
      <select
        class="sel"
        value={PRESETS.find((p) => p.name === layout.name)?.id ?? ''}
        onchange={(e) => applyPreset((e.currentTarget as HTMLSelectElement).value)}
      >
        {#if PRESETS.every((p) => p.name !== layout.name)}
          <!-- 自定义布局：不给这一项的话，下拉会显示第一个预设，看起来像"切回飞行了" -->
          <option value="">自定义：{layout.name}</option>
        {/if}
        <!--
          17 套预设平铺在一个下拉里没人找得到，按"我现在要干什么"分组（optgroup）；
          title 给出这一页是给什么场面的，省得来回切着试。
        -->
        {#each PRESET_GROUPS as g (g)}
          {@const items = presetsInGroup(g)}
          {#if items.length > 0}
            <optgroup label={g}>
              {#each items as p (p.id)}
                <option value={p.id} title={p.summary}>{p.name}</option>
              {/each}
            </optgroup>
          {/if}
        {/each}
      </select>
    </label>
    <span
      class="kv name"
      title={layoutSource === 'url' ? '来自分享链接' : layoutSource === 'storage' ? '来自本地存储' : '内置预设'}
    >
      {layout.name}{layoutSource === 'url' ? ' ⧉' : ''}
    </span>
    <button class="btn" class:on={editing} onclick={() => (editing = !editing)}>
      {editing ? '完成编辑' : '编辑布局'}
    </button>
    <button class="btn sm-hide" onclick={exportLayout}>导出</button>
    <label class="btn sm-hide">
      导入
      <input
        type="file"
        accept="application/json,.json"
        style="display:none"
        onchange={(e) => {
          const f = (e.currentTarget as HTMLInputElement).files?.[0];
          if (f) importLayout(f);
          (e.currentTarget as HTMLInputElement).value = '';
        }}
      />
    </label>
    <button class="btn sm-hide" onclick={copyShareLink}>分享</button>
    <button class="btn" onclick={resetLayout}>重置</button>
  </header>

  {#if hint !== ''}
    <div class="hint">{hint}</div>
  {/if}

  <div class="workspace">
    <Layout node={layout.root} {editing} {actions} />
  </div>

  <!-- 时间轴只在确认是回放源时出现；live 模式下隐藏（proto/replay.md 头）。 -->
  {#if ui.datasource === 'replay'}
    <Timeline />
  {/if}

  <!--
    站内 AI 抽屉（studio/AiDock.svelte）。
    挂成固定层而不是布局里的一格：问「刚才为什么抖」时人可能停在曲线或参数页，
    做成面板会逼他先切页签，而且还要为它做布局序列化。
  -->
  <AiDock />
  <SettingsDock />
</main>

<style>
  :global(html) {
    -webkit-text-size-adjust: 100%;
  }
  :global(body) {
    margin: 0;
    background: #06090d;
    color: #c9d7e2;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    touch-action: manipulation;
    overscroll-behavior: none;
  }
  :global(*) {
    box-sizing: border-box;
  }

  .app {
    display: flex;
    flex-direction: column;
    height: 100dvh;
    overflow: hidden;
  }

  /* ---- 连接管理浮层 ---- */
  .mini {
    padding: 2px 8px;
    background: #16222e;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-size: 11px;
    cursor: pointer;
  }
  .mini:hover {
    background: #1d2c3a;
  }

  .linkpop {
    position: absolute;
    top: 38px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 50;
    width: 340px;
    padding: 8px;
    background: #0e1620;
    border: 1px solid #24303d;
    border-radius: 5px;
    box-shadow: 0 8px 24px #0008;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .lph {
    display: flex;
    align-items: baseline;
    gap: 8px;
  }

  .form {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 2px 0 4px;
  }
  .frow2 {
    display: grid;
    grid-template-columns: 4.2rem 1fr;
    align-items: center;
    gap: 6px;
  }
  .frow2 > span {
    color: #5d7486;
    font-size: 10px;
  }
  .fout {
    font-family: ui-monospace, monospace;
    font-size: 10px;
    color: #8ee9b0;
    background: #0a1218;
    border: 1px solid #16222d;
    border-radius: 3px;
    padding: 2px 5px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .fnote {
    font-size: 9px;
    color: #5d7486;
    line-height: 1.5;
    padding-left: 4.2rem;
  }
  .fnote code {
    color: #9ab8d4;
  }
  .mini.wide {
    width: 100%;
  }
  .lpsep {
    font-size: 10px;
    color: #5d7486;
    margin: 6px 0 2px;
    padding-top: 5px;
    border-top: 1px solid #16222d;
  }
  .lprow.iscur .lp {
    border-color: #1f6b43;
    background: #0e1f17;
  }
  .lprow.iscur .lp::before {
    content: '● ';
    color: #35d07f;
  }
  .lpx {
    background: none;
    border: none;
    color: #5d7486;
    cursor: pointer;
    font-size: 13px;
    padding: 0 4px;
  }
  .lpx:hover {
    color: #ff6b6b;
  }
  .lph {
    font-size: 11px;
    color: #8aa4bb;
    padding: 2px 4px 6px;
  }
  .lp {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 8px;
    background: #121c26;
    color: #cfe3f5;
    border: 1px solid #1d2a36;
    border-radius: 3px;
    font-size: 11px;
    cursor: pointer;
    text-align: left;
  }
  .lp:hover {
    background: #182838;
    border-color: #2b3d4f;
  }
  .lprow {
    display: flex;
    gap: 4px;
    margin-top: 4px;
  }
  .lpin {
    flex: 1;
    padding: 4px 6px;
    background: #0a1218;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-size: 11px;
  }
  .lpn {
    font-size: 10px;
    color: #6c8399;
    padding: 6px 4px 2px;
    line-height: 1.45;
  }
  .lpn :global(code) {
    color: #9ab8d4;
  }

  /* ---- 链路状态的四档配色 ----
     绿 = 连着且有心跳，黄 = 连着但飞控不说话，蓝 = 正在连，灰 = 没连。
     顶部胶囊和浮层标题共用一套 data-tone，免得两处颜色说法不一致。 ---- */
  .pill[data-tone='ok'],
  .st[data-tone='ok'] {
    color: #35d07f;
    border-color: #1f6b43;
  }
  .pill[data-tone='warn'],
  .st[data-tone='warn'] {
    color: #f0b429;
    border-color: #6b5320;
  }
  .pill[data-tone='wait'],
  .st[data-tone='wait'] {
    color: #4aa3ff;
    border-color: #1f4a6b;
  }
  .pill[data-tone='off'],
  .st[data-tone='off'] {
    color: #7b8fa1;
  }
  .st {
    margin-left: auto;
    font-size: 10px;
    padding: 1px 6px;
    border: 1px solid #24303d;
    border-radius: 3px;
  }
  .lrow {
    display: grid;
    grid-template-columns: 3rem 1fr;
    gap: 6px;
    align-items: baseline;
    font-size: 11px;
  }
  .lk {
    color: #5d7486;
    font-size: 10px;
  }
  .lend {
    font-size: 10px;
    color: #8ee9b0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .lv {
    color: #cfe3f5;
  }
  .lv.warn {
    color: #f0b429;
  }
  .lerr {
    font-size: 10px;
    line-height: 1.5;
    color: #ff9b9b;
    background: #1d1013;
    border: 1px solid #4a2128;
    border-radius: 3px;
    padding: 4px 6px;
  }
  .mini.danger {
    color: #ffc9c9;
    border-color: #4a2128;
    background: #1d1013;
  }
  .mini.danger:hover {
    background: #2a1519;
  }
  .mini.on {
    border-color: #1f6b43;
    color: #8ee9b0;
  }
  .src.noheart {
    color: #f0b429;
  }

  .bar {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 12px;
    align-items: center;
    padding: calc(4px + env(safe-area-inset-top)) 10px 4px;
    border-bottom: 1px solid #16232e;
    background: #0a1219;
    font-size: 12px;
    flex: 0 0 auto;
  }
  .brand {
    font-weight: 700;
    color: #35d07f;
    letter-spacing: 0.06em;
  }
  .grow {
    flex: 1 1 auto;
  }
  .vehicle {
    color: #8ee9b0;
    cursor: help;
  }
  .kv {
    color: #8ea4b5;
    white-space: nowrap;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .kv b {
    color: #5d7486;
    font-weight: 600;
  }
  .kv.dim {
    color: #4d6373;
  }
  .kv.mission.dirty {
    color: #ffb020;
  }
  .kv.src.replay {
    color: #4aa3ff;
  }
  .kv.src.replay b {
    color: #2f6f9f;
  }
  .kv.warn {
    color: #ffb020;
  }
  .kv.name {
    color: #35d07f;
  }
  .sel {
    font: inherit;
    font-size: 11px;
    color: #c9d7e2;
    background: #0d1922;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 1px 4px;
  }
  .pill {
    padding: 1px 8px;
    border-radius: 999px;
    border: 1px solid #23404f;
    font-size: 11px;
  }
  /* 胶囊只有 data-tone 一种着色来源（见下方 [data-tone] 组），
     这里不再按 data-state 分支：两套配色迟早会不一致。 */

  .btn {
    font: inherit;
    font-size: 11px;
    color: #8ea4b5;
    background: #0d1922;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 8px;
    cursor: pointer;
  }
  .btn:hover {
    color: #35d07f;
    border-color: #35d07f;
  }
  .btn.on {
    color: #06090d;
    background: #35d07f;
    border-color: #35d07f;
  }

  .hint {
    padding: 3px 10px;
    background: #16260f;
    color: #9fe0a0;
    font-size: 11px;
    border-bottom: 1px solid #1d3a1d;
    flex: 0 0 auto;
  }

  .workspace {
    flex: 1 1 auto;
    min-height: 0;
    padding: 4px;
    display: flex;
  }
  .workspace > :global(*) {
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
  }

  /* ---- 移动端（横屏手机 / 小平板，宽度 < 1100）----
     横屏可用高度只有 ~380 px，顶栏多一行就等于砍掉一块面板；
     所以窄屏下只留「链路 / 数据源 / 连接 / 布局」这些必须能点的东西。 */
  /* ---- 移动端密度 ----
     这套字体/控件尺寸是照 1920 宽定的。搬到 986×549 的横屏手机上，
     所有东西等于放大一倍，一屏能读到的行数只剩桌面的一半。
     这里把面板里的基础控件统一压一档（用 !important 是因为各面板的
     scoped 样式优先级更高，正常写法压不住）。 */
  @media (max-width: 1100px), (max-height: 700px) {
    .workspace :global(button) {
      font-size: 10px !important;
      padding: 2px 6px !important;
      min-height: 22px;
    }
    .workspace :global(select),
    .workspace :global(input) {
      font-size: 10px !important;
      padding: 1px 4px !important;
    }
    .workspace :global(th),
    .workspace :global(td) {
      font-size: 10px !important;
      padding: 1px 4px !important;
    }
  }

  @media (max-width: 1100px), (max-height: 700px) {
    .bar {
      padding: calc(2px + env(safe-area-inset-top)) 8px 2px;
      gap: 3px 8px;
      font-size: 11px;
    }
    .sm-hide,
    /* 布局名在下拉的当前值里已经有了；数据源详情在「连接」浮层里。
       这一行窄屏下每省一项，就能少折一行（40 px ≈ 一块面板标题栏）。 */
    .kv.name,
    .kv.src {
      display: none;
    }
    .brand {
      font-size: 12px;
    }
    .hint {
      padding: 2px 8px;
      font-size: 10px;
    }
    .workspace {
      padding: 2px;
    }
    .sel {
      max-width: 110px;
      font-size: 10px;
      padding: 1px 3px;
    }
    /* 顶栏在 549 px 高的屏上占一行 40 px 就是 7% 的画面。
       按钮再压一档：22 px 高、10 px 字，仍然够手指点（48 dp 是理想值，
       但这块屏只有这么大，只能折中）。 */
    .btn,
    .mini,
    .pill {
      font-size: 10px;
      padding: 1px 6px;
      min-height: 22px;
    }
    .bar {
      gap: 2px 6px;
    }
  }
</style>

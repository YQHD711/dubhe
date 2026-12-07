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
  import type { PanelActions } from './studio/PanelFrame.svelte';
  import type { LayoutDoc, LayoutNode } from './studio/types';
  import { changePanelType, removePanel, splitPanel, validateLayout } from './studio/layout';
  import { PRESETS, presetById } from './studio/presets';
  import { getPanel } from './studio/registry';
  import { clearStorage, loadFromStorage, loadFromUrl, saveToStorage, shareUrl } from './studio/storage';
  import { createLink, type LinkHandle, type LinkUiState } from './lib/ws';
  import { startMockSource, type MockHandle } from './lib/mock';
  import { ingestStatustext } from './studio/messagesFeed';
  import { ingestDropped, ingestRaw, getSubscription, setRawSource, type RawSource } from './studio/rawFeed';
  import { createMockRawSource } from './studio/mockRaw';
  import {
    ingestParamsFrame,
    ingestParamsJson,
    setParamsSource,
    setParamsTransport,
    onLinkReady,
    type ParamsSource
  } from './studio/paramsFeed';
  import { ingestMissionFrame, missionState, setMissionAvailable, setMissionTransport } from './studio/missionFeed';
  import { ingestLogFrame, onLogLinkReady, setLogAvailable, setLogTransport } from './studio/logFeed';
  import { ingestCommandFrame, setCommandAvailable, setCommandTransport } from './studio/commandFeed';
  import { ingestManualError, setManualTransport } from './studio/manualFeed';
  import { ingestGuidedAck, ingestGuidedCancelled, ingestGuidedError } from './studio/guidedFeed';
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
  import type { ControlFrame, VehicleInfoFrame } from './lib/decode';
  // 飞控身份的共享落点：参数面板要靠它说清「pdef 与固件不匹配」是跟哪个版本不匹配
  import { noteVehicleInfo } from './lib/vehicleInfo';

  type Source = 'url' | 'storage' | 'preset';

  /** 优先级：分享链接 > 本地存储 > 预设（见 studio/storage.ts 头注释） */
  function initialLayout(): { doc: LayoutDoc; source: Source } {
    const fromUrl = loadFromUrl(location.search);
    if (fromUrl !== null) return { doc: fromUrl, source: 'url' };
    const stored = loadFromStorage();
    if (stored !== null) return { doc: stored, source: 'storage' };
    return { doc: presetById('flight')!.build(), source: 'preset' };
  }

  const initial = initialLayout();

  // 布局是低频状态：只在用户操作时变，和遥测完全无关（PITFALLS F2）。
  let layout = $state<LayoutDoc>(initial.doc);
  let editing = $state(false);
  let layoutSource = $state<Source>(initial.source);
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
  /** 快捷项：现场最常用的几种，按出现频率排 */
  const LINK_PRESETS = [
    { label: 'SITL (tcp 5760)', source: 'tcp:127.0.0.1:5760' },
    { label: 'UDP 监听 14550', source: 'udpin:0.0.0.0:14550' },
    { label: 'UDP 输出 14550', source: 'udpout:127.0.0.1:14550' },
    { label: '串口 COM3 57600', source: 'serial:COM3:57600' },
    { label: '串口 COM7 115200', source: 'serial:COM7:115200' }
  ];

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

  /** 切换成功后把该数据源记进自定义列表（去重，最多 20 条） */
  function rememberLink(source: string): void {
    const s = source.trim();
    if (s === '') return;
    if (LINK_PRESETS.some((p) => p.source === s)) return;
    if (linkCustom.includes(s)) return;
    saveCustomLinks([s, ...linkCustom].slice(0, 20));
  }
  let linkOpen = $state(false);

  // ---- 结构化连接表单 ----
  //
  // 为什么做成表单而不是让用户手打 `serial:COM14:57600`：
  // 那个格式有三种冒号、顺序还不同（`udpin:0.0.0.0:14550` vs `serial:COM:BAUD`），
  // 现场手打极易出错，而**错一个字符的表现是「连不上」，看不出错在哪**。
  type LinkKind = 'serial' | 'tcp' | 'udpin' | 'udpout';
  let formKind = $state<LinkKind>('serial');
  let formPort = $state('COM14');
  let formBaud = $state(57600);
  let formHost = $state('127.0.0.1');
  let formNetPort = $state(5760);

  /** 本机串口（来自 serial.list） */
  let serialPorts = $state<{ name: string; desc: string }[]>([]);

  const BAUD_RATES = [57600, 115200, 921600, 460800, 230400, 38400] as const;

  /** 按当前表单拼出 source 字符串。**拼法必须与后端 Endpoint::from_str 一致**。 */
  const formSource = $derived.by(() => {
    switch (formKind) {
      case 'serial':
        return 'serial:' + formPort + ':' + formBaud;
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

  /** 提交切换请求。失败时不关浮层，让用户能改输入再试。 */
  function switchLink(source: string): void {
    const s = source.trim();
    if (s === '') return;
    const ok = controlSink?.(JSON.stringify({ type: 'link.connect', source: s })) ?? false;
    linkNote = ok ? '已提交：' + s : '没有可用的连接，无法提交切换';
    if (ok) {
      // 成功提交后记进自定义列表 —— 用户下次不用再手打
      rememberLink(s);
      linkOpen = false;
    }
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

  const LINK_LABEL: Record<LinkUiState, string> = {
    connected: 'connected',
    connecting: 'connecting',
    reconnecting: 'reconnecting',
    disconnected: 'disconnected',
    offline: 'offline',
    mock: 'mock'
  };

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
    layout = preset.build();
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
        persist();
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
    clearStorage();
    layout = presetById('flight')!.build();
    layoutSource = 'preset';
    hint = '已重置为「飞行」预设';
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
          if (frame.type === 'hello') {
            ui.server = frame.server;
            ui.proto = frame.proto;
            // hello 里可能带一份 vehicle：那条消息每条链路只请求一次，
            // 不在这里恢复的话刷新页面后状态栏就空了
            if (frame.vehicle !== undefined) {
              ui.vehicle = frame.vehicle;
              noteVehicleInfo(frame.vehicle);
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
          } else if (frame.type === 'serial.ports') {
            serialPorts = frame.ports;
            // 第一次拿到列表时，如果当前值不在列表里就自动选中第一个——
            // 让用户少点一次
            if (frame.ports.length > 0 && !frame.ports.some((p) => p.name === formPort)) {
              formPort = frame.ports[0]!.name;
            }
          } else if (frame.type === 'vehicle.info') {
            ui.vehicle = frame;
            noteVehicleInfo(frame);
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
    <span class="pill" data-state={ui.link}>{LINK_LABEL[ui.link] ?? ui.link}</span>
    <span class="kv"><b>RX</b> {ui.rxFps} fps</span>
    <span class="kv"><b>seq</b> {ui.seq < 0 ? '—' : ui.seq}</span>
    <span class="kv" class:warn={ui.drop > 0}><b>丢帧</b> {ui.drop}</span>
    <span class="kv"><b>字段</b> {ui.seen}</span>
    {#if ui.missionAvailable || ui.missionLocal > 0 || ui.missionRemote > 0}
      <span class="kv mission" class:dirty={ui.missionTouched}>
        <b>任务</b>
        本地 {ui.missionLocal} / 飞控 {ui.missionRemote}
        {#if ui.missionTouched}<span class="dim">· 未上传</span>{/if}
      </span>
    {/if}
    <span class="kv src" class:replay={ui.datasource === 'replay'}>
      <b>数据源</b>
      {ui.datasource === 'replay' ? 'replay' : ui.datasource === 'live' ? 'live' : '—'}
      {#if ui.endpoint}<span class="dim">({ui.endpoint})</span>{/if}
    </span>
    {#if ui.datasource !== 'replay'}
      <span class="kv conn">
        <button class="mini" title="切换数据源（不用重启）" onclick={() => (linkOpen = !linkOpen)}> 连接 </button>
        {#if linkNote}<span class="dim">{linkNote}</span>{/if}
      </span>
    {/if}
    {#if linkOpen}
      <div class="linkpop">
        <div class="lph">
          切换数据源
          {#if ui.endpoint}<span class="cur">当前：{ui.endpoint}</span>{/if}
        </div>
        {#each LINK_PRESETS as p (p.source)}
          <div class="lprow" class:iscur={ui.endpoint === p.source}>
            <button class="lp" onclick={() => switchLink(p.source)}>
              {p.label}<span class="dim">{p.source}</span>
            </button>
          </div>
        {/each}
        {#if linkCustom.length > 0}
          <div class="lpsep">自定义（可删除）</div>
          {#each linkCustom as s (s)}
            <div class="lprow" class:iscur={ui.endpoint === s}>
              <button class="lp" onclick={() => switchLink(s)}>
                {s}<span class="dim"></span>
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
        <div class="lpsep">新建连接</div>
        <div class="form">
          <label class="frow2">
            <span>方式</span>
            <select class="lpin" bind:value={formKind}>
              <option value="serial">串口</option>
              <option value="tcp">TCP</option>
              <option value="udpin">UDP 监听（飞控主动发给我们）</option>
              <option value="udpout">UDP 输出（我们发给飞控）</option>
            </select>
          </label>

          {#if formKind === 'serial'}
            <label class="frow2">
              <span>串口</span>
              <select class="lpin" bind:value={formPort} onclick={refreshSerialPorts}>
                {#if !serialPorts.some((p) => p.name === formPort)}
                  <option value={formPort}>{formPort}</option>
                {/if}
                {#each serialPorts as sp (sp.name)}
                  <option value={sp.name}>{sp.name}{sp.desc ? ' · ' + sp.desc : ''}</option>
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
            <code class="fout">{formSource}</code>
          </div>
          <div class="frow2">
            <span></span>
            <button class="mini wide" onclick={() => switchLink(formSource)}>连接</button>
          </div>
        </div>
        <div class="lpn">切换会断开当前链路并重建。也可以直接手输完整串（格式见上）用回车确认。</div>
      </div>
    {/if}
    {#if ui.server}
      <span class="kv dim">{ui.server}{ui.proto ? ' · proto ' + ui.proto : ''}</span>
    {/if}
    {#if ui.vehicle !== null}
      <!-- 飞控身份：固件名 + 版本 + uid。hover 给出硬件编号与内部版本号。 -->
      <span class="kv vehicle" title={vehicleTip(ui.vehicle)}>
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
        {#each PRESETS as p (p.id)}
          <option value={p.id}>{p.name}</option>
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
    <button class="btn" onclick={exportLayout}>导出</button>
    <label class="btn">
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
    <button class="btn" onclick={copyShareLink}>分享</button>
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
  .cur {
    margin-left: auto;
    font-size: 10px;
    color: #35d07f;
    font-family: ui-monospace, monospace;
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
  .pill[data-state='connected'] {
    color: #35d07f;
    border-color: #35d07f;
  }
  .pill[data-state='mock'] {
    color: #4aa3ff;
    border-color: #4aa3ff;
  }
  .pill[data-state='reconnecting'],
  .pill[data-state='connecting'] {
    color: #ffb020;
    border-color: #ffb020;
  }
  .pill[data-state='disconnected'],
  .pill[data-state='offline'] {
    color: #ff6b6b;
    border-color: #ff6b6b;
  }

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
</style>

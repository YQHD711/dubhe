<script lang="ts">
  /**
   * 串口直通 / 电调配置（BLHeli 4way）/ PX4 DShot。
   *
   * 串口直通：MAVLink SERIAL_CONTROL 的 TELEM1/2、GPS1/2、SERIAL0..9 原始字节双向通道。
   * 电调配置（DShot 页）支持三种传输方式，共用同一套 4way 请求与内置 AM32 / BLHeli_S 调参：
   *   - 飞控链路 · ArduPilot：AP_BLHeli 替代协议（BLHeli 4way，经 MAVLink 链路原始字节）；
   *   - 飞控链路 · PX4：SERIAL_CONTROL ESC 通道（设备 20–27），gcsd 把 4way 请求翻译成
   *     BLHeli bootloader 帧经飞控 19200 baud bit-bang 转发；
   *   - 独立串口：本机 COM/tty 直接收发 4way 线缆帧（不经飞控、不占用 MAVLink 链路）。
   * PX4 另有按官方 DShot 文档的按键式电调命令：
   *   * MAV_CMD_CONFIGURE_ACTUATOR(311)：蜂鸣 / 旋向 1、2 / 3D 开关（DShot 驱动自动 save）
   *   * MAVLink shell（SERIAL_CONTROL SHELL）：PX4 ≥ 1.18 的 dshot 模块只有 start / telemetry / stop / status；
   *     旧版（≤ 1.17）另有 esc_info / beep1 / reverse / normal / save 等子命令。面板从 nsh 用法输出识别命令集，
   *     新固件上禁用失效的旧快捷按钮并提示改用 311 / 4way 电调配置。
   */
  import { onMount } from 'svelte';
  import { isPx4Now } from '../autopilotStore.svelte';
  import { commandState, isBusy, sendCommand, RESULT_NAMES } from '../commandFeed';
  import { consoleState, requestConsoleClear, requestConsoleExec } from '../consoleFeed';
  import { detectDshotShellCaps, emptyDshotShellCaps, isModernDshotShell, type DshotShellCaps } from '../dshotShell';
  import { acquireParams, getParamValue } from '../paramsFeed';
  import {
    describePx4EscChannel,
    filterPassthroughLog,
    parseSerialPassthroughStatus,
    px4EscChannelOption,
    px4EscChannelShort,
    type Px4EscChannelHint
  } from '../px4EscChannels';
  import { get as readTelemetry, hasSeen as hasSeenField } from '../../state/telemetry';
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
    requestEscSerialList,
    requestEscSerialGet,
    requestEscSerialOpen,
    requestEscSerialClose,
    requestEscSerialRequest,
    requestPx4EscGet,
    requestPx4EscOpen,
    requestPx4EscClose,
    requestPx4EscRequest,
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
  import {
    escChangedFields,
    escFieldChanged,
    escFieldGroups,
    escFieldVisible,
    fieldDisplayValue,
    fieldErrorText,
    fieldRawValue,
    readEscConfigFrom,
    writeEscConfigTo,
    type EscConfigSnapshot,
    type EscFieldDef,
    type EscReply,
    type EscRequestFn
  } from '../escConfig';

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
    escOpen: boolean;
    escSerialOpen: boolean;
    escSerialPort: string;
    escSerialBaud: number;
    escSerialPending: { id: number; cmd: number; address: number } | null;
    escSerialError: string;
    escSerialPorts: { name: string; desc: string; kind: string }[];
    px4EscOpen: boolean;
    px4EscChannel: number;
    px4EscSettling: boolean;
    px4EscPending: { id: number; cmd: number; address: number } | null;
    px4EscError: string;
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
  const px4 = $derived(isPx4Now());

  // ---- PX4 DShot 电调指令 / MAVLink shell ----
  let escMotor = $state(1);
  let propsRemoved = $state(false);
  let shellInput = $state('dshot status');
  let shellText = $state('');
  let shellAvailable = $state(false);
  // 当前 PX4 固件 dshot 模块命令集（从 nsh 用法输出识别；尚未见过用法块时保留旧快捷按钮可用）
  let dshotCaps = $state<DshotShellCaps>(emptyDshotShellCaps());
  const dshotLegacyAvailable = $derived(!dshotCaps.detected || dshotCaps.legacyCommands);
  const dshotEscInfoAvailable = $derived(dshotCaps.detected ? dshotCaps.escInfo : true);
  const dshotModernFw = $derived(isModernDshotShell(dshotCaps));
  let cmdBusy = $state(false);
  let cmdInflight = $state('');
  let cmdLast = $state<{
    command: number;
    label: string;
    result: number;
    done: boolean;
    error: string;
  } | null>(null);
  const escMotorNo = $derived(Math.max(1, Math.min(8, Math.trunc(Number(escMotor) || 1))));

  // ---- 内置电调调参（AM32 / BLHeli_S，经 4way 读/改/写/回读校验）----
  // 传输方式：link = 飞控链路直通（ArduPilot AP_BLHeli / PX4 SERIAL_CONTROL ESC 通道）；
  //           serial = 本机独立串口直连 4way。
  let escTransport = $state<'link' | 'serial'>('link');
  let px4Channel = $state(0);
  // ESC 通道 0..7 = 第 1..8 路 FMU 输出 → 当前电机（按参数缓存计算，不是固定「电调 i+1」）
  let px4ChannelHints = $state<Px4EscChannelHint[]>([]);
  let px4HintSig = '';
  // PX4 直通前提（刷新时从参数缓存与遥测读取）与诊断结果
  let px4PassThruEn = $state<number | null>(null);
  let px4Armed = $state(false);
  let px4Diag = $state('');
  let px4DiagKind = $state<'ok' | 'warn' | 'unknown' | ''>('');
  let px4DiagBusy = $state(false);
  let px4LogLines = $state<string[]>([]);
  let px4LogNote = $state('');
  let consoleOk = $state(false);
  function channelHint(ch: number): Px4EscChannelHint {
    return px4ChannelHints[ch] ?? { output: `第 ${ch + 1} 路输出`, motor: null, known: false };
  }
  let escSerialPort = $state('');
  let escSerialBaud = $state(115200);
  let escSerialDtrReset = $state(false);
  let escChannel = $state(0);
  let escBusy = $state(false);
  let escPropsOff = $state(false);
  let escError = $state('');
  let escInfo = $state('');
  let escFieldErr = $state<Record<string, string>>({});
  let escSnap = $state.raw<EscConfigSnapshot | null>(null);
  let escValues = $state<Record<string, number>>({});
  const escDirty = $derived(escSnap === null ? 0 : escChangedFields(escSnap, escValues).length);
  const escGroups = $derived(
    escSnap === null
      ? []
      : escFieldGroups(escSnap)
          .map((g) => ({
            name: g.name,
            fields: g.fields.filter((f) => escFieldVisible(f, escValues))
          }))
          .filter((g) => g.fields.length > 0)
  );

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
      info: { protocolVersion: null, interfaceName: '', firmware: '' },
      escOpen: false,
      escSerialOpen: false,
      escSerialPort: '',
      escSerialBaud: 115200,
      escSerialPending: null,
      escSerialError: '',
      escSerialPorts: [],
      px4EscOpen: false,
      px4EscChannel: 0,
      px4EscSettling: false,
      px4EscPending: null,
      px4EscError: ''
    };
  }

  // ---- 当前传输方式对应的会话状态 ----
  const px4Link = $derived(px4 && escTransport === 'link');
  const escLinkOpen = $derived(px4 ? snap.px4EscOpen : snap.blheliOpen);
  const escOpen = $derived(escTransport === 'serial' ? snap.escSerialOpen : escLinkOpen);
  const escPending = $derived(
    escTransport === 'serial' ? snap.escSerialPending : px4 ? snap.px4EscPending : snap.blheliPending
  );
  const escErrText = $derived(
    escTransport === 'serial' ? snap.escSerialError : px4 ? snap.px4EscError : snap.blheliError
  );
  // PX4 链路直通绑定单一路 ESC 通道：打开后调参/扫描都用打开时的通道
  const activeChannel = $derived(px4Link ? snap.px4EscChannel : escChannel);

  function escIsOpen(): boolean {
    if (escTransport === 'serial') return passthroughState.escSerial.open;
    if (px4) return passthroughState.px4Esc.open;
    return passthroughState.blheli.open;
  }

  let rxList: number[] = [];
  let wasPx4Settling = false;
  function refresh(): void {
    const rx = passthroughState.rx;
    if (rx !== rxList) rxList = rx;
    const txLog = passthroughState.txLog;
    const wasEscOpen = snap.escOpen;
    const serialOpenNow = passthroughState.escSerial.open;
    const px4OpenNow = passthroughState.px4Esc.open;
    const blheliOpenNow = passthroughState.blheli.open;
    const escOpenNow = escTransport === 'serial' ? serialOpenNow : px4 ? px4OpenNow : blheliOpenNow;
    snap = {
      available: passthroughState.available,
      serial: { ...passthroughState.serial },
      rxLen: rx.length,
      rxText: displayMode === 'text' ? decodeRxText(rx) : formatRxHex(rx),
      lastTx: txLog.length > 0 ? txLog[txLog.length - 1].hex : '',
      serialError: passthroughState.serialError,
      serialNotice: passthroughState.serialNotice,
      blheliOpen: blheliOpenNow,
      blheliPending: passthroughState.blheli.pending ? { ...passthroughState.blheli.pending } : null,
      blheliError: passthroughState.blheliError,
      lastReply: passthroughState.lastReply ? { ...passthroughState.lastReply } : null,
      info: { ...passthroughState.blheliInfo },
      escOpen: escOpenNow,
      escSerialOpen: serialOpenNow,
      escSerialPort: passthroughState.escSerial.port,
      escSerialBaud: passthroughState.escSerial.baud,
      escSerialPending: passthroughState.escSerial.pending ? { ...passthroughState.escSerial.pending } : null,
      escSerialError: passthroughState.escSerial.error,
      escSerialPorts: passthroughState.escSerialPorts.map((p) => ({ ...p })),
      px4EscOpen: px4OpenNow,
      px4EscChannel: passthroughState.px4Esc.channel,
      px4EscSettling: px4OpenNow && passthroughState.px4Esc.settling,
      px4EscPending: passthroughState.px4Esc.pending ? { ...passthroughState.px4Esc.pending } : null,
      px4EscError: passthroughState.px4Esc.error
    };
    px4PassThruEn = getParamValue('PASSTHRU_EN');
    const tv = readTelemetry();
    px4Armed = hasSeenField(36) && tv[36]! > 0.5;
    // 启动等待结束（服务端会在 ready_at 广播 settling:false）→ 自动跑一次 PX4 直通状态诊断
    const settleDone = wasPx4Settling && px4OpenNow && !passthroughState.px4Esc.settling;
    wasPx4Settling = px4OpenNow && passthroughState.px4Esc.settling;
    if (settleDone && px4Link) {
      void runPx4Diag(false);
    }
    // 串口选择框默认值：优先上次成功打开/使用的端口，其次本机枚举到的第一个端口
    if (!serialOpenNow && escSerialPort === '') {
      if (passthroughState.escSerial.port !== '') escSerialPort = passthroughState.escSerial.port;
      else if (passthroughState.escSerialPorts.length > 0) {
        escSerialPort = passthroughState.escSerialPorts[0].name;
      }
    }
    shellText = consoleState.text;
    shellAvailable = consoleState.available;
    consoleOk = consoleState.available;
    {
      const hints: Px4EscChannelHint[] = [];
      const parts: string[] = [];
      for (let i = 0; i < 8; i++) {
        const h = describePx4EscChannel(i, getParamValue);
        hints.push(h);
        parts.push(h.output + ':' + (h.motor ?? ''));
      }
      const sig = parts.join('|');
      if (sig !== px4HintSig) {
        px4HintSig = sig;
        px4ChannelHints = hints;
      }
    }
    if (consoleState.text === '') {
      if (dshotCaps.detected) dshotCaps = emptyDshotShellCaps();
    } else {
      const caps = detectDshotShellCaps(consoleState.text);
      if (
        caps.detected &&
        (!dshotCaps.detected ||
          caps.legacyCommands !== dshotCaps.legacyCommands ||
          caps.escInfo !== dshotCaps.escInfo ||
          caps.status !== dshotCaps.status)
      ) {
        dshotCaps = caps;
      }
    }
    cmdBusy = isBusy();
    cmdInflight = commandState.inFlight?.label ?? '';
    const l = commandState.last;
    cmdLast = l ? { command: l.command, label: l.label, result: l.result, done: l.done, error: l.error } : null;
    if (wasEscOpen && !escOpenNow) {
      escSnap = null;
      escValues = {};
      escFieldErr = {};
      escError = '';
      escInfo = '';
      escPropsOff = false;
      scanRows = [];
      px4Diag = '';
      px4DiagKind = '';
      px4LogLines = [];
      px4LogNote = '';
    }
  }

  function escRequest(): EscRequestFn {
    return async (cmd: number, address: number, payload: Uint8Array, timeoutMs: number): Promise<EscReply> => {
      const r = await sendAndWait(cmd, address, payload, timeoutMs);
      if (r.type === 'blheli.error') {
        return {
          ok: false,
          payload: new Uint8Array(),
          ack: 0,
          ackText: '',
          error: replyError(r)
        };
      }
      return {
        ok: Boolean(r.ok),
        payload: hexToBytes(r.payloadHex ?? '') ?? new Uint8Array(),
        ack: r.ack ?? 0,
        ackText: r.ackText ?? '',
        error: r.ok ? '' : replyError(r)
      };
    };
  }

  function escBusyOther(): boolean {
    return scanning || querying || rawBusy || escBusy || escPending !== null || (px4Link && snap.px4EscSettling);
  }

  function hex4(v: number): string {
    return '0x' + v.toString(16).toUpperCase().padStart(4, '0');
  }

  function replySourceLabel(src: string | undefined): string {
    if (src === 'serial') return '独立串口';
    if (src === 'px4') return 'PX4 链路';
    return '飞控链路';
  }

  function applyEscValue(field: EscFieldDef, raw: number): void {
    escValues = { ...escValues, [field.key]: raw };
    const err = fieldErrorText(field, raw);
    escFieldErr = { ...escFieldErr, [field.key]: err };
    escInfo = '';
  }

  function onEscSelect(field: EscFieldDef, e: Event): void {
    applyEscValue(field, Number((e.currentTarget as HTMLSelectElement).value));
  }

  function onEscNumber(field: EscFieldDef, e: Event): void {
    const input = e.currentTarget as HTMLInputElement;
    const display = Number(input.value);
    if (input.value.trim() === '' || !Number.isFinite(display)) {
      input.value = String(fieldDisplayValue(field, escValues[field.key] ?? 0));
      escFieldErr = { ...escFieldErr, [field.key]: '请输入数字' };
      return;
    }
    const raw = fieldRawValue(field, display);
    const err = fieldErrorText(field, raw);
    if (err !== '') {
      input.value = String(fieldDisplayValue(field, escValues[field.key] ?? 0));
      escFieldErr = { ...escFieldErr, [field.key]: err };
      return;
    }
    applyEscValue(field, raw);
    input.value = String(fieldDisplayValue(field, raw));
  }

  function resetEscEdits(): void {
    if (escSnap === null) return;
    escValues = { ...escSnap.values };
    escFieldErr = {};
    escError = '';
    escInfo = '';
  }

  async function readEscConfig(): Promise<void> {
    if (escBusyOther() || !escIsOpen()) return;
    escError = '';
    escInfo = '';
    escFieldErr = {};
    escBusy = true;
    try {
      const res = await readEscConfigFrom(activeChannel, escRequest());
      if (res.snapshot === null) {
        escSnap = null;
        escValues = {};
        escError = res.error;
        return;
      }
      escSnap = res.snapshot;
      escValues = { ...res.snapshot.values };
      escInfo = `已读取：${res.snapshot.displayName}`;
    } finally {
      escBusy = false;
      refresh();
    }
  }

  async function saveEscConfig(): Promise<void> {
    if (escSnap === null || escBusyOther() || !escIsOpen()) return;
    if (!escSnap.writable) {
      escError = escSnap.warning || '当前电调不支持内置调参写入';
      return;
    }
    if (!escPropsOff) {
      escError = '写入前请先勾选「螺旋桨已拆除」';
      return;
    }
    escError = '';
    escInfo = '';
    escBusy = true;
    try {
      const res = await writeEscConfigTo(escSnap, escValues, escRequest());
      if (!res.ok) {
        escError = res.error || '写入失败';
        if (res.needsReread) {
          // 擦页/写入已发出后失败：旧快照不再可信，清空并禁用保存，强制重新读取后再操作
          escSnap = null;
          escValues = {};
          escFieldErr = {};
        }
        return;
      }
      if (res.snapshot !== null) {
        escSnap = res.snapshot;
        escValues = { ...res.snapshot.values };
      }
      escFieldErr = {};
      escInfo =
        res.changedKeys.length === 0 ? '没有修改需要保存' : `已写入并回读校验通过（修改 ${res.changedKeys.length} 项）`;
    } finally {
      escBusy = false;
      refresh();
    }
  }

  /** PX4 电调配置：MAV_CMD_CONFIGURE_ACTUATOR(311)，与执行器面板的旋向按钮同一条命令 */
  function sendPx4Esc(cfg: number, label: string): void {
    if (!propsRemoved) {
      localError = '请先勾选「螺旋桨已拆除」';
      return;
    }
    localError = '';
    if (!sendCommand(311, { param1: cfg, param5: escMotorNo }, label + ' · 电机 ' + escMotorNo)) {
      localError = commandState.last?.error || '命令未发送（可能有命令在途或连接不可用）';
    }
    refresh();
  }

  /** dshot 写入类子命令（beep1 / reverse / normal / save 等）：除只读查询外都视为驱动/持久化电调 */
  function isDshotMutating(cmd: string): boolean {
    const tokens = cmd.trim().toLowerCase().split(/\s+/);
    if (tokens[0] !== 'dshot') return false;
    const sub = tokens[1] ?? '';
    return sub !== '' && sub !== 'status' && sub !== 'esc_info' && sub !== 'help' && sub !== '-h';
  }

  /** 经 MAVLink 终端同一条 SERIAL_CONTROL(SHELL) 通道发送 PX4 nsh 命令 */
  function runShell(cmd?: string): void {
    const c = (cmd ?? shellInput).trim();
    if (c === '') return;
    if (isDshotMutating(c) && !propsRemoved) {
      localError = 'dshot 写入类命令（beep1 / reverse / normal / save 等）需先勾选「螺旋桨已拆除」';
      refresh();
      return;
    }
    localError = '';
    if (!requestConsoleExec(c)) {
      localError = consoleState.error || 'shell 命令未发送';
    }
    if (cmd === undefined) shellInput = '';
    refresh();
  }

  function shellEsc(cmd: string): void {
    // 旧版 PX4 子命令快捷键（仅 ≤ 1.17 固件有效，新固件按钮已禁用）：
    // 写入类 dshot 快捷命令（beep1 / reverse / normal / save）由 runShell 统一做拆桨联锁；
    // 只读的 dshot esc_info 不要求勾选。
    runShell(cmd + ' -m ' + escMotorNo);
  }

  /** 旧版 dshot 快捷按钮的提示：新固件已移除该子命令时说明替代方式 */
  function legacyShellTitle(name: string, since: string): string {
    if (dshotCaps.detected && !dshotLegacyAvailable) {
      return `当前固件的 dshot 模块已移除 ${name}（PX4 ${since} 起），请用上方 311 电调指令`;
    }
    if (!propsRemoved) return '请先勾选「螺旋桨已拆除」';
    return `dshot ${name} -m 电机号（仅旧版 PX4 ≤ 1.17）`;
  }

  const escInfoTitle = $derived(
    !dshotEscInfoAvailable
      ? '当前固件的 dshot 模块已移除 esc_info（PX4 v1.17 起），请用上方「电调配置」读取电调'
      : 'dshot esc_info -m 电机号（仅旧版 PX4 ≤ 1.16，需遥测）'
  );

  function clearShell(): void {
    requestConsoleClear();
    refresh();
  }

  function cmdResultText(): string {
    if (cmdBusy) return '等待飞控回执：' + (cmdInflight || '电调配置命令');
    const r = cmdLast;
    if (r === null) return '';
    if (r.error !== '') return '失败：' + r.error;
    return '已回执：' + r.label + ' → ' + (RESULT_NAMES[r.result] ?? String(r.result));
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

  /** 切换电调配置的连接方式；切换前先关闭已打开的会话，避免两种传输同时占用 */
  function setEscTransport(t: 'link' | 'serial'): void {
    if (t === escTransport) return;
    if (escOpen) {
      if (escTransport === 'serial') requestEscSerialClose();
      else if (px4) requestPx4EscClose();
      else requestBlheliClose();
    }
    localError = '';
    escTransport = t;
    scanRows = [];
    escSnap = null;
    escValues = {};
    escFieldErr = {};
    escError = '';
    escInfo = '';
    escPropsOff = false;
    refresh();
  }

  function refreshSerialPorts(): void {
    if (!requestEscSerialList()) {
      localError = passthroughState.serialError || '无法列出串口（连接不可用）';
    }
    refresh();
  }

  // ---- PX4 电调直通：打开前前提检查 + PX4 侧诊断（serialpassthrough status / dmesg）----

  /** 打开 PX4 电调直通前的前置检查；返回空串表示可以打开，否则返回要显示的原因 */
  function px4OpenBlockReason(ch: number): string {
    if (px4Armed) {
      return '飞行器已解锁：PX4 在解锁状态下拒绝 ESC 通道直通（日志 refusing ESC channel N while armed），请先上锁';
    }
    if (px4PassThruEn === 1) {
      return 'PASSTHRU_EN 当前为 1：说明刚设置、还没重启（PX4 只在开机时检查它并随即清回 0）。请先重启飞控再打开 PX4 电调直通；每次重启后都要重新设置 PASSTHRU_EN=1 并再重启一次';
    }
    const h = channelHint(ch);
    if (h.known && h.motor === null) {
      return `通道 ${ch}（${h.output}）当前没有分配给电机：PX4 会拒绝该通道（日志 output ${ch + 1} is not assigned to a motor）。请先在「执行器」里把 ${h.output} 分配给电机再重试`;
    }
    return '';
  }

  function sleepMs(ms: number): Promise<void> {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  /** consoleState.text 在 requestConsoleExec 之后新增的部分（被 64 KB 上限裁剪过则退回整段缓冲） */
  function addedConsoleText(before: number): string {
    const t = consoleState.text;
    return t.length >= before ? t.slice(before) : t;
  }

  /**
   * 经 MAVLink shell 跑 PX4 侧诊断：
   *   - `serialpassthrough status`：确认 PX4 是否真的为当前 ESC 通道起了 bit-bang 直通实例。
   *     PX4 对 SERIAL_CONTROL 没有 ACK：PASSTHRU_EN 没设 / 固件不含 BITBANG / 通道未分配电机 / 已解锁时
   *     实例起不来，数据被静默丢弃，电调请求只会等到超时。
   *   - withLog=true 时再跑 `dmesg`，筛出与 serialpassthrough / bitbang 相关的日志行。
   */
  async function runPx4Diag(withLog: boolean): Promise<void> {
    if (px4DiagBusy) return;
    px4DiagBusy = true;
    refresh();
    try {
      px4LogLines = [];
      px4LogNote = '';
      const dev = 20 + (snap.px4EscOpen ? snap.px4EscChannel : Math.trunc(px4Channel));
      if (!consoleState.available) {
        px4DiagKind = 'unknown';
        px4Diag = '无法诊断：MAVLink shell 不可用（未连接、回放中或控制台未就绪）';
        return;
      }
      const before = consoleState.text.length;
      if (!requestConsoleExec('serialpassthrough status')) {
        px4DiagKind = 'unknown';
        px4Diag = consoleState.error || '诊断命令未发送（连接不可用）';
        return;
      }
      // 慢链路（BLE / 数传）上 shell 输出可能数百毫秒后才到：轮询到有结论或 3 s 超时
      let st = parseSerialPassthroughStatus(addedConsoleText(before), dev);
      const deadline = Date.now() + 3000;
      while (st.kind === 'unknown' && Date.now() < deadline) {
        await sleepMs(120);
        st = parseSerialPassthroughStatus(addedConsoleText(before), dev);
      }
      let missingFirmware = false;
      if (st.kind === 'instance') {
        px4DiagKind = 'ok';
        px4Diag = `PX4 已启动 ESC 直通实例：device_id=${st.deviceId} · esc_ch=${st.channel ?? '?'} · ${
          st.baud ?? 19200
        } baud（PX4 收到 SERIAL_CONTROL 并成功接管了 ESC 信号脚）`;
      } else if (st.kind === 'other') {
        px4DiagKind = 'warn';
        px4Diag = `PX4 当前运行的直通实例是 device_id=${st.deviceId}（esc_ch=${
          st.channel ?? '?'
        }），不是当前通道（设备 ${dev}）：请先关闭直通再重新打开`;
      } else if (st.kind === 'missing') {
        missingFirmware = true;
        px4DiagKind = 'warn';
        px4Diag =
          '飞控固件里没有 serialpassthrough 驱动（nsh: serialpassthrough: command not found）：PX4 会静默丢弃 ESC 通道 ' +
          `的 SERIAL_CONTROL 数据，链路电调直通在此固件上不可用。需刷入在 boards/<厂商>/<板型>/default.px4board 中启用 ` +
          'CONFIG_DRIVERS_SERIALPASSTHROUGH=y 与 CONFIG_SERIALPASSTHROUGH_BITBANG=y（STM32 另需 CONFIG_UART_BITBANG_TIMER=13）' +
          ' 的 PX4 v1.18+ 固件（默认固件仅部分板型自带，如 px4_fmu-v6xrt 等）；或改用本面板的「独立串口」4way 方式';
      } else if (st.kind === 'none') {
        px4DiagKind = 'warn';
        px4Diag =
          'PX4 没有运行中的 ESC 直通实例（serialpassthrough: no instances running）：发出去的字节会被静默丢弃。' +
          '请依次检查：① 是否设置了 PASSTHRU_EN=1 并重启（PX4 只在开机时读取它并随即清回 0，每次重启都要重设）；' +
          '② 固件是否带 CONFIG_DRIVERS_SERIALPASSTHROUGH 与 CONFIG_SERIALPASSTHROUGH_BITBANG（v1.18 只有部分板子默认带）；' +
          '③ 所选输出是否已在「执行器」里分配给电机；④ 飞控是否已解锁';
      } else {
        px4DiagKind = 'unknown';
        px4Diag =
          '未收到 serialpassthrough status 的输出（MAVLink shell 无应答或输出被截断）。' +
          '可点「查看 PX4 日志」或在终端面板手动执行 dmesg 查找 serialpassthrough / bitbang 相关日志';
      }
      if (withLog) {
        const logBefore = consoleState.text.length;
        if (!requestConsoleExec('dmesg')) {
          px4LogNote = consoleState.error || 'dmesg 命令未发送';
        } else {
          await sleepMs(2600);
          const lines = filterPassthroughLog(addedConsoleText(logBefore));
          px4LogLines = lines;
          px4LogNote =
            lines.length > 0
              ? ''
              : missingFirmware
                ? 'dmesg 里没有任何 serialpassthrough / bitbang 日志，与固件未包含 serialpassthrough 驱动一致'
                : 'dmesg 输出里没有与 serialpassthrough / bitbang 相关的日志行';
        }
      }
    } finally {
      px4DiagBusy = false;
      refresh();
    }
  }

  function toggleEscConnect(): void {
    localError = '';
    if (escTransport === 'serial') {
      if (snap.escSerialOpen) {
        requestEscSerialClose();
      } else {
        const port = escSerialPort.trim();
        if (port === '') {
          localError = '请先选择或填写串口';
          return;
        }
        scanRows = [];
        if (!requestEscSerialOpen(port, Math.trunc(escSerialBaud), escSerialDtrReset)) {
          localError = passthroughState.escSerial.error || '发送失败（连接不可用）';
        }
      }
    } else if (px4) {
      if (snap.px4EscOpen) {
        requestPx4EscClose();
      } else {
        const why = px4OpenBlockReason(Math.trunc(px4Channel));
        if (why !== '') {
          localError = why;
          refresh();
          return;
        }
        scanRows = [];
        px4Diag = '';
        px4DiagKind = '';
        px4LogLines = [];
        px4LogNote = '';
        if (!requestPx4EscOpen(px4Channel)) {
          localError = passthroughState.px4Esc.error || '发送失败（连接不可用）';
        }
      }
    } else if (snap.blheliOpen) {
      requestBlheliClose();
    } else {
      scanRows = [];
      requestBlheliOpen();
    }
    refresh();
  }

  let reqSeq = 0;
  function nextId(): number {
    reqSeq += 1;
    return reqSeq;
  }

  function waitReply(id: number, timeoutMs: number): Promise<BlheliReplyFrame> {
    // 关闭事件只看当前传输方式对应的状态帧，避免其它会话的开关误伤在途请求
    const stateType = escTransport === 'serial' ? 'blheli.serial.state' : px4 ? 'blheli.px4.state' : 'blheli.state';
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
        } else if (f.type === stateType && !f.open) {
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
    const hex = bytesToHex(payload);
    let ok: boolean;
    if (escTransport === 'serial') ok = requestEscSerialRequest(id, cmd, address, hex, timeoutMs);
    else if (px4) ok = requestPx4EscRequest(id, cmd, address, hex, timeoutMs);
    else ok = requestBlheliRequest(id, cmd, address, hex, timeoutMs);
    if (!ok) {
      return {
        type: 'blheli.error',
        id,
        code: 'send_failed',
        message: escErrText || '发送失败（连接不可用）'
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
    if (querying || scanning || !escIsOpen()) return;
    localError = '';
    querying = true;
    try {
      for (const cmd of [0x31, 0x32, 0x33]) {
        const r = await sendAndWait(cmd, 0, new Uint8Array(), 2500);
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
    if (scanning || querying || !escIsOpen()) return;
    localError = '';
    scanning = true;
    // PX4 链路直通一次只绑定一个 ESC 通道，扫描只针对该通道
    const channels = px4Link
      ? [Math.max(0, Math.min(7, Math.trunc(snap.px4EscChannel)))]
      : Array.from({ length: Math.max(1, Math.min(8, Math.trunc(scanCount))) }, (_, i) => i);
    const rows: ScanRow[] = channels.map((ch) => ({
      ch,
      status: '等待扫描…',
      id: '',
      error: ''
    }));
    scanRows = rows.map((r) => ({ ...r }));
    try {
      for (const row of rows) {
        if (!escIsOpen()) {
          row.status = '已中止';
          row.error = '直通已关闭';
          scanRows = rows.map((r) => ({ ...r }));
          break;
        }
        row.status = '复位到 bootloader…';
        scanRows = rows.map((r) => ({ ...r }));
        const reset = await sendAndWait(0x35, 0, new Uint8Array([row.ch]), 2500);
        if (reset.type === 'blheli.error' || !reset.ok) {
          row.status = '无响应';
          row.error = replyError(reset);
          scanRows = rows.map((r) => ({ ...r }));
          continue;
        }
        row.status = '读取设备签名…';
        scanRows = rows.map((r) => ({ ...r }));
        const init = await sendAndWait(0x37, 0, new Uint8Array([row.ch]), 6000);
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
    if (rawBusy || scanning || querying || !escIsOpen()) return;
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

  function selectTab(t: Tab): void {
    tab = t;
    if (t === 'dshot') {
      refresh();
      requestEscSerialGet();
      requestEscSerialList();
      if (passthroughState.available && px4) requestPx4EscGet();
    }
  }

  onMount(() => {
    const releaseParams = acquireParams();
    refresh();
    requestPassthroughGet();
    requestEscSerialGet();
    requestEscSerialList();
    const timer = window.setInterval(refresh, 250);
    return () => {
      window.clearInterval(timer);
      releaseParams();
    };
  });
</script>

<div class="pt">
  <div class="hdr">
    <b>串口 / DShot 直通</b>
    <div class="tabs">
      <button class="tb" class:on={tab === 'serial'} onclick={() => selectTab('serial')}>串口直通</button>
      <button class="tb" class:on={tab === 'dshot'} onclick={() => selectTab('dshot')}>
        电调配置 / DShot 直通{px4 ? '（PX4）' : ''}
      </button>
    </div>
    <span class="grow"></span>
    {#if !snap.available}<span class="dim">回放/离线：飞控直通不可用（独立串口可用）</span>{/if}
  </div>

  {#if !snap.available}
    <div class="warn">
      需要已连接的活链路才能使用飞控直通（回放/离线状态）；「独立串口直连」电调配置不依赖飞控链路，仍然可用。
    </div>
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
    <!-- 连接方式：飞控链路直通（ArduPilot 4way / PX4 SERIAL_CONTROL ESC）或本机独立串口 -->
    <div class="row">
      <span class="dim">连接方式</span>
      <button
        class="tb"
        class:on={escTransport === 'link'}
        disabled={escOpen || scanning || querying || rawBusy || escBusy}
        onclick={() => setEscTransport('link')}
      >
        {px4 ? '飞控链路 · PX4 SERIAL_CONTROL' : '飞控链路 · ArduPilot 4way'}
      </button>
      <button
        class="tb"
        class:on={escTransport === 'serial'}
        disabled={escOpen || scanning || querying || rawBusy || escBusy}
        onclick={() => setEscTransport('serial')}
      >
        独立串口直连（本机 COM）
      </button>
      <span class="grow"></span>
      <span class="badge" class:ok={escOpen}>
        {escOpen
          ? escTransport === 'serial'
            ? `独立串口已打开（${snap.escSerialPort || '串口'}）`
            : px4
              ? snap.px4EscSettling
                ? `PX4 电调直通启动中（${px4EscChannelShort(snap.px4EscChannel, channelHint(snap.px4EscChannel))} · 等待约 2 秒）`
                : `PX4 电调直通中（${px4EscChannelShort(snap.px4EscChannel, channelHint(snap.px4EscChannel))}）`
              : 'DShot 直通占用链路中'
          : '未连接'}
      </span>
      {#if escOpen}
        <span class="dim">
          待回复：{escPending ? `id ${escPending.id} · cmd 0x${escPending.cmd.toString(16).padStart(2, '0')}` : '空闲'}
        </span>
      {/if}
    </div>

    {#if escTransport === 'link'}
      {#if px4}
        <div class="row">
          <label>
            ESC 通道
            <select bind:value={px4Channel} disabled={escOpen || scanning || querying || rawBusy || escBusy}>
              {#each Array.from({ length: 8 }, (_, i) => i) as i (i)}
                <option value={i}>{px4EscChannelOption(i, channelHint(i))}</option>
              {/each}
            </select>
          </label>
          <span class="dim">打开后通道固定；PX4 同一时刻只允许一路 ESC bit-bang 通道</span>
          <span class="grow"></span>
          <button
            class="tb primary"
            onclick={toggleEscConnect}
            disabled={(!snap.available && !escOpen) || scanning || querying || rawBusy || escBusy}
          >
            {escOpen ? '关闭 PX4 电调直通' : '打开 PX4 电调直通'}
          </button>
        </div>
        <div class="row">
          <span class="dim">
            前提：{px4Armed ? '已解锁（需先上锁）' : '未解锁'} · PASSTHRU_EN {px4PassThruEn === null
              ? '未知'
              : px4PassThruEn}（需设为 1 并重启；PX4 只在开机时检查并随即清回 0） · 通道映射
            {channelHint(px4Channel).motor !== null
              ? `→ 电机 ${channelHint(px4Channel).motor}`
              : channelHint(px4Channel).known
                ? '未分配电机'
                : '未知'}
          </span>
          <span class="grow"></span>
          {#if escOpen}
            <button class="tb" onclick={() => runPx4Diag(false)} disabled={px4DiagBusy || !consoleOk}>
              {px4DiagBusy ? '检查中…' : '检查 PX4 状态'}
            </button>
            <button class="tb" onclick={() => runPx4Diag(true)} disabled={px4DiagBusy || !consoleOk}>
              查看 PX4 日志
            </button>
          {/if}
        </div>
        {#if escOpen && snap.px4EscSettling}
          <div class="dim">正在等待 PX4 启动 ESC bit-bang 直通任务（约 2 秒；期间读取 / 扫描按钮暂不可用）…</div>
        {/if}
        {#if px4Diag !== ''}
          <div class={px4DiagKind === 'ok' ? 'okText' : 'warn'}>{px4Diag}</div>
        {/if}
        {#if px4LogNote !== ''}<div class="warn">{px4LogNote}</div>{/if}
        {#if px4LogLines.length > 0}
          <pre class="out">{px4LogLines.join('\n')}</pre>
        {/if}
        <div class="dim">
          通道号是飞控第 1–8 路 FMU 输出（带 IO 板为 AUX1..AUX8，无 IO 板为 MAIN1..MAIN8），<b>不是电机号</b>：
          按「执行器」里的分配选——例如 AUX1→电机 2 时，调电机 2 选通道 0（设备 20），调电机 1 选通道 3（设备 23）。
          输出未分配给电机时 PX4 会拒绝打开（日志 <code>output N is not assigned to a motor</code>）。
        </div>
        <div class="note">
          PX4 v1.18+ 的 <code>SERIAL_CONTROL</code> ESC 通道（设备 20–27 = ESC0–7）：飞控把字节以 <b>19200 baud</b> 单线
          bit-bang 送到对应电调信号脚，回包经 <code>SERIAL_CONTROL(REPLY)</code> 返回。 本面板把 4way 请求（复位 /
          InitFlash / 读 / 擦 / 写）翻译成 BLHeli bootloader 帧由飞控转发，因此同样可用下方的读取 / 修改 / 写入 /
          回读校验。 前提：固件开启
          <code>CONFIG_DRIVERS_SERIALPASSTHROUGH</code> 与 <code>CONFIG_SERIALPASSTHROUGH_BITBANG</code>；设
          <code>PASSTHRU_EN=1</code> 并重启（PX4 开机时读取它并随即清回 0，所以<b>
            每次重启后都要重新设置并再重启
          </b>）；飞行器未解锁；对应输出已映射到电机；ESC 为 BLHeli_S / Bluejay（SiLabs）或 AM32 / BLHeli_32（ARM）。
          <b>PX4 对 SERIAL_CONTROL 没有 ACK</b>：上述任一条件不满足时 bit-bang 实例起不来，数据被静默丢弃、表现为读取 /
          扫描超时； 打开后本面板会自动经 MAVLink shell 执行 <code>serialpassthrough status</code>
          确认实例是否真的启动（也可点「检查 PX4 状态」/「查看 PX4 日志」）。 仅一路通道可激活，切换通道请先关闭再重新打开；直通期间电机输出被接管，请<b>
            拆除螺旋桨
          </b>。
        </div>
      {:else}
        <div class="row">
          <span class="dim">ArduPilot <code>AP_BLHeli</code> 替代协议，经当前 MAVLink 链路收发原始 4way 帧</span>
          <span class="grow"></span>
          <button
            class="tb primary"
            onclick={toggleEscConnect}
            disabled={(!snap.available && !escOpen) ||
              scanning ||
              querying ||
              rawBusy ||
              escBusy ||
              (!escOpen && snap.serial.open)}
          >
            {escOpen ? '断开直通（发 InterfaceExit）' : '连接直通'}
          </button>
        </div>
        <div class="note">
          这是 ArduPilot 的 <b>BLHeli 4way 直通</b>（<code>AP_BLHeli</code> 替代协议），不是飞行中的 DShot 油门帧。
          前提：电调为 BLHeli_S / AM32（4way 引导）且支持 4way；飞控已设 <code>SERVO_BLH_AUTO=1</code> 或
          <code>SERVO_BLH_MASK</code>， 并让当前 MAVLink 链路位于
          <code>SERVO_BLH_PORT</code> 指定的通道（通常是 USB 控制台）。飞行器必须未解锁；直通期间本链路暂停 MAVLink
          心跳/遥测， 空闲 120 秒自动退出。 下方内置
          <b>AM32 / BLHeli_S 电调调参</b>（读取、修改、写入并回读校验），也保留接口查询、扫描与通用 4way 请求；<b>
            不含固件刷写
          </b>，不支持 BLHeli_32 / Bluejay / JESC 的参数写入。
        </div>
      {/if}
    {:else}
      <div class="row">
        <label>
          串口
          <select bind:value={escSerialPort} disabled={escOpen}>
            {#if snap.escSerialPorts.length === 0}
              <option value={escSerialPort}>{escSerialPort || '（未发现串口，点刷新）'}</option>
            {/if}
            {#if escSerialPort && !snap.escSerialPorts.some((p) => p.name === escSerialPort)}
              <option value={escSerialPort}>{escSerialPort}（手动）</option>
            {/if}
            {#each snap.escSerialPorts as p (p.name)}
              <option value={p.name}>
                {p.name}{p.desc ? ' — ' + p.desc : ''}{p.kind === 'bluetooth' ? '（蓝牙）' : ''}
              </option>
            {/each}
          </select>
        </label>
        <button class="tb" onclick={refreshSerialPorts} disabled={escOpen}>刷新端口</button>
        <label>
          波特率
          <input
            class="num"
            type="number"
            min="1200"
            max="12000000"
            bind:value={escSerialBaud}
            disabled={escOpen}
            title="4way 线缆协议默认 115200"
          />
        </label>
        <label class="chk" title="打开串口时把 DTR 拉低约 120 ms 再拉高（Arduino / USB 转串口 4way 接口板复位）">
          <input type="checkbox" bind:checked={escSerialDtrReset} disabled={escOpen} /> DTR 复位
        </label>
        <span class="grow"></span>
        <button
          class="tb primary"
          onclick={toggleEscConnect}
          disabled={scanning || querying || rawBusy || escBusy || (!escOpen && escSerialPort.trim() === '')}
        >
          {escOpen ? '关闭串口' : '打开串口'}
        </button>
      </div>
      <div class="note">
        本机串口直接收发 BLHeli <b>4way 线缆帧</b>（不经飞控、不占用 MAVLink 链路，回放/离线也可用）：可接运行 4way
        接口的 USB 转串口板 / Arduino 4way 适配器， 或接在飞控串口上的 4way 服务端（ArduPilot
        <code>SERVO_BLH_PORT</code>、PX4 <code>esc_4way start -d</code> / USB 自动服务端）。 波特率默认
        <code>115200</code>；若板子带自动复位电容可勾选 DTR 复位（打开时 DTR 拉低约 120 ms）让接口板进入 4way 固件。
        打开后可读取 / 修改 / 写入 / 回读校验 AM32 与 BLHeli_S 参数，也可扫描与发送通用 4way 请求。
      </div>
    {/if}

    {#if escErrText || localError}<div class="warn">{localError || escErrText}</div>{/if}

    {#if escOpen}
      <div class="sec">
        <div class="secH">电调调参（AM32 / BLHeli_S）</div>
        <div class="row">
          <label>
            通道
            <select
              value={activeChannel}
              disabled={px4Link || escBusy || scanning || querying || rawBusy}
              onchange={(e) => (escChannel = Number((e.currentTarget as HTMLSelectElement).value))}
            >
              {#each Array.from({ length: 8 }, (_, i) => i) as i (i)}
                <option value={i}>通道 {i}（电调 {i + 1}）</option>
              {/each}
            </select>
          </label>
          <button class="tb primary" onclick={readEscConfig} disabled={escBusyOther()}>
            {escBusy ? '处理中…' : '读取电调配置'}
          </button>
          <label class="chk" title="写入电调参数前必须拆桨；写入过程中请勿断电">
            <input type="checkbox" bind:checked={escPropsOff} disabled={escBusy} /> 螺旋桨已拆除
          </label>
          <button
            class="tb primary"
            onclick={saveEscConfig}
            disabled={escSnap === null || !escSnap.writable || escDirty === 0 || !escPropsOff || escBusyOther()}
          >
            保存到电调{escDirty > 0 ? '（' + escDirty + '）' : ''}
          </button>
          <button class="tb" onclick={resetEscEdits} disabled={escSnap === null || escDirty === 0 || escBusy}>
            还原修改
          </button>
        </div>
        {#if px4Link}
          <div class="dim">
            PX4 链路直通绑定 {px4EscChannelShort(snap.px4EscChannel, channelHint(snap.px4EscChannel))}
            （SERIAL_CONTROL 设备 {20 + snap.px4EscChannel}）；换通道请先关闭直通再用新通道打开。
          </div>
        {/if}
        <div class="note">
          通过 4way 读取电调配置区并解析：<b>BLHeli_S</b>（EFM8BB10/21/51，布局 32/33）与 <b>AM32</b>（STM32F051 /
          ARM64K，布局 v0–v2）。 保存时只覆盖改动字段，其余字节原样保留；BLHeli_S
          先擦配置页再写入，写入后自动回读逐字节校验。
        </div>
        {#if escInfo}<div class="okText">{escInfo}</div>{/if}
        {#if escSnap !== null}
          <div class="escinfo">
            <span class="badge ok">{escSnap.family === 'am32' ? 'AM32' : 'BLHeli_S'}</span>
            <span class="dim">
              通道 {escSnap.channel} · {escSnap.firmware} · {escSnap.hardware.mcuName} · 签名 {hex4(
                escSnap.init.signature
              )} · 参数区 {hex4(escSnap.hardware.address)} · 布局 {escSnap.layoutRevision}
            </span>
            {#if escSnap.name}<span class="dim">名称：{escSnap.name}</span>{/if}
            {#if !escSnap.writable}<span class="badText">只读（不支持写入）</span>{/if}
          </div>
          {#if escSnap.warning}<div class="warn">{escSnap.warning}</div>{/if}
          {#if escSnap.writable}
            {#each escGroups as g (g.name)}
              <div class="escgrp">
                <div class="escgrph">{g.name}</div>
                {#each g.fields as f (f.key)}
                  <div class="escrow">
                    <span class="esclab" title={f.hint || f.key}>
                      {f.label}
                      {#if escFieldChanged(escSnap, f, escValues)}<em class="chg">已改</em>{/if}
                    </span>
                    {#if f.type === 'number'}
                      <input
                        class="num escnum"
                        type="number"
                        min={f.min}
                        max={f.max}
                        step={f.step ?? 1}
                        value={fieldDisplayValue(f, escValues[f.key] ?? 0)}
                        disabled={escBusy}
                        onchange={(e) => onEscNumber(f, e)}
                      />
                      {#if f.unit}<span class="unit">{f.unit}</span>{/if}
                    {:else if f.type === 'bool'}
                      <select
                        class="escsel"
                        value={escValues[f.key] ?? 0}
                        disabled={escBusy}
                        onchange={(e) => onEscSelect(f, e)}
                      >
                        <option value={0}>关</option>
                        <option value={1}>开</option>
                      </select>
                    {:else}
                      <select
                        class="escsel"
                        value={escValues[f.key] ?? 0}
                        disabled={escBusy}
                        onchange={(e) => onEscSelect(f, e)}
                      >
                        {#each f.options ?? [] as o (o.value)}
                          <option value={o.value}>{o.label}</option>
                        {/each}
                      </select>
                    {/if}
                    <span class={escFieldErr[f.key] ? 'esctip err' : 'esctip'}>
                      {escFieldErr[f.key] || f.hint || ''}
                    </span>
                  </div>
                {/each}
              </div>
            {/each}
          {:else}
            <div class="dim">当前电调固件不支持内置调参写入；可用下方通用 4way 请求手动读取原始字节。</div>
          {/if}
        {:else if !escBusy}
          <div class="dim">
            选择通道后点「读取电调配置」。只支持 <b>AM32</b> 与 <b>BLHeli_S</b>；检测到 BLHeli_32 / Bluejay / JESC
            时会标为只读并拒绝写入。
          </div>
        {/if}
        {#if escError}<div class="warn">{escError}</div>{/if}
      </div>
      <div class="sec">
        <div class="secH">接口信息</div>
        <div class="row">
          <button
            class="tb"
            onclick={queryInterface}
            disabled={querying ||
              scanning ||
              rawBusy ||
              escBusy ||
              escPending !== null ||
              (px4Link && snap.px4EscSettling)}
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
              disabled={px4Link || scanning || querying || rawBusy || escBusy}
            />
          </label>
          <button
            class="tb primary"
            onclick={scanEscs}
            disabled={scanning ||
              querying ||
              rawBusy ||
              escBusy ||
              escPending !== null ||
              (px4Link && snap.px4EscSettling)}
          >
            {scanning ? '扫描中…' : '扫描 ESC'}
          </button>
          <span class="dim">
            {px4Link
              ? `PX4 链路只扫描已打开的通道 ${snap.px4EscChannel}；依次复位到 bootloader 并读取设备签名`
              : '依次复位到 bootloader 并读取设备签名；单个 ESC 约需 0.2–4 秒'}
          </span>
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
            cmd（hex）<input
              class="num mono"
              bind:value={rawCmd}
              disabled={rawBusy || scanning || querying || escBusy}
            />
          </label>
          <label>
            地址（hex）<input
              class="num mono"
              bind:value={rawAddress}
              disabled={rawBusy || scanning || querying || escBusy}
            />
          </label>
          <label class="grow">
            payload（hex，可空）<input
              class="mono"
              bind:value={rawPayload}
              placeholder="例如 00 00 10 读取地址 0x0000 的 16 字节"
              disabled={rawBusy || scanning || querying || escBusy}
            />
          </label>
          <label>
            超时 ms<input
              class="num"
              type="number"
              min="50"
              max="10000"
              bind:value={rawTimeout}
              disabled={rawBusy || scanning || querying || escBusy}
            />
          </label>
          <button
            class="tb"
            onclick={sendRaw}
            disabled={rawBusy ||
              scanning ||
              querying ||
              escBusy ||
              escPending !== null ||
              (px4Link && snap.px4EscSettling)}
          >
            {rawBusy ? '等待回复…' : '发送'}
          </button>
        </div>
        {#if snap.lastReply}
          <div class="reply">
            <span>
              cmd 0x{snap.lastReply.cmd?.toString(16).padStart(2, '0')} · 地址 0x{(snap.lastReply.address ?? 0)
                .toString(16)
                .padStart(4, '0')} · 来源 {replySourceLabel(snap.lastReply.source)} ·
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
    {:else}
      <div class="note">
        {#if escTransport === 'serial'}
          选择串口与波特率后点「打开串口」，即可读取 / 修改 / 写入 / 扫描电调配置（也可直接发送通用 4way 请求）。
        {:else if px4}
          选择 ESC 通道后点「打开 PX4 电调直通」，即可读取 / 修改 / 写入 / 扫描该通道的电调配置。
        {:else}
          点击「连接直通」后即可读取 / 修改 / 写入 / 扫描电调配置。
        {/if}
      </div>
    {/if}

    {#if px4}
      <div class="sec">
        <div class="secH">PX4 DShot 电调指令（MAV_CMD_CONFIGURE_ACTUATOR 311 → 电机 {escMotorNo}）</div>
        <div class="row">
          <span class="badge" class:ok={shellAvailable}>PX4 DShot 电调指令</span>
          <label>
            电机（Motor）<input class="num" type="number" min="1" max="8" bind:value={escMotor} />
          </label>
          <label class="chk">
            <input type="checkbox" bind:checked={propsRemoved} /> 螺旋桨已拆除
          </label>
          <span class="grow"></span>
        </div>
        <div class="note">
          除上方 4way 直通外，PX4 还提供 <code>MAV_CMD_CONFIGURE_ACTUATOR</code>(311)：蜂鸣 / 旋向 / 3D 由 PX4 DShot
          驱动直接向电调下发，并在改旋向或 3D 后自动保存。 操作前拆桨；飞行器必须<strong>
            未解锁、电机停转
          </strong>，否则命令无效果或被拒绝。
        </div>
        <div class="row">
          <button
            class="tb primary"
            disabled={!snap.available || cmdBusy || !propsRemoved}
            onclick={() => sendPx4Esc(1, '蜂鸣识别 beep1')}
          >
            蜂鸣识别
          </button>
          <button
            class="tb"
            disabled={!snap.available || cmdBusy || !propsRemoved}
            onclick={() => sendPx4Esc(4, '旋向 1（正常）')}
          >
            正转（方向 1）
          </button>
          <button
            class="tb"
            disabled={!snap.available || cmdBusy || !propsRemoved}
            onclick={() => sendPx4Esc(5, '旋向 2（反转）')}
          >
            反转（方向 2）
          </button>
          <button
            class="tb"
            disabled={!snap.available || cmdBusy || !propsRemoved}
            onclick={() => sendPx4Esc(2, '3D 开')}
          >
            3D 开
          </button>
          <button
            class="tb"
            disabled={!snap.available || cmdBusy || !propsRemoved}
            onclick={() => sendPx4Esc(3, '3D 关')}
          >
            3D 关
          </button>
        </div>
        {#if cmdBusy || (cmdLast !== null && cmdLast.done)}
          <div class={!cmdBusy && cmdLast !== null && cmdLast.error !== '' ? 'badText' : 'okText'}>
            {cmdResultText()}
          </div>
        {/if}
        <div class="dim">
          旧版 PX4（≤ 1.17）文档中的等价 nsh 命令为 <code>dshot beep1 / normal / reverse -m {escMotorNo}</code> +
          <code>dshot save -m {escMotorNo}</code>。PX4 v1.18 起 <code>dshot</code> 模块只保留 start / telemetry / stop / status，这些子命令已移除，请直接用上面的
          311 按钮。
        </div>
        <div class="dim">
          读取电调信息 / 调参请用上方「电调配置」（4way）：PX4 经 <code>SERIAL_CONTROL</code> ESC 通道桥接。 仅旧版 PX4
          ≤ 1.16 提供 <code>dshot esc_info -m {escMotorNo}</code>（需 ESC TELE 接飞控串口 RX 并设
          <code>DSHOT_TEL_CFG</code>），v1.17 起已移除。
        </div>
      </div>
      <div class="sec">
        <div class="secH">MAVLink shell（SERIAL_CONTROL · PX4 nsh 命令）</div>
        <div class="row">
          <input
            class="grow mono"
            bind:value={shellInput}
            placeholder="输入 PX4 nsh 命令，如 dshot status / param show DSHOT*"
            disabled={!shellAvailable}
            onkeydown={(e) => {
              if (e.key === 'Enter') runShell();
            }}
          />
          <button class="tb primary" disabled={!shellAvailable} onclick={() => runShell()}>发送</button>
          <button class="tb" disabled={!shellAvailable} onclick={clearShell}>清空回显</button>
        </div>
        <div class="row">
          <button class="tb" disabled={!shellAvailable} onclick={() => runShell('dshot status')}>dshot status</button>
          <button class="tb" disabled={!shellAvailable} onclick={() => runShell('param show DSHOT*')}>
            param show DSHOT*
          </button>
          <button class="tb" disabled={!shellAvailable} onclick={() => runShell('param show PASSTHRU*')}>
            param show PASSTHRU*
          </button>
        </div>
        {#if dshotModernFw}
          <div class="warn">
            当前固件的 <code>dshot</code> 模块只支持 <code>start</code> / <code>telemetry</code> / <code>stop</code> /
            <code>status</code>（PX4 v1.18 起移除了 <code>esc_info</code> / <code>beep1</code> / <code>reverse</code> /
            <code>normal</code> / <code>save</code>，所以旧命令会报 <code>unrecognized flag</code>）。 蜂鸣 / 旋向 / 3D
            请用上方 311 按钮；读取 / 写入电调配置请用上方「电调配置」（4way 直通）。
          </div>
        {/if}
        <div class="row">
          <span class="dim">旧版 PX4 子命令（≤ 1.17，v1.18 已移除）：</span>
          <button
            class="tb"
            disabled={!shellAvailable || !dshotEscInfoAvailable}
            title={escInfoTitle}
            onclick={() => shellEsc('dshot esc_info')}
          >
            esc_info
          </button>
          <button
            class="tb"
            disabled={!shellAvailable || !propsRemoved || !dshotLegacyAvailable}
            title={legacyShellTitle('beep1', 'v1.18')}
            onclick={() => shellEsc('dshot beep1')}
          >
            beep1
          </button>
          <button
            class="tb"
            disabled={!shellAvailable || !propsRemoved || !dshotLegacyAvailable}
            title={legacyShellTitle('reverse', 'v1.18')}
            onclick={() => shellEsc('dshot reverse')}
          >
            reverse
          </button>
          <button
            class="tb"
            disabled={!shellAvailable || !propsRemoved || !dshotLegacyAvailable}
            title={legacyShellTitle('save', 'v1.18')}
            onclick={() => shellEsc('dshot save')}
          >
            save
          </button>
          <button
            class="tb"
            disabled={!shellAvailable || !propsRemoved || !dshotLegacyAvailable}
            title={legacyShellTitle('normal', 'v1.18')}
            onclick={() => shellEsc('dshot normal')}
          >
            normal
          </button>
        </div>
        {#if !propsRemoved && dshotLegacyAvailable}
          <div class="dim">
            旧版命令 beep1 / reverse / normal / save 会驱动或持久化电调设置，需先在「PX4 DShot
            电调指令」区勾选「螺旋桨已拆除」。
          </div>
        {/if}
        <pre class="out">{shellText
            ? shellText.slice(-8000)
            : '（暂无 shell 输出：命令经 MAVLink 终端同一条 SERIAL_CONTROL SHELL 通道）'}</pre>
        <div class="dim">
          当前固件可用的 dshot 命令：<code>dshot status</code> / <code>dshot start</code> / <code>dshot stop</code> /
          <code>dshot telemetry -d &lt;串口&gt;</code>（遥测串口也可直接设 <code>DSHOT_TEL_CFG</code>）。 旧版固件（≤
          1.17）另有 <code>dshot reverse -m 1</code> + <code>dshot save -m 1</code> 永久反转、
          <code>dshot normal -m 1</code> + <code>dshot save -m 1</code> 恢复正向；新版固件的旋向 / 蜂鸣 / 3D 统一走 311 指令。
        </div>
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
  .escinfo {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .escgrp {
    border: 1px solid #16222d;
    border-radius: 4px;
    padding: 4px 6px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    background: #0c151d;
  }
  .escgrph {
    font-size: 11px;
    color: #8fa9bf;
    font-weight: 600;
  }
  .escrow {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .esclab {
    flex: 0 0 170px;
    font-size: 11px;
    color: #b9cbdb;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .chg {
    font-style: normal;
    font-size: 10px;
    color: #ffd27a;
    background: #3a2f14;
    border: 1px solid #5c4a1f;
    border-radius: 3px;
    padding: 0 3px;
  }
  input.escnum {
    width: 6rem;
  }
  select.escsel {
    padding: 3px 6px;
    background: #0a1218;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-size: 12px;
    max-width: 15rem;
  }
  select.escsel:disabled {
    opacity: 0.55;
  }
  .unit {
    font-size: 10px;
    color: #7e97ab;
  }
  .esctip {
    flex: 1 1 160px;
    font-size: 10px;
    color: #6e889e;
    overflow-wrap: anywhere;
  }
  .esctip.err {
    color: #ff9b9b;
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

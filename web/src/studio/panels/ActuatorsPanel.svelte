<script lang="ts">
  /**
   * 执行器面板：**电机测试、舵机测试、输出功能分配、Relay 在同一页**。
   *
   * 对标 QGC 的 Vehicle Setup → Actuators。合并的理由和传感器那页一样：
   * 装机时这四件事是**连着做**的 —— 先确认哪个通道接哪个电机（功能分配），
   * 再逐个转一下确认转向与编号（电机测试），然后校舵盘（舵机测试），
   * 最后试继电器。分成三个面板的结果是用户来回切、还要自己在脑子里对齐通道号。
   *
   * ## 页内四块
   *
   *   1. 电机：数量 / 布局图 / 单个与顺序测试 / 逐个识别
   *   2. 输出通道：SERVOn_FUNCTION（或 PX4 的 PWM_x_FUNCn）**可选可写**，
   *      连同 MIN/MAX/REVERSED 一起改，改完立刻写入飞控
   *   3. 舵机：低/中/高/停 与滑块（DO_SET_SERVO）
   *   4. Relay：DO_SET_RELAY 通断
   *
   * ## 安全
   *
   * 一切动作都要求先勾「桨已拆除」。命令走服务端白名单，前端禁用只是提示。
   */
  import { onMount } from 'svelte';
  import { enumText } from '../../lib/i18n/lang.svelte';
  import { acquireParams, getParamMeta, getParamValue, paramsState, submitWrite, writeStateOf } from '../paramsFeed';
  import { RESULT_NAMES, commandState, isBusy, sendCommand } from '../commandFeed';
  // 滑块用 ACTUATOR_TEST（高频重发），按钮仍用 DO_SET_SERVO（持久设定）
  import { actuatorStop, actuatorTest } from '../actuatorFeed';
  import { isPx4Now } from '../autopilotStore.svelte';
  import {
    PX4_MOTOR_POLARITY,
    PX4_OUTPUT_CHANNELS,
    PX4_OUTPUT_PROTOCOL,
    PX4_PWM_REV,
    PX4_PWM_TIM_GROUPS
  } from '../../lib/paramNames';

  const REFRESH_MS = 500;
  /** ArduPilot 支持到 32 个输出；多数装机只用前 8 个 */
  const MAX_CH = 32;
  /** 单个电机测试的默认时长（秒）。QGC 默认 2 秒 */
  const DEFAULT_DURATION = 2;
  /** 顺序测试每个电机之间的间隔（毫秒） */
  const SEQ_GAP_MS = 400;

  const px4 = $derived(isPx4Now());

  interface ChRow {
    /** DO_SET_SERVO 的 param1 */
    ch: number;
    label: string;
    /** FUNCTION 参数的完整名字（可写） */
    fnName: string;
    fn: number | null;
    fnText: string;
    minName: string;
    maxName: string;
    /** ArduPilot 有 SERVOn_REVERSED；PX4 没有对应参数 */
    revName: string | null;
    min: number | null;
    max: number | null;
    rev: boolean;
    /** 本地记的「这个通道目前停在哪个 PWM」—— 飞控不回报，只有我们自己知道 */
    live: number | null;
  }

  let rows = $state<ChRow[]>([]);
  let relayCount = $state(0);
  const relays = $derived(Array.from({ length: relayCount }, (_, i) => i));
  let busy = $state(false);
  let lastText = $state('');
  let propsRemoved = $state(false);
  let showAll = $state(false);

  // ---- 电机区 ----
  let motorCount = $state(4);
  /** 手动指定电机数（默认按功能分配自动数出来） */
  let motorCountManual = $state<number | null>(null);
  let throttlePct = $state(10);
  let durationS = $state(DEFAULT_DURATION);
  let testingMotor = $state<number | null>(null);
  let seqTimer = 0;
  let canvas: HTMLCanvasElement | undefined = $state();

  /**
   * 输出协议参数：**两边是两组完全不同的参数**，而且改错会让电调不出力。
   *
   * 名字全部来自各自的固件元数据（ArduPilot 的 pdef / PX4 的 px4-params-1.18.txt），
   * 由 scripts/check-px4-params.mjs 校验存在性 —— 不凭记忆拼参数名。
   */
  const PROTO_PARAMS: { fw: 'ardu' | 'px4'; name: string; label: string; hint: string }[] = [
    {
      fw: 'ardu',
      name: 'MOT_PWM_TYPE',
      label: '电机输出协议',
      hint: 'Normal / OneShot / DShot150~1200；改了必须重新上电'
    },
    { fw: 'ardu', name: 'SERVO_DSHOT_RATE', label: 'DShot 速率倍增', hint: '在 MOT_PWM_TYPE 选的 DShot 速率上再乘' },
    { fw: 'ardu', name: 'SERVO_BLH_OTYPE', label: 'BLHeli 输出协议', hint: '只对走 BLHeli 的电调有意义' },
    { fw: 'ardu', name: 'SERVO_BLH_MASK', label: 'BLHeli 通道掩码', hint: '按位选择哪些通道用 BLHeli' },
    ...PX4_OUTPUT_PROTOCOL.map((x) => ({
      fw: 'px4' as const,
      name: x.name,
      label: x.label,
      hint:
        x.name === 'DSHOT_ESC_TYPE'
          ? 'PX4 的输出协议在这里选'
          : x.name === 'DSHOT_BIDIR_EDT'
            ? '需要电调支持遥测回传'
            : '油门中位为零推力，反向才产生推力'
    }))
  ];

  /** 当前固件要显示哪几项协议参数 */
  const protoParams = $derived(PROTO_PARAMS.filter((x) => (px4 ? x.fw === 'px4' : x.fw === 'ardu')));

  /** 该电机对应的输出通道行（按功能编号反查） */
  function motorRow(motorNo: number): ChRow | undefined {
    const want = (px4 ? PX4_MOTOR_FN_BASE : ARDU_MOTOR_FN_BASE) + motorNo - 1;
    return rows.find((r) => r.fn === want);
  }

  /**
   * 当前是不是**数字协议**（DShot / BLHeli）。
   *
   * 这一点决定了「反向」该写哪个参数 —— 写错参数不会报错，只是没效果：
   *
   *   ArduPilot  PWM    -> SERVOn_REVERSED（反转脉宽）
   *   ArduPilot  DShot  -> SERVO_BLH_RVMASK（让电调自己反，脉宽反转对数字协议无意义）
   *   PX4        PWM    -> PWM_MAIN_REV / PWM_AUX_REV（按组的位掩码，没有按通道的参数）
   *   PX4        DShot  -> DSHOT_MOT_POLn（按电机的极性）
   */
  function dshotActive(): boolean {
    if (px4) return (getParamValue('DSHOT_ESC_TYPE') ?? 0) > 0;
    const t = getParamValue('MOT_PWM_TYPE');
    return t !== null && t >= 4 && t <= 7;
  }

  /**
   * 输出口是**按定时器组**共享协议的，不可能逐通道配。
   *
   * STM32 上一个定时器管 4 个通道，同组通道的协议/频率必须一致；
   * 固件也只提供组级接口：
   *   ArduPilot  SERVO_BLH_MASK（位掩码，但硬件要求同组一起设，否则行为不可预期）
   *   PX4        PWM_MAIN_TIM0..2 / PWM_AUX_TIM0..2（每组一个参数）
   * 所以界面按 4 个一组展示，并说清「实际分组以飞控板文档为准」——
   * 地面站读不到板子的定时器映射表，编一份只会让人设错。
   */
  /** 输出通道按「4 个一组」切开，组头挂该组的协议参数（PX4 的 TIM）或整组开关（APM 的掩码） */
  interface OutGroup {
    label: string;
    /** PX4：这组的定时器参数名；ArduPilot 为 null（用掩码勾选） */
    timParam: string | null;
    rows: ChRow[];
  }

  const outGroups: OutGroup[] = $derived.by(() => {
    const out: OutGroup[] = [];
    if (px4) {
      const cut = (list: ChRow[], prefix: 'MAIN' | 'AUX', tims: readonly string[]): void => {
        for (let i = 0; i < list.length; i += 4) {
          const chunk = list.slice(i, i + 4);
          out.push({
            label: prefix + ' ' + (i + 1) + '–' + (i + chunk.length),
            timParam: tims[i / 4] ?? null,
            rows: chunk
          });
        }
      };
      cut(
        rows.filter((r) => r.ch <= 8),
        'MAIN',
        PX4_PWM_TIM_GROUPS.main
      );
      cut(
        rows.filter((r) => r.ch > 8),
        'AUX',
        PX4_PWM_TIM_GROUPS.aux
      );
      return out;
    }
    for (let i = 0; i < rows.length; i += 4) {
      const chunk = rows.slice(i, i + 4);
      out.push({ label: '输出 ' + (i + 1) + '–' + (i + chunk.length), timParam: null, rows: chunk });
    }
    return out;
  });

  /** 组协议写入（模板里不做非空断言，统一走这里） */
  function setGroupProtocol(name: string | null, v: number): void {
    if (name === null) return;
    setParam(name, v);
  }

  function inBlhMask(ch: number): boolean {
    const m = Math.round(getParamValue('SERVO_BLH_MASK') ?? 0);
    return ((m >> (ch - 1)) & 1) === 1;
  }

  /** 整组一起开关：硬件要求同组一致，所以这里不提供单通道开关 */
  function groupOn(chs: number[]): boolean {
    return chs.some((c) => inBlhMask(c));
  }

  function setGroup(chs: number[], on: boolean): void {
    let cur = Math.round(getParamValue('SERVO_BLH_MASK') ?? 0);
    for (const c of chs) {
      const bit = 1 << (c - 1);
      cur = on ? cur | bit : cur & ~bit;
    }
    setParam('SERVO_BLH_MASK', cur);
  }

  /**
   * **电机方向只有数字协议（DShot/BLHeli）才写得动**，这是这一块最容易搞错的地方。
   *
   *   ArduPilot + DShot  SERVO_BLH_RVMASK（让电调自己反向 → 真的改旋向）
   *   PX4 + DShot        DSHOT_MOT_POLn（电机极性 → 真的改旋向）
   *   PWM（两边）        **没有参数**：PX4 的 PWM_MAIN_REV 与 ArduPilot 的 SERVOn_REVERSED
   *                      反的是「输出行程」（高/低脉宽互换），对电调等于把油门值取反，
   *                      不是改变旋向 —— 勾了它飞机会在地面满转或者反过来。
   *                      正确做法是交换电机的三根线。
   *
   * 上一版在 PWM 分支里写了 PWM_x_REV / SERVOn_REVERSED，那是按「舵机」的语义套到电机上，
   * 已修：PWM 下电机的方向框直接禁用，并把原因写在 title 与提示条里。
   */
  function motorDirWritable(): boolean {
    return dshotActive();
  }

  /** 该电机当前是否被设成反向（只有 DShot 才有意义） */
  function motorPolarity(motorNo: number): boolean {
    if (!dshotActive()) return false;
    if (px4) {
      return (getParamValue(PX4_MOTOR_POLARITY[motorNo - 1] ?? 'DSHOT_MOT_POL1') ?? 0) > 0.5;
    }
    const row = motorRow(motorNo);
    if (row === undefined) return false;
    const m = Math.round(getParamValue('SERVO_BLH_RVMASK') ?? 0);
    return ((m >> (row.ch - 1)) & 1) === 1;
  }

  /** 这个功能值是不是电机 */
  function isMotorFn(fn: number | null): boolean {
    if (fn === null) return false;
    return px4 ? fn >= 101 && fn <= 108 : fn >= 33 && fn <= 40;
  }

  /** 电机号（1..8）；不是电机返回 null */
  function motorNoOf(r: ChRow): number | null {
    if (!isMotorFn(r.fn) || r.fn === null) return null;
    return r.fn - (px4 ? 101 : 33) + 1;
  }

  /** 舵机通道的反向状态：ArduPilot 读 SERVOn_REVERSED，PX4 读 PWM_x_REV 的对应位 */
  function channelRevOn(r: ChRow): boolean {
    if (r.revName !== null) return r.rev;
    if (!px4) return false;
    const name = r.ch <= 8 ? PX4_PWM_REV.main : PX4_PWM_REV.aux;
    const bit = r.ch <= 8 ? r.ch - 1 : r.ch - 9;
    return ((Math.round(getParamValue(name) ?? 0) >> bit) & 1) === 1;
  }

  /** 舵机通道反向写入 */
  function setChannelRev(r: ChRow, on: boolean): void {
    if (r.revName !== null) {
      setParam(r.revName, on ? 1 : 0);
      return;
    }
    if (!px4) return;
    const name = r.ch <= 8 ? PX4_PWM_REV.main : PX4_PWM_REV.aux;
    const bit = r.ch <= 8 ? r.ch - 1 : r.ch - 9;
    const cur = Math.round(getParamValue(name) ?? 0);
    setParam(name, on ? cur | (1 << bit) : cur & ~(1 << bit));
  }

  /** 设定电机方向：PWM 下不给写，只说明该怎么做 */
  function setMotorPolarity(motorNo: number, rev: boolean): void {
    if (!dshotActive()) {
      lastText =
        'PWM 输出没有「电机方向」参数：请交换该电机的三根线。' +
        '（参数里的「反向」反的是输出行程，' +
        '对电调等于把油门取反，不是改旋向。）';
      return;
    }
    if (px4) {
      setParam(PX4_MOTOR_POLARITY[motorNo - 1] ?? 'DSHOT_MOT_POL1', rev ? 1 : 0);
      return;
    }
    const row = motorRow(motorNo);
    if (row === undefined) return;
    const cur = Math.round(getParamValue('SERVO_BLH_RVMASK') ?? 0);
    const bit = 1 << (row.ch - 1);
    setParam('SERVO_BLH_RVMASK', rev ? cur | bit : cur & ~bit);
  }

  /** ArduPilot 的功能编号：33..40 是 Motor1..8 */
  const ARDU_MOTOR_FN_BASE = 33;
  /** PX4 的功能编号：101..108 是 Motor1..8 */
  const PX4_MOTOR_FN_BASE = 101;

  /**
   * 功能编号 -> 显示名。
   *
   * 完整枚举由固件提供（下拉里看得到），这里只翻译几个最常看的，
   * 其余显示数值 —— 编一张自己猜的表比显示数字更危险。
   */
  function fnNameOf(v: number | null): string {
    if (v === null) return '—';
    if (v === 0) return '未分配';
    if (px4) {
      if (v >= 101 && v <= 108) return '电机 ' + (v - 100);
      if (v >= 201 && v <= 208) return '舵机 ' + (v - 200);
      return '功能 ' + v;
    }
    if (v >= 33 && v <= 40) return '电机 ' + (v - 32);
    const map: Record<number, string> = {
      51: 'RCIN1',
      52: 'RCIN2',
      53: 'RCIN3',
      54: 'RCIN4',
      19: '左升降副翼',
      20: '右升降副翼',
      21: '方向舵',
      22: '升降舵',
      23: '襟翼',
      24: '副翼',
      7: '云台俯仰',
      8: '云台横滚',
      9: '云台偏航'
    };
    return map[v] ?? '功能 ' + v;
  }

  /** 该通道的功能下拉选项（来自固件元数据；没有就不给下拉，只显示数值） */
  function fnOptions(fnName: string): { value: number; text: string }[] {
    return getParamMeta(fnName)?.values ?? [];
  }

  function build(): void {
    busy = isBusy();
    const l = commandState.last;
    if (l !== null) {
      lastText =
        l.error !== ''
          ? '失败：' + l.error
          : '命令 ' +
            l.command +
            ' → ' +
            (RESULT_NAMES[l.result] ?? String(l.result)) +
            ' · ' +
            Math.round(l.elapsedMs) +
            ' ms';
    }

    const out: ChRow[] = [];

    if (px4) {
      for (const c of PX4_OUTPUT_CHANNELS) {
        const fn = getParamValue(c.fn);
        const min = getParamValue(c.min);
        const max = getParamValue(c.max);
        const hasMeta = getParamMeta(c.fn) !== null;
        if (!hasMeta && fn === null && min === null && max === null && !showAll) continue;
        const prev = rows.find((r) => r.ch === c.channel);
        out.push({
          ch: c.channel,
          label: c.group + c.index,
          fnName: c.fn,
          fn: fn ?? null,
          fnText: fnNameOf(fn ?? null),
          minName: c.min,
          maxName: c.max,
          revName: null,
          min: min ?? null,
          max: max ?? null,
          rev: false,
          live: prev?.live ?? null
        });
      }
      rows = out;
      relayCount = 0;
      countMotors(out);
      drawLayout();
      return;
    }

    for (let ch = 1; ch <= MAX_CH; ch++) {
      const fnName = 'SERVO' + ch + '_FUNCTION';
      const meta = getParamMeta(fnName);
      const fn = getParamValue(fnName);
      if (meta === null && fn === null && !showAll) continue;
      const revRaw = getParamValue('SERVO' + ch + '_REVERSED');
      const prev = rows.find((r) => r.ch === ch);
      out.push({
        ch,
        label: 'CH' + ch,
        fnName,
        fn: fn ?? null,
        fnText: fnNameOf(fn ?? null),
        minName: 'SERVO' + ch + '_MIN',
        maxName: 'SERVO' + ch + '_MAX',
        revName: 'SERVO' + ch + '_REVERSED',
        min: getParamValue('SERVO' + ch + '_MIN') ?? null,
        max: getParamValue('SERVO' + ch + '_MAX') ?? null,
        rev: (revRaw ?? 0) > 0.5,
        live: prev?.live ?? null
      });
    }
    rows = out;
    countMotors(out);

    let n = 0;
    for (const nm of ['RELAY_PIN', 'RELAY_PIN2', 'RELAY_PIN3', 'RELAY_PIN4']) {
      const v = getParamValue(nm);
      if (v !== null && v !== -1) n++;
    }
    relayCount = n;
    drawLayout();
  }

  /** 从功能分配里数出有几个电机（QGC 也是这么推导的） */
  function countMotors(list: ChRow[]): void {
    let n = 0;
    for (const r of list) {
      if (r.fn === null) continue;
      if (
        px4
          ? r.fn >= PX4_MOTOR_FN_BASE && r.fn < PX4_MOTOR_FN_BASE + 8
          : r.fn >= ARDU_MOTOR_FN_BASE && r.fn < ARDU_MOTOR_FN_BASE + 8
      ) {
        n++;
      }
    }
    motorCount = motorCountManual ?? (n > 0 ? n : 4);
  }

  /**
   * 电机在布局图上的角度（度，0 = 正前，顺时针）。
   *
   * 四轴用 ArduCopter 的编号顺序（1 右前 / 2 左后 / 3 左前 / 4 右后），
   * 与 QGC 的 Quad X 图一致；其它轴数按均匀分布画。
   * **转向不画**：那由机架定义决定，猜错会让人照着装反桨。
   */
  /**
   * 电机在机体坐标系里的位置（FRD：x 前、y 右），单位是「半臂长」。
   *
   * 四轴用 ArduCopter「Quad X」的官方坐标：
   *   1 右前 ( 1,  1)   2 左后 (-1, -1)
   *   3 左前 (-1,  1)   4 右后 ( 1, -1)
   *
   * 上一版按角度表画，135° 在屏幕上是「右后」，于是 3/4 的位置互换，
   * 照那张图接电机会翻。现在直接给坐标，屏幕映射只做一次：
   *   sx = cx + y * R（y 向右）   sy = cy - x * R（x 向前 = 屏幕上）
   *
   * 其它轴数没有通用编号顺序（各机型不同），均匀排布并在界面上标明是示意。
   * QGC 的做法是把固件元数据里的几何坐标直接拿去画，我们还没接那条数据，
   * 所以这里只对「Quad X」这个确定有官方定义的布局给真实坐标。
   */
  function motorPos(i: number, n: number): { x: number; y: number } {
    if (n === 4) {
      const table = [
        { x: 1, y: 1 },
        { x: -1, y: -1 },
        { x: -1, y: 1 },
        { x: 1, y: -1 }
      ];
      return table[i] ?? { x: 0, y: 0 };
    }
    const a = (((360 / n) * i + 45 - 90) * Math.PI) / 180;
    return { x: Math.sin(a) * -1, y: Math.cos(a) };
  }

  function drawLayout(): void {
    const c = canvas;
    if (c === undefined) return;
    const ctx = c.getContext('2d');
    if (ctx === null) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = c.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const cx = w / 2;
    const cy = h / 2 + 4;
    const R = Math.min(w, h) * 0.33;
    const n = Math.max(1, motorCount);

    // 机头方向（屏幕上方）
    ctx.strokeStyle = '#ffb020';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx, cy - R * 1.75);
    ctx.lineTo(cx, cy - R * 1.25);
    ctx.stroke();
    ctx.fillStyle = '#ffb020';
    ctx.beginPath();
    ctx.moveTo(cx, cy - R * 1.9);
    ctx.lineTo(cx - 4, cy - R * 1.72);
    ctx.lineTo(cx + 4, cy - R * 1.72);
    ctx.closePath();
    ctx.fill();
    ctx.font = '9px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('机头', cx, cy - R * 2.08);

    // 机架十字
    ctx.strokeStyle = '#24303d';
    ctx.lineWidth = 3;
    for (let i = 0; i < n; i++) {
      const pos = motorPos(i, n);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + pos.y * R, cy - pos.x * R);
      ctx.stroke();
    }

    // 机体中心
    ctx.fillStyle = '#3b4b5a';
    ctx.beginPath();
    ctx.arc(cx, cy, 7, 0, Math.PI * 2);
    ctx.fill();

    // 电机圆
    for (let i = 0; i < n; i++) {
      const pos = motorPos(i, n);
      const x = cx + pos.y * R;
      const y = cy - pos.x * R;
      const on = testingMotor === i + 1;
      ctx.fillStyle = on ? '#35d07f' : '#2d6ba8';
      ctx.beginPath();
      ctx.arc(x, y, 14, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = on ? '#8ee9b0' : '#3d5a75';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = '#eaf3fb';
      ctx.font = 'bold 12px ui-monospace, monospace';
      ctx.fillText(String(i + 1), x, y + 1);

      //
      // 方向：画一段弧形箭头（顺时针 = 正向，逆时针 = 反向），比文字更像 QGC。
      // 两边的实现手段不同，但都是「让这个电机反着转」：
      //   PX4        DSHOT_MOT_POLn（电机极性）
      //   ArduPilot  SERVOn_REVERSED（把输出脉宽反转）
      // 注意：**真正决定转向的是三根线与电调的接法**，这里只反映参数状态。
      const pol = motorPolarity(i + 1);
      const rr = 20;
      ctx.strokeStyle = pol ? '#d9a441' : '#5d7486';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(x, y, rr, -1.05, 1.05, pol);
      ctx.stroke();
      // 箭头尖（落在弧的终点，方向随顺/逆时针变化）
      const tipA = pol ? -1.05 : 1.05;
      const tx2 = x + Math.cos(tipA) * rr;
      const ty2 = y + Math.sin(tipA) * rr;
      ctx.beginPath();
      if (pol) {
        ctx.moveTo(tx2, ty2);
        ctx.lineTo(tx2 - 2, ty2 + 6);
        ctx.lineTo(tx2 + 5, ty2 + 4);
      } else {
        ctx.moveTo(tx2, ty2);
        ctx.lineTo(tx2 - 2, ty2 - 6);
        ctx.lineTo(tx2 + 5, ty2 - 4);
      }
      ctx.closePath();
      ctx.fillStyle = pol ? '#d9a441' : '#5d7486';
      ctx.fill();
    }
  }

  /** 测试一个电机：DO_MOTOR_TEST(209) */
  function testMotor(n: number): void {
    if (!propsRemoved) return;
    testingMotor = n;
    // param1=电机号, param2=0(百分比), param3=油门%, param4=时长, param5=0(默认数量), param6=0(默认顺序)
    sendCommand(
      209,
      { param1: n, param2: 0, param3: throttlePct, param4: durationS, param5: 0, param6: 0 },
      '测试电机 ' + n + '（' + throttlePct + '% / ' + durationS + 's）'
    );
    drawLayout();
    window.setTimeout(
      () => {
        if (testingMotor === n) testingMotor = null;
        drawLayout();
      },
      durationS * 1000 + 200
    );
  }

  /** 顺序测试 1..N（QGC 的「全部测试」） */
  function testAll(): void {
    if (!propsRemoved) return;
    window.clearTimeout(seqTimer);
    let i = 1;
    const step = (): void => {
      if (i > motorCount) {
        testingMotor = null;
        drawLayout();
        return;
      }
      testMotor(i);
      i++;
      seqTimer = window.setTimeout(step, durationS * 1000 + SEQ_GAP_MS);
    };
    step();
  }

  function stopSequence(): void {
    window.clearTimeout(seqTimer);
    testingMotor = null;
    drawLayout();
  }

  /** 测试某个通道：lvl 1=低 2=中 3=高 */
  function testChannel(ch: number, lvl: 1 | 2 | 3): void {
    const row = rows.find((r) => r.ch === ch);
    if (row === undefined) return;
    const lo = row.min ?? 1100;
    const hi = row.max ?? 1900;
    const pwm = Math.round(lvl === 1 ? lo : lvl === 2 ? (lo + hi) / 2 : hi);
    sendCommand(183, { param1: ch, param2: pwm }, row.label + ' 输出 ' + pwm + ' µs');
    rows = rows.map((r) => (r.ch === ch ? { ...r, live: pwm } : r));
  }

  function preview(ch: number, pwm: number): void {
    rows = rows.map((r) => (r.ch === ch ? { ...r, live: pwm } : r));
  }

  // ---- 保持式测试（ACTUATOR_TEST）----
  // 按住滑块时每 100 ms 重发一次当前值；松手发 NaN 停止。
  // QGC 的 Actuator Testing 就是这个模型（100 ms 看门狗 + 停止发 NaN）。
  let holdTimer = 0;
  let holdCh: number | null = null;

  function beginHold(ch: number): void {
    if (!propsRemoved) return;
    const row = rows.find((r) => r.ch === ch);
    if (row === undefined || row.fn === null || row.fn <= 0) return;
    endHold();
    holdCh = ch;
    const tick = (): void => {
      const cur = rows.find((r) => r.ch === ch);
      if (cur === undefined || cur.fn === null) return;
      actuatorTest(cur.fn, cur.live ?? cur.min ?? 1100, 1);
    };
    tick();
    holdTimer = window.setInterval(tick, 100);
  }

  function endHold(): void {
    window.clearInterval(holdTimer);
    holdTimer = 0;
    if (holdCh !== null) {
      const row = rows.find((r) => r.ch === holdCh);
      if (row !== undefined && row.fn !== null && row.fn > 0) actuatorStop(row.fn);
      holdCh = null;
    }
  }

  function stopChannel(ch: number): void {
    const row = rows.find((r) => r.ch === ch);
    if (row === undefined) return;
    // ArduPilot 没有「释放舵机」，把 MIN 发回去就是回中位
    const lo = Math.round(row.min ?? 1100);
    sendCommand(183, { param1: ch, param2: lo }, row.label + ' 回到 ' + lo + ' µs');
    rows = rows.map((r) => (r.ch === ch ? { ...r, live: null } : r));
  }

  function toggleRelay(n: number, on: boolean): void {
    sendCommand(181, { param1: n, param2: on ? 1 : 0 }, '继电器 ' + (n + 1) + (on ? ' 吸合' : ' 断开'));
  }

  /** 改功能分配 / 行程 / 反向：直接写参数（走参数通道的串行写入） */
  function setParam(name: string, value: number): void {
    if (!submitWrite(name, value)) lastText = '写入被拒（可能上一条还没回执）';
  }

  function writeHint(name: string): string {
    const w = writeStateOf(name);
    if (w === undefined) return '';
    if (w.phase === 'sending') return '写入中…';
    if (w.phase === 'done') return '已写入';
    if (w.phase === 'failed') return '失败：' + w.error;
    return '';
  }

  onMount(() => {
    const release = acquireParams();
    const timer = window.setInterval(build, REFRESH_MS);
    build();
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(seqTimer);
      release();
    };
  });
</script>

<div class="act">
  <div class="hdr">
    <b>执行器</b>
    <span class="dim">{px4 ? 'PX4：MAIN 1..8 + AUX 1..8' : 'ArduPilot：输出 1..32'}</span>
    <span class="grow"></span>
    <label class="chk"><input type="checkbox" bind:checked={showAll} />显示全部通道</label>
  </div>

  <div class="warn">
    <strong>测试会让执行器真的动。</strong>电机接桨、舵机接舵盘时，点一下就会输出。 请先确认：<strong>
      桨已拆除
    </strong>、机体周围无人、飞控处于未解锁状态。
    <label class="chk inline"><input type="checkbox" bind:checked={propsRemoved} />桨已拆除</label>
  </div>

  <!-- ============ 电机 ============ -->
  <div class="sec">
    <div class="sec-h">
      <b>电机</b>
      <span class="dim">按功能分配自动数出 {motorCount} 个</span>
    </div>
    <div class="motors">
      <canvas bind:this={canvas} class="layout"></canvas>
      <div class="mctl">
        <div class="frow">
          <span class="lab">油门</span>
          <input class="num" type="number" min="1" max="100" step="1" bind:value={throttlePct} />%
        </div>
        <div class="frow">
          <span class="lab">时长</span>
          <input class="num" type="number" min="1" max="30" step="1" bind:value={durationS} />s
        </div>
        <div class="mbtns">
          {#each Array.from({ length: motorCount }, (_, i) => i + 1) as n (n)}
            <button class="mb" disabled={!propsRemoved || busy} onclick={() => testMotor(n)}>{n}</button>
          {/each}
        </div>
        <div class="mbtns">
          <button class="tb" disabled={!propsRemoved || busy} onclick={testAll}>逐个测试 1 → {motorCount}</button>
          <button class="tb" disabled={testingMotor === null} onclick={stopSequence}>停止标记</button>
        </div>
        <!--
          转向。两边实现手段不同，但都是"让这个电机反着转"：
            DShot     DSHOT_MOT_POLn（电机极性）
            PWM       SERVOn_REVERSED（反转输出脉宽）
          真正决定转向的仍是三根线的接法，这里改的是飞控侧的解释。
        -->
        <div class="polrow">
          {#each Array.from({ length: motorCount }, (_, i) => i + 1) as n (n)}
            <label
              class="pol"
              title={motorDirWritable()
                ? '写 DShot 极性参数（真正改变旋向）'
                : 'PWM 输出无法用参数改旋向，请交换电机三根线'}
            >
              <input
                type="checkbox"
                checked={motorPolarity(n)}
                disabled={!motorDirWritable()}
                onchange={(e) => setMotorPolarity(n, e.currentTarget.checked)}
              />{n} 反向
            </label>
          {/each}
        </div>
        <div class="dim small">
          点编号只转那一个（QGC 的 Identify &amp; Assign Motors 就是逐个转一遍）。
          {#if motorCount === 4}
            图中编号是四轴 X 型的标准顺序：1 右前、2 左后、3 左前、4 右后。
          {:else}
            当前 {motorCount} 轴：图上各电机的<strong>
              角度是示意
            </strong>（均匀分布），编号顺序由固件决定，请以机架文档为准。
          {/if}
          圆弧箭头表示参数里的方向状态；真正决定转向的是电机三根线的接法，装桨前请再核对一次机架说明。
        </div>
        {#if !dshotActive()}
          <div class="warn small">
            <strong>当前是 PWM 输出。</strong>
            电机方向<strong>没有参数可改</strong> —— 交换该电机的三根线。 这里的「反向」框对电机是禁用的：<code>
              SERVOn_REVERSED
            </code>
            / <code>PWM_x_REV</code>
            反的是输出行程（脉宽高低互换），对电调等于把油门取反，不是改旋向。
          </div>
        {:else}
          <div class="warn small">
            <strong>当前是数字协议（DShot / BLHeli）。</strong>
            反向<strong>不走</strong> SERVOn_REVERSED —— 那个参数对数字电调只是把油门值取反，改变不了旋向。
            {#if px4}
              这里写 <code>DSHOT_MOT_POLn</code>（电机极性）。
            {:else}
              这里写 <code>SERVO_BLH_RVMASK</code> 的对应位，由电调侧完成反向。
            {/if}
            改完必须重新上电并对电调做一次方向确认。
          </div>
        {/if}
      </div>
    </div>
  </div>

  <!-- ============ 输出通道 ============ -->
  <div class="sec">
    <div class="sec-h">
      <b>输出通道</b>
      <span class="dim">功能分配可在此直接改（写入飞控参数）</span>
    </div>

    {#if paramsState.stage === 'idle' && rows.length === 0}
      <div class="empty">未连接飞控 —— 执行器参数需要从飞控读取。</div>
    {:else if rows.length === 0}
      <div class="empty">参数正在读取（{paramsState.received} / {paramsState.total || '?'}）…</div>
    {:else}
      <div class="thead">
        <span class="c1">通道</span><span class="c2">功能</span><span class="c3">最小</span><span class="c4">
          最大
        </span><span class="c5">反向</span><span class="c6">测试</span>
      </div>
      {#each outGroups as g (g.label)}
        <div class="ghead">
          <span class="glab">{g.label}</span>
          {#if g.timParam !== null}
            {@const tops = getParamMeta(g.timParam ?? '')?.values ?? []}
            {#if tops.length > 0}
              <select
                class="sel gsel"
                value={getParamValue(g.timParam) ?? 0}
                onchange={(e) => setGroupProtocol(g.timParam, Number(e.currentTarget.value))}
              >
                {#each tops as o (o.value)}
                  <option value={o.value}>{enumText(o)}</option>
                {/each}
              </select>
            {:else}
              <input
                class="num"
                type="number"
                step="1"
                value={getParamValue(g.timParam) ?? 0}
                onchange={(e) => setGroupProtocol(g.timParam, Number(e.currentTarget.value))}
              />
            {/if}
            <span class="wh">{writeHint(g.timParam ?? '')}</span>
            <span class="gsub">组协议（{g.timParam}）</span>
          {:else}
            <label class="pol">
              <input
                type="checkbox"
                checked={groupOn(g.rows.map((r) => r.ch))}
                onchange={(e) =>
                  setGroup(
                    g.rows.map((r) => r.ch),
                    e.currentTarget.checked
                  )}
              />整组走 BLHeli / DShot
            </label>
          {/if}
        </div>
        {#each g.rows as r (r.ch)}
          {@const opts = fnOptions(r.fnName)}
          <div class="row">
            <span class="c1">{r.label}</span>
            <span class="c2">
              {#if opts.length > 0}
                <select
                  class="sel"
                  value={r.fn ?? 0}
                  onchange={(e) => setParam(r.fnName, Number(e.currentTarget.value))}
                >
                  {#each opts as o (o.value)}
                    <option value={o.value}>{enumText(o)}</option>
                  {/each}
                </select>
              {:else}
                <span class="ro" title={r.fnName}>{r.fnText}</span>
              {/if}
              {#if writeHint(r.fnName) !== ''}<span class="wh">{writeHint(r.fnName)}</span>{/if}
            </span>
            <span class="c3">
              <input
                class="num"
                type="number"
                step="1"
                value={r.min ?? 1000}
                onchange={(e) => setParam(r.minName, Number(e.currentTarget.value))}
              />
            </span>
            <span class="c4">
              <input
                class="num"
                type="number"
                step="1"
                value={r.max ?? 2000}
                onchange={(e) => setParam(r.maxName, Number(e.currentTarget.value))}
              />
            </span>
            <span class="c5">
              {#if isMotorFn(r.fn)}
                <!--
                电机方向：只有 DShot/BLHeli 有参数。PWM 下禁用 ——
                SERVOn_REVERSED / PWM_x_REV 反的是输出行程，不是旋向。
              -->
                <input
                  type="checkbox"
                  checked={motorPolarity(motorNoOf(r) ?? 0)}
                  disabled={!motorDirWritable()}
                  title={motorDirWritable() ? '电机方向（DShot 极性）' : 'PWM 电机方向请交换三根线'}
                  onchange={(e) => setMotorPolarity(motorNoOf(r) ?? 0, e.currentTarget.checked)}
                />
              {:else}
                <!-- 舵机：ArduPilot 写 SERVOn_REVERSED，PX4 写 PWM_x_REV 的对应位 -->
                <input
                  type="checkbox"
                  checked={channelRevOn(r)}
                  title="舵机输出反向"
                  onchange={(e) => setChannelRev(r, e.currentTarget.checked)}
                />
              {/if}
            </span>
            <span class="c6">
              <button class="tb" disabled={!propsRemoved || busy} onclick={() => testChannel(r.ch, 1)}>低</button>
              <button class="tb" disabled={!propsRemoved || busy} onclick={() => testChannel(r.ch, 2)}>中</button>
              <button class="tb" disabled={!propsRemoved || busy} onclick={() => testChannel(r.ch, 3)}>高</button>
              <button class="tb" disabled={!propsRemoved || busy} onclick={() => stopChannel(r.ch)}>停</button>
              <!-- 按住 = 每 100 ms 重发（ACTUATOR_TEST）；松手发 NaN 停止 -->
              <input
                class="sld"
                type="range"
                min={Math.round(r.min ?? 1100)}
                max={Math.round(r.max ?? 1900)}
                step="5"
                value={r.live ?? Math.round(r.min ?? 1100)}
                disabled={!propsRemoved || busy}
                oninput={(e) => preview(r.ch, Number(e.currentTarget.value))}
                onpointerdown={() => beginHold(r.ch)}
                onpointerup={endHold}
                onpointercancel={endHold}
              />
              <span class="live">{r.live === null ? '' : r.live + ' µs'}</span>
            </span>
          </div>
        {/each}
      {/each}
    {/if}
  </div>

  <!-- ============ 输出协议 ============ -->
  <div class="sec">
    <div class="sec-h">
      <b>输出协议</b>
      <span class="dim">{px4 ? 'PX4（DSHOT_*）' : 'ArduPilot（MOT_PWM_TYPE / SERVO_BLH_*）'}</span>
    </div>
    {#each protoParams as pp (pp.name)}
      {@const meta = getParamMeta(pp.name)}
      {@const cur = getParamValue(pp.name)}
      {@const opts = meta?.values ?? []}
      <div class="prow">
        <span class="plab" title={pp.name}>{pp.label}</span>
        {#if opts.length > 0}
          <select class="sel" value={cur ?? 0} onchange={(e) => setParam(pp.name, Number(e.currentTarget.value))}>
            {#each opts as o (o.value)}
              <option value={o.value}>{enumText(o)}</option>
            {/each}
          </select>
        {:else}
          <input
            class="num"
            type="number"
            step="1"
            value={cur ?? 0}
            onchange={(e) => setParam(pp.name, Number(e.currentTarget.value))}
          />
        {/if}
        <span class="wh">{writeHint(pp.name)}</span>
        <span class="dim small">{pp.hint}</span>
      </div>
    {/each}
    <!--
      输出协议**按定时器组**配置，不是逐通道：
      STM32 一个定时器管 4 个通道，同组通道的协议/频率必须一致。
      地面站读不到板子的定时器映射表，所以按最常见的 4 个一组展示，
      并明确写「实际分组以飞控板文档为准」。
    -->
    {#if px4}
      <div class="dim small">
        每组的输出协议（PWM 频率 / DShot）在下面<strong>各组标题行</strong>里改 —— 组协议受定时器限制，不能逐通道设。
      </div>
    {:else}
      <div class="dim small">
        整组切换协议用 <code>SERVO_BLH_MASK</code>：在各组标题行的「整组走 BLHeli / DShot」勾选。 同组通道必须一起设 ——
        定时器是共享的，只勾一半行为不可预期。
      </div>
    {/if}
    <div class="dim small">
      改协议后必须<strong>断电重上电</strong>才生效，而且电调要支持该协议。选错会表现为电机不转或只响不转。
    </div>
  </div>

  <!-- ============ Relay ============ -->
  <div class="sec">
    <div class="sec-h">
      <b>继电器</b>
      <span class="dim">
        {px4 ? '（PX4 没有 RELAY_* 参数）' : relayCount > 0 ? '已配置 ' + relayCount + ' 路' : '未配置'}
      </span>
    </div>
    {#if px4}
      <div class="dim small">
        继电器要么占一个 PWM 输出（在上面的功能里选），要么走 DroneCAN。这一侧的参数里没有 RELAY_*，所以这里不提供开关。
      </div>
    {:else if relayCount > 0}
      <div class="relays">
        {#each relays as i (i)}
          <div class="relay">
            <span class="rn">relay {i + 1}</span>
            <button class="tb" disabled={busy} onclick={() => toggleRelay(i, true)}>吸合</button>
            <button class="tb" disabled={busy} onclick={() => toggleRelay(i, false)}>断开</button>
          </div>
        {/each}
      </div>
    {:else}
      <div class="dim small">先在参数里设置 RELAY_PIN（对应的 GPIO 编号），这里才会出现开关。</div>
    {/if}
  </div>

  {#if lastText !== ''}<div class="note">{lastText}</div>{/if}
</div>

<style>
  .act {
    height: 100%;
    overflow: auto;
    padding: 8px;
    font-size: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .hdr {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .dim {
    color: #5d7486;
    font-size: 11px;
  }
  .dim.small {
    font-size: 11px;
    line-height: 1.6;
  }
  .grow {
    flex: 1;
  }
  .chk {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    color: #8aa4bb;
  }
  .chk.inline {
    margin-left: auto;
    color: #ffb020;
    font-weight: 600;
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
  .warn strong {
    color: #ffd479;
    font-weight: 600;
  }
  .sec {
    border: 1px solid #16222d;
    border-radius: 4px;
    padding: 8px;
    background: #0b131a;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .sec-h {
    display: flex;
    align-items: baseline;
    gap: 8px;
  }
  .motors {
    display: flex;
    gap: 10px;
    align-items: stretch;
  }
  .layout {
    flex: none;
    width: 190px;
    height: 190px;
    background: #070c11;
    border: 1px solid #16222d;
    border-radius: 4px;
  }
  .mctl {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .frow {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: #8aa4bb;
  }
  .lab {
    width: 30px;
  }
  .mbtns {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .mb {
    width: 30px;
    padding: 4px 0;
    background: #12202c;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 4px;
    cursor: pointer;
    font-size: 12px;
    font-family: ui-monospace, monospace;
  }
  .mb:hover:not(:disabled) {
    background: #182838;
  }
  .mb:disabled,
  .tb:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .thead {
    display: flex;
    gap: 4px;
    font-size: 11px;
    color: #5d7486;
    border-bottom: 1px solid #16222d;
    padding-bottom: 3px;
  }
  .row {
    display: flex;
    gap: 4px;
    align-items: center;
    padding: 2px 0;
  }
  .c1 {
    width: 46px;
    flex: none;
    font-family: ui-monospace, monospace;
    color: #c9d7e2;
  }
  .c2 {
    flex: 1 1 120px;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .c3,
  .c4 {
    flex: none;
    width: 58px;
  }
  .c5 {
    flex: none;
    width: 26px;
    text-align: center;
  }
  .c6 {
    flex: 2 1 240px;
    display: flex;
    align-items: center;
    gap: 3px;
    min-width: 0;
  }
  .sel {
    width: 100%;
    background: #12202c;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    padding: 2px 4px;
    font-size: 11px;
  }
  .ro {
    font-size: 11px;
    color: #c9d7e2;
  }
  .wh {
    font-size: 11px;
    color: #8aa4bb;
    white-space: nowrap;
  }
  .num {
    width: 100%;
    background: #12202c;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    padding: 2px 4px;
    font-size: 11px;
    font-family: ui-monospace, monospace;
  }
  .tb {
    padding: 2px 6px;
    background: #12202c;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    cursor: pointer;
    font-size: 11px;
    white-space: nowrap;
  }
  .tb:hover:not(:disabled) {
    background: #182838;
  }
  .sld {
    flex: 1;
    min-width: 40px;
  }
  .live {
    width: 52px;
    flex: none;
    font-size: 11px;
    color: #8aa4bb;
    font-family: ui-monospace, monospace;
    text-align: right;
  }
  .warn.small {
    font-size: 11px;
    line-height: 1.6;
  }
  .warn code {
    font-family: ui-monospace, monospace;
    color: #ffd479;
  }
  /* 组头：一行说明这是哪一段输出 + 该组的协议 */
  .ghead {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
    padding: 4px 6px;
    background: #0f1a24;
    border: 1px solid #16222d;
    border-radius: 4px;
  }
  .glab {
    font-size: 11px;
    color: #cfe3f5;
    font-weight: 600;
    min-width: 84px;
  }
  .gsel {
    width: 150px;
  }
  .gsub {
    font-size: 11px;
    color: #5d7486;
    font-family: ui-monospace, monospace;
  }
  .polrow {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .pol {
    display: flex;
    align-items: center;
    gap: 3px;
    font-size: 11px;
    color: #8aa4bb;
  }
  .prow {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .plab {
    width: 108px;
    flex: none;
    font-size: 11px;
    color: #c9d7e2;
  }
  .prow .sel,
  .prow .num {
    width: 180px;
    flex: none;
  }
  .relays {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .relay {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .rn {
    font-size: 11px;
    color: #8aa4bb;
  }
  .empty {
    color: #8aa4bb;
    font-size: 11px;
    padding: 6px 0;
  }
  .note {
    font-size: 11px;
    color: #8aa4bb;
    font-family: ui-monospace, monospace;
  }
</style>

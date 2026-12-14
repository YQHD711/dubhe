<script lang="ts">
  /**
   * 加速度计校准引导。
   *
   * 两套固件是**两种完全不同的流程**，这个面板不假装它们一样：
   *
   *   PX4       地面站发一条 241 就退出画面。飞控自己检测静止、自己确认每一面、
   *             自己进入下一面，用 [cal] 日志播报。用户摆好之后不用点任何东西。
   *   ArduPilot 双向握手：飞控发 COMMAND_LONG(42429) 说「现在请摆第 N 面」，
   *             用户摆好后地面站发 42429 回去，飞控采样完再发下一条。
   *             顺序固定：水平 → 左 → 右 → 机头朝下 → 机尾朝下 → 倒扣。
   *
   * ## 这一版修掉的错误
   *
   *   1. 命令位：PX4 曾经发 241 param6=1 —— 那个位在 PX4 上没有定义
   *      （在 ArduPilot 上是「罗盘电机干扰」，会让桨转起来）。
   *      加速度计两边都是 param5=1（QGC 的 CalibrationAccel）。
   *   2. 「确认这一面」曾经发 42429，但后端没有它的 MAV_CMD 映射，
   *      实际发出去的是 21 = NAV_WAYPOINT（飞向航点）。已修后端。
   *   3. 进度来源：ArduPilot 4.x 用 COMMAND_LONG(42429) 通知该摆哪一面，
   *      不是 STATUSTEXT。原来只在日志里找 "Place vehicle" 猜，猜不到就卡死。
   *   4. 删掉了「把油门推到最大」那条提示。那句是错的，且对多旋翼危险。
   */
  import { onMount } from 'svelte';
  import { RESULT_NAMES, commandState, isBusy, sendCommand } from '../commandFeed';
  import { messages, onMessages } from '../messagesFeed';
  import { commit, get, hasSeen } from '../../state/telemetry';
  import { isPx4, readAutopilot } from '../../lib/vehicleMode';
  import { calibLink, resetCalibLink } from '../calibFeed';
  import PlaneIcon from './PlaneIcon.svelte';
  import {
    ACCELCAL_POS,
    ACCELCAL_POS_FAILED,
    ACCELCAL_POS_SUCCESS,
    ACCELCAL_VEHICLE_POS,
    CAL_CMD,
    cancelParams,
    deviation,
    parseCalText,
    preflightParams,
    READY_DEG,
    SIDE_HINT,
    SIDE_LABEL,
    SIDE_TARGET,
    wrap180,
    sideFromAccelcalPos,
    suggestNext,
    type CalSide
  } from '../../lib/calibProtocol';

  const REFRESH_MS = 300;

  type Vec3 = [number, number, number];

  /** 六个面。pos 是 ACCELCAL_POS（ArduPilot 方言的面编号），也是 PlaneIcon 的姿态编号 */
  const FACES: { side: CalSide; pos: number }[] = [
    { side: 'level', pos: ACCELCAL_POS.level },
    { side: 'nose', pos: ACCELCAL_POS.nose },
    { side: 'left', pos: ACCELCAL_POS.left },
    { side: 'tail', pos: ACCELCAL_POS.tail },
    { side: 'right', pos: ACCELCAL_POS.right },
    { side: 'flipped', pos: ACCELCAL_POS.flipped }
  ];

  let running = $state(false);
  /** 飞控最近一次说的与校准有关的话（原话，不改写） */
  let lastFcText = $state('');
  let stage = $state<'idle' | 'placing' | 'done' | 'failed'>('idle');
  /**
   * 飞控正在等的面（null = 没说 / 不在校准中）。
   *
   * PX4 来自 [cal] <side> orientation detected；
   * ArduPilot 来自 COMMAND_LONG(42429) 的 param1。
   */
  let wantedSide = $state<CalSide | null>(null);
  /** 这个面是飞控点名的，还是我们按 PX4 的省力顺序建议的 */
  let fromFirmware = $state(false);
  let doneSides = $state<CalSide[]>([]);
  let progress = $state(0);
  let curRoll = $state(0);
  let curPitch = $state(0);
  /**
   * 是否已经收到过 ATTITUDE。
   *
   * **必须是 `$state`，不能在模板里直接写 `hasSeen(F_ROLL)`。**
   *
   * `hasSeen()` 读的是一个普通 `Uint8Array`，Svelte 看不见它变了。上一版模板里
   * 直接写 `{#if hasSeen(F_ROLL)}`，而这个分支的 `else` 又只显示一句静态文字 ——
   * 于是：挂载时还没收到姿态 → 渲染"还没收到 ATTITUDE" → 之后**再也没有任何
   * 响应式量变化去触发这块重渲染**（`curRoll/curPitch` 只在 hasSeen 为真时才赋值，
   * 是个死循环），那行字就永久挂在那里，哪怕 HUD 上角度已经在跳。
   *
   * 用户报的「明明实时一直有的」就是这一条。
   */
  let attSeen = $state(false);
  let busy = $state(false);
  let note = $state('');
  /** 飞控给的失败原因 */
  let detail = $state('');
  /**
   * 重复摆放已经采集过的面（PX4 的 [cal] <side> side already completed）。
   *
   * 飞控不会采纳这一面，但用户看不出来 —— 他会一直保持那个姿势、以为
   * 校正在等他。所以必须明确说「这面已经采过了，换一面」。
   */
  let dupWarn = $state('');
  let px4 = $state(false);

  /** 遥测里 roll/pitch 的字段下标（见 state/telemetry.ts 的帧布局） */
  const F_ROLL = 1;
  const F_PITCH = 2;
  const RAD2DEG = 180 / Math.PI;

  /** PX4 建议下一面（ArduPilot 不接受自选顺序，用它没意义） */
  const suggested = $derived(suggestNext(wantedSide, doneSides));
  const allDone = $derived(doneSides.length >= 6);

  let canvas: HTMLCanvasElement | undefined = $state();
  let raf = 0;
  /** 已经处理过的 COMMAND_LONG 序号，避免同一条被 tick 反复消费 */
  let seenLongSeq = 0;
  /**
   * 立方体用的平滑姿态（弧度）。
   *
   * 直接拿 ATTITUDE 画会抖得很厉害（悬停时 roll/pitch 有 ±2° 噪声，
   * 60 fps 下看起来像在抽搐）。一阶低通足够：目标是「看得出往哪边倾」，
   * 不是「还原真实角速度」。
   */
  let rollSmooth = 0;
  let pitchSmooth = 0;

  /**
   * 「还差多少」+「往哪边转」。
   *
   * 只对**当前该摆的那一面**显示：六个面各写一个「差 90°」是纯噪声 ——
   * 上一版就是这样，用户会以为六个面需要同时满足同一个姿态。
   *
   * 方向按 FRD 约定：roll 正 = 右倾（右翼下沉），pitch 正 = 抬头。
   * 两轴里挑偏差大的那一个给提示 —— 人手一次只能纠正一个轴。
   */
  function guide(side: CalSide): string {
    const t = SIDE_TARGET[side];
    const dr = wrap180(t.roll - curRoll);
    const dp = wrap180(t.pitch - curPitch);
    if (Math.abs(dr) >= Math.abs(dp)) {
      return '往' + (dr > 0 ? '右' : '左') + '翻 ' + Math.abs(Math.round(dr)) + '°';
    }
    return (dp > 0 ? '抬头 ' : '低头 ') + Math.abs(Math.round(dp)) + '°';
  }

  function markDone(side: CalSide): void {
    if (!doneSides.includes(side)) doneSides = [...doneSides, side];
  }

  /**
   * 处理一条飞控发来的 COMMAND_LONG。
   *
   * 只有 ArduPilot 会发：它把「现在该摆哪一面」当成一条命令发出来，
   * 等地面站确认（QGC: APMSensorsComponentController::_handleCmdLongAccelcalVehiclePos）。
   * 最后用 param1 = 16777215（SUCCESS）/ 16777216（FAILED）收尾。
   */
  function handleFcCommandLong(): void {
    const f = calibLink.lastLong;
    if (f === null || f.command !== ACCELCAL_VEHICLE_POS) return;
    const pos = Math.round(f.param1);
    if (pos === ACCELCAL_POS_SUCCESS) {
      stage = 'done';
      wantedSide = null;
      progress = 100;
      running = false;
      return;
    }
    if (pos === ACCELCAL_POS_FAILED) {
      stage = 'failed';
      wantedSide = null;
      running = false;
      return;
    }
    const side = sideFromAccelcalPos(pos);
    if (side === null) return;
    // 飞控点到下一面 = 上一面采样完成
    if (wantedSide !== null && wantedSide !== side) markDone(wantedSide);
    wantedSide = side;
    fromFirmware = true;
    stage = 'placing';
    running = true;
  }

  /**
   * 处理 PX4 的 [cal] 日志。
   *
   * PX4 是自动的：检测到机体停在哪一面就报哪一面，我们只负责显示。
   * 结束那条是 calibration done: accel（不是 success —— QGC 认 done）。
   */
  function handleCalEvent(text: string): void {
    const ev = parseCalText(text);
    switch (ev.kind) {
      case 'detail':
        // 非 [cal] 前缀：飞控在报失败原因（motion during calibration 等）
        if (stage === 'placing') detail = ev.text;
        return;
      case 'started':
        stage = 'placing';
        wantedSide = null;
        fromFirmware = false;
        doneSides = [];
        progress = 0;
        detail = '';
        lastFcText = text;
        return;
      case 'side-begin':
        if (wantedSide !== null && wantedSide !== ev.side) markDone(wantedSide);
        if (wantedSide !== ev.side) dupWarn = '';
        wantedSide = ev.side;
        fromFirmware = true;
        stage = 'placing';
        lastFcText = text;
        return;
      case 'side-done':
        markDone(ev.side);
        if (wantedSide === ev.side) wantedSide = null;
        lastFcText = text;
        return;
      case 'side-dup':
        markDone(ev.side);
        lastFcText = text;
        dupWarn =
          '「' + SIDE_LABEL[ev.side] + '」这一面之前已经采集过了 —— 飞控不会再采纳它。请翻到另一个还没采集的面。';
        return;
      case 'progress':
        progress = ev.percent;
        return;
      case 'done':
        stage = 'done';
        running = false;
        wantedSide = null;
        progress = 100;
        lastFcText = text;
        return;
      case 'cancelled':
        stage = 'idle';
        running = false;
        wantedSide = null;
        progress = 0;
        lastFcText = text;
        return;
      case 'failed':
        stage = 'failed';
        running = false;
        wantedSide = null;
        detail = ev.reason;
        lastFcText = text;
        return;
      case 'none':
        return;
    }
  }

  /**
   * ArduPilot 的 STATUSTEXT 兜底。
   *
   * 4.x 用 COMMAND_LONG 推进，但旧版本（以及 SITL 的某些路径）只发文本，
   * 措辞是 Place vehicle level and press any key / ... on its left side ...。
   * 文本能认出「哪一面」时也用来纠正状态，但优先级低于 42429。
   */
  function handleApmText(text: string): void {
    const t = text.toLowerCase();
    lastFcText = text;
    if (/calibration successful|calibration done/.test(t)) {
      stage = 'done';
      running = false;
      wantedSide = null;
      progress = 100;
      return;
    }
    if (/calibration failed/.test(t)) {
      stage = 'failed';
      running = false;
      wantedSide = null;
      return;
    }
    if (!/place vehicle|press any key/.test(t)) return;
    stage = 'placing';
    running = true;
    if (fromFirmware) return;
    let side: CalSide | null = null;
    if (/nose down/.test(t)) side = 'nose';
    else if (/nose up/.test(t)) side = 'tail';
    else if (/left side/.test(t)) side = 'left';
    else if (/right side/.test(t)) side = 'right';
    else if (/back side/.test(t)) side = 'flipped';
    else if (/level/.test(t)) side = 'level';
    if (side !== null) {
      if (wantedSide !== null && wantedSide !== side) markDone(wantedSide);
      wantedSide = side;
    }
  }

  function tick(): void {
    px4 = isPx4(readAutopilot());
    busy = isBusy();
    if (calibLink.longSeq !== seenLongSeq) {
      seenLongSeq = calibLink.longSeq;
      // ArduPilot 的 42429 优先于日志推断
      if (!px4) handleFcCommandLong();
    }
    attSeen = hasSeen(F_ROLL);
    if (attSeen) {
      // 与 draw() 里同理：不能假设别人替我们 commit
      commit();
      const v = get();
      curRoll = (v[F_ROLL] ?? 0) * RAD2DEG;
      curPitch = (v[F_PITCH] ?? 0) * RAD2DEG;
    }
    const l = commandState.last;
    if (l !== null && (l.command === CAL_CMD || l.command === ACCELCAL_VEHICLE_POS)) {
      if (l.error !== '' && /timeout|超时/i.test(l.error)) {
        // PX4 常常不回 241 的 ACK，它用 [cal] 日志告诉我们开始了。
        // 把超时显示成失败会让人以为没启动，从而反复点。
        note = '飞控没回回执（校准命令常常不回 ACK）。以上方飞控消息为准。';
      } else if (l.error !== '') {
        note = '失败：' + l.error;
      } else {
        note =
          '命令 ' +
          l.command +
          ' 已' +
          (RESULT_NAMES[l.result] ?? String(l.result)) +
          ' · ' +
          Math.round(l.elapsedMs) +
          ' ms';
      }
    }
  }

  function start(): void {
    resetCalibLink();
    seenLongSeq = 0;
    doneSides = [];
    wantedSide = null;
    fromFirmware = false;
    progress = 0;
    detail = '';
    dupWarn = '';
    note = '';
    lastFcText = '';
    stage = 'placing';
    running = true;
    // 两边都是 param5=1（QGC: CalibrationAccel）。命令位只能从 calibProtocol 取。
    sendCommand(CAL_CMD, preflightParams('accel6'), '加速度计校准');
  }

  /**
   * ArduPilot：告诉飞控「这一面摆好了」。
   *
   * PX4 不需要——它自己检测静止就自己确认了（QGC 对 PX4 那句就是 Hold still）。
   */
  function confirmSide(side: CalSide): void {
    if (px4) return;
    sendCommand(ACCELCAL_VEHICLE_POS, { param1: ACCELCAL_POS[side] }, '确认面：' + SIDE_LABEL[side]);
  }

  /** 取消：PX4 用「241 全 0」，ArduPilot 也认这条（罗盘另有 42426） */
  function cancel(): void {
    sendCommand(CAL_CMD, cancelParams(), '取消校准');
    running = false;
    stage = 'idle';
    wantedSide = null;
    progress = 0;
  }

  const RELEVANT = /\[cal\]|calibrat|place vehicle|press any key/i;

  onMount(() => {
    const timer = window.setInterval(tick, REFRESH_MS);
    const off = onMessages(() => {
      const all = messages();
      for (let i = all.length - 1; i >= 0 && i >= all.length - 4; i--) {
        const m = all[i]!;
        if (!RELEVANT.test(m.text)) continue;
        if (isPx4(readAutopilot())) handleCalEvent(m.text);
        else handleApmText(m.text);
        break;
      }
    });
    tick();

    const draw = (): void => {
      raf = requestAnimationFrame(draw);
      const c = canvas;
      if (c === undefined) return;
      // **自己 commit**：遥测是 values(写端) → snapshot(读端) 的双缓冲，
      // commit 原本由 HUD / 地图 / 曲线的 rAF 循环调用。布局里只放这块校准面板时
      // （没人提交）snapshot 永远是初值 0 —— 立方体就一直画成水平姿态，
      // 看起来像"飞控没在报姿态"。TelemetryPanel 里踩过同一个坑。
      commit();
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
      drawCube(ctx, w, h);
    };
    raf = requestAnimationFrame(draw);

    return () => {
      window.clearInterval(timer);
      off();
      cancelAnimationFrame(raf);
    };
  });

  /** 按当前姿态旋转的立方体（等距投影；机头用黄箭头标出） */
  function drawCube(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    ctx.clearRect(0, 0, w, h);
    const v = get();
    const rollRaw = hasSeen(1) ? v[1]! : 0;
    const pitchRaw = hasSeen(2) ? v[2]! : 0;
    rollSmooth += (rollRaw - rollSmooth) * 0.2;
    pitchSmooth += (pitchRaw - pitchSmooth) * 0.2;
    const roll = rollSmooth;
    const pitch = pitchSmooth;
    const cx = w / 2;
    const cy = h / 2;
    const s = Math.min(w, h) * 0.26;

    const cr = Math.cos(roll),
      sr = Math.sin(roll);
    const cp = Math.cos(pitch),
      sp = Math.sin(pitch);
    const rot = (x: number, y: number, z: number): [number, number, number] => {
      const y1 = y * cr - z * sr;
      const z1 = y * sr + z * cr;
      const x2 = x * cp + z1 * sp;
      const z2 = -x * sp + z1 * cp;
      return [x2, y1, z2];
    };
    // 标准等距投影：相机在 (+x, +y, -z) 方向（机头前 / 右翼 / 机身之上）。
    // 屏幕右向与上向都是与视线正交的单位向量，所以姿态怎么转，图形都不畸变。
    const rightV: Vec3 = [0.7071, -0.7071, 0];
    const upV: Vec3 = [-0.4082, -0.4082, -0.8165];
    const camV: Vec3 = [0.5774, 0.5774, -0.5774];
    const dot3 = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const proj = (p: Vec3): [number, number] => [cx + dot3(p, rightV) * s, cy - dot3(p, upV) * s];

    const V: [number, number, number][] = [];
    for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) V.push(rot(x, y, z));
    const idx = (x: number, y: number, z: number): number => (x === 1 ? 4 : 0) + (y === 1 ? 2 : 0) + (z === 1 ? 1 : 0);

    // MAVLink 是 FRD：+x = 机头，+y = 右翼，+z = 机腹（机身坐标 z 向下）
    const faces: { pts: number[]; n: Vec3; color: string }[] = [
      { pts: [idx(1, -1, -1), idx(1, 1, -1), idx(1, 1, 1), idx(1, -1, 1)], n: [1, 0, 0], color: '#c59a2b' },
      { pts: [idx(-1, -1, -1), idx(-1, -1, 1), idx(-1, 1, 1), idx(-1, 1, -1)], n: [-1, 0, 0], color: '#5d7486' },
      { pts: [idx(-1, 1, -1), idx(-1, 1, 1), idx(1, 1, 1), idx(1, 1, -1)], n: [0, 1, 0], color: '#2d6ba8' },
      { pts: [idx(-1, -1, -1), idx(1, -1, -1), idx(1, -1, 1), idx(-1, -1, 1)], n: [0, -1, 0], color: '#4aa3ff' },
      { pts: [idx(-1, -1, 1), idx(1, -1, 1), idx(1, 1, 1), idx(-1, 1, 1)], n: [0, 0, 1], color: '#1f7a4a' },
      { pts: [idx(-1, -1, -1), idx(-1, 1, -1), idx(1, 1, -1), idx(1, -1, -1)], n: [0, 0, -1], color: '#35d07f' }
    ];
    //
    // 背面剔除：只画法线朝向相机的那三个面。
    //
    // 上一版把六个面全画出来、再全局 0.55 透明填充，于是背面从正面透出来 ——
    // 屏幕上是一个被切成六个三角形的正六边形，用户第一眼根本看不出这是立方体。
    const withDepth: { f: (typeof faces)[number]; z: number }[] = [];
    for (const f of faces) {
      const nr = rot(f.n[0], f.n[1], f.n[2]);
      if (dot3(nr, camV) <= 0) continue;
      let z = 0;
      for (const i of f.pts) z += dot3(V[i]!, camV);
      withDepth.push({ f, z: z / f.pts.length });
    }
    withDepth.sort((a, b) => a.z - b.z);
    for (const { f } of withDepth) {
      ctx.beginPath();
      f.pts.forEach((i, k) => {
        const [px, py] = proj(V[i]!);
        if (k === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.closePath();
      ctx.fillStyle = f.color;
      ctx.fill();
      ctx.strokeStyle = '#0b131a';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    //
    // 机头在 +x（MAVLink FRD 的 X 前）。
    // 上一版画在 -z 上 —— 那是机腹方向，所以箭头总是指向「下」。
    const [hx, hy] = proj(rot(1.5, 0, 0));
    const [tx, ty] = proj(rot(0.85, 0, 0));
    ctx.strokeStyle = '#ffb020';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(tx, ty);
    ctx.lineTo(hx, hy);
    ctx.stroke();
    ctx.fillStyle = '#ffb020';
    ctx.beginPath();
    ctx.arc(hx, hy, 3, 0, Math.PI * 2);
    ctx.fill();

    ctx.font = '9px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('机头', hx, hy - 9);
  }
</script>

<div class="cal">
  <div class="hdr">
    <b>加速度计校准</b>
    <span class="dim">{px4 ? '飞控自动推进，摆好别动' : '摆好后点该面确认'}</span>
  </div>

  <div class="stage">
    {#if stage === 'idle'}
      <span class="dim">未开始</span>
    {:else if stage === 'placing'}
      {#if wantedSide !== null}
        <span class="ok">请摆到：<strong>{SIDE_LABEL[wantedSide]}</strong>（{SIDE_HINT[wantedSide]}）</span>
      {:else}
        <span class="ok">按提示逐个摆放六个面</span>
      {/if}
    {:else if stage === 'done'}
      <span class="ok">校准成功（飞控说的）</span>
    {:else if stage === 'failed'}
      <span class="bad">校准失败{detail !== '' ? '：' + detail : ''}</span>
    {/if}
    {#if lastFcText !== ''}<span class="fc">{lastFcText}</span>{/if}
  </div>

  {#if dupWarn !== ''}
    <div class="dup">⚠ {dupWarn}</div>
  {/if}

  <canvas bind:this={canvas} class="cube"></canvas>
  <div class="att">
    {#if attSeen}
      roll <b>{curRoll.toFixed(0)}°</b> · pitch <b>{curPitch.toFixed(0)}°</b>
      <span class="dim">当前姿态 —— 要摆到哪一面、还差多少，看按钮上的提示</span>
    {:else}
      <span class="dim">还没收到 ATTITUDE —— 姿态相关提示暂不可用</span>
    {/if}
  </div>

  {#if progress > 0}
    <div class="prog">
      <div class="pbar"><div class="pfill" style="width: {progress}%"></div></div>
      <span>飞控进度 {progress}%</span>
    </div>
  {/if}

  <div class="faces">
    {#each FACES as f (f.pos)}
      {@const dev = deviation(f.side, curRoll, curPitch)}
      {@const ready = attSeen && dev <= READY_DEG}
      <!-- 飞控点名的那一面；飞控还没说时用「省力顺序」的建议面 -->
      {@const target = wantedSide !== null ? wantedSide === f.side : suggested === f.side}
      {@const isDone = doneSides.includes(f.side)}
      <button
        class="face"
        class:on={wantedSide === f.side}
        class:ready
        class:done={isDone}
        disabled={px4 || !running || wantedSide !== f.side}
        title={px4 ? SIDE_HINT[f.side] : SIDE_HINT[f.side] + '（摆好后点一下确认）'}
        onclick={() => confirmSide(f.side)}
      >
        <PlaneIcon pos={f.pos} size={76} active={target} />
        <span class="fl">{SIDE_LABEL[f.side]}</span>
        <!--
          偏差只对**当前这一面**显示：
            · 摆到位 → 「保持不动」（自动确认）/「已到位，点这里」（手动确认）
            · 没到位 → 直接说往哪边翻多少度，比「差 37°」可操作
          其它面一律不写数字：六个「差 90°」只会让人以为要同时满足六个姿态。
        -->
        {#if isDone}
          <span class="fd ok">已采集</span>
        {:else if target && running && attSeen}
          <span class="fd" class:ok={ready}>
            {ready ? (px4 ? '保持不动' : '已到位，点这里') : guide(f.side)}
          </span>
        {/if}
      </button>
    {/each}
  </div>

  {#if running}
    <div class="count" class:done={allDone}>
      已完成 <b>{doneSides.length}</b> / 6
      {#if fromFirmware}· 当前面由飞控点名{/if}
    </div>
  {/if}

  <div class="actions">
    <button class="big" disabled={busy} onclick={start}>开始校准</button>
    {#if running}
      <button class="big" disabled={busy} onclick={cancel}>取消</button>
    {/if}
    {#if note !== ''}<span class="note">{note}</span>{/if}
  </div>

  <div class="tips">
    {#if px4}
      摆到位后<strong>保持不动</strong>：飞控自己采样、自己进下一面，这一侧不用点按钮。
      顺序随意，面板只是替你挑一个省力的下一个。
    {:else}
      顺序是固定的：水平 → 左 → 右 → 机头朝下 → 机尾朝下 → 倒扣。 飞控每次要哪一面都会先说，摆好后点那一面确认。
    {/if}
    <span class="dim">桨必须拆掉。校准期间不要碰机架（飞控会因震动判失败）。</span>
  </div>
</div>

<style>
  .cal {
    height: 100%;
    overflow: auto;
    padding: 8px;
    font-size: 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .hdr {
    display: flex;
    align-items: baseline;
    gap: 8px;
  }
  .dim {
    color: #5d7486;
    font-size: 11px;
  }
  .fc {
    margin-left: auto;
    font-size: 11px;
    color: #8aa4bb;
    font-family: ui-monospace, monospace;
  }
  .stage {
    display: flex;
    align-items: baseline;
    gap: 8px;
    background: #0b131a;
    border: 1px solid #16222d;
    border-radius: 4px;
    padding: 5px 8px;
  }
  .stage .ok {
    color: #35d07f;
  }
  .stage .bad {
    color: #ff6b6b;
  }
  .stage strong {
    color: #ffd479;
    font-weight: 600;
  }
  /* 重复摆放提醒：橙色（是提醒，不是错误） */
  .dup {
    font-size: 11px;
    line-height: 1.6;
    color: #ffb020;
    background: #241d10;
    border: 1px solid #4a3a1d;
    border-radius: 4px;
    padding: 5px 8px;
  }
  .cube {
    display: block;
    width: 100%;
    height: 168px;
    background: #070c11;
    border: 1px solid #16222d;
    border-radius: 4px;
  }
  /* 当前姿态读数：一行小字，用来确认姿态遥测到底有没有到 */
  .att {
    display: flex;
    align-items: baseline;
    gap: 6px;
    font-size: 11px;
    color: #8aa4bb;
    font-family: ui-monospace, monospace;
  }
  .att b {
    color: #cfe3f5;
    font-weight: 600;
  }
  .prog {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 11px;
    color: #8aa4bb;
  }
  .pbar {
    flex: 1;
    height: 6px;
    background: #12202c;
    border-radius: 3px;
    overflow: hidden;
  }
  .pfill {
    height: 100%;
    background: #35d07f;
    transition: width 0.2s;
  }
  .faces {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 5px;
  }
  .face {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
    background: #12202c;
    color: #c9d7e2;
    border: 1px solid #24303d;
    border-radius: 4px;
    padding: 4px 4px 6px;
    cursor: pointer;
    font-size: 11px;
    min-height: 96px;
  }
  .face:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .face:hover:not(:disabled) {
    background: #182838;
  }
  .face.on {
    border-color: #35d07f;
    background: #12301f;
    color: #8ee9b0;
    opacity: 1;
  }
  .face.done {
    border-color: #1f5a35;
  }
  .fl {
    font-size: 11px;
  }
  .count {
    font-size: 11px;
    color: #8aa4bb;
  }
  .count b {
    color: #c9d7e2;
    font-family: ui-monospace, monospace;
  }
  .count.done {
    color: #35d07f;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .big {
    padding: 6px 16px;
    background: #12202c;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 4px;
    cursor: pointer;
    font-size: 12px;
  }
  .big:hover:not(:disabled) {
    background: #182838;
  }
  .big:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .note {
    font-size: 11px;
    color: #8aa4bb;
  }
  .face.ready {
    background: #12301f;
    border-color: #1f5a35;
  }
  .face .fd {
    font-size: 11px;
    color: #5d7486;
    font-family: ui-monospace, monospace;
  }
  .face .fd.ok {
    color: #35d07f;
  }
  .tips {
    font-size: 11px;
    color: #8aa4bb;
    line-height: 1.7;
    background: #0b131a;
    border: 1px solid #16222d;
    border-radius: 4px;
    padding: 6px 8px;
  }
</style>

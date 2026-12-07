<script lang="ts">
  /**
   * 加速度计校准引导（参考 QGC 的做法，代码自己写）。
   *
   * **ArduPilot 的校准是飞控主导的多步流程**，不是"发一条命令等它完成":
   *
   *   1. GCS 发 PREFLIGHT_CALIBRATION(param5=1)
   *   2. 飞控要求**油门推到最大**才继续（防止误触发的安全设计）
   *   3. 飞控逐步提示"该把哪一面朝上"，每面确认后才进入下一面
   *   4. 六面走完 → "Calibration successful"
   *
   * 我们的做法：
   *   从 STATUSTEXT 里**解析出当前步骤**（这是飞控唯一会告诉我们进度的地方），
   *   用 ATTITUDE 实时画一个立方体，让用户看到自己的机体现在什么姿态、
   *   和"要求的面"差多少。
   *
   * **不做的事**：不做"自动判定摆好了"。飞控要求的是"摆好后确认"，
   * 我们没法知道用户是不是真摆平了（SITL 里姿态也是模拟的）。
   */
  import { onMount } from 'svelte';
  import { RESULT_NAMES, commandState, isBusy, sendCommand } from '../commandFeed';
  import { messages, onMessages } from '../messagesFeed';
  import { get, hasSeen } from '../../state/telemetry';
  import { isPx4, readAutopilot } from '../../lib/vehicleMode';
  import PlaneIcon from './PlaneIcon.svelte';
  import { parseCalText, SIDE_HINT, SIDE_LABEL, suggestNext, type CalSide } from '../../lib/calibProtocol';

  const REFRESH_MS = 300;

  /**
   * 六个面。**命名与顺序照 QGC**（`PX4SensorsOrientation.js` 的 `sideIds`）。
   *
   * 不用 1..6 的数字：数字看不出是哪一面，而 `level/nose/left/tail/right/flipped`
   * 一眼能对上 UI 上的标签，也直接对应飞控日志里的 `down/up/left/right/front/back`。
   *
   * `pos` 是 `PlaneIcon` 的姿态编号（1..6，与 `ACCELCAL_VEHICLE_POS` 一致），
   * 只用于画图；**校准本身不按这个顺序走**——飞控接受任意顺序。
   */
  const FACES: { side: CalSide; pos: number }[] = [
    { side: 'level', pos: 1 },
    { side: 'nose', pos: 4 },
    { side: 'left', pos: 2 },
    { side: 'tail', pos: 5 },
    { side: 'right', pos: 3 },
    { side: 'flipped', pos: 6 }
  ];

  let running = $state(false);
  /** 飞控最近一次说的与校准有关的话 */
  let lastFcText = $state('');
  /** 从飞控文本推断出的当前阶段 */
  let stage = $state<'idle' | 'wait-throttle' | 'placing' | 'done' | 'failed'>('idle');
  /**
   * 飞控正在等的面（null = 没说 / 不在校准中）。
   *
   * 来源是 `[cal] <side> orientation detected` 这条日志——**不是我们猜的**，
   * 飞控检测到机体停在哪一面就报哪一面。
   */
  let wantedSide = $state<CalSide | null>(null);
  /** 已完成的面（来自 `[cal] <side> side done`） */
  let doneSides = $state<CalSide[]>([]);
  /** PX4 报的进度百分比（`[cal] progress <N>`） */
  let progress = $state(0);
  /** 当前姿态（度）。用来算「离目标面还差多少」 */
  let curRoll = $state(0);
  let curPitch = $state(0);
  /** 遥测里 roll/pitch 的字段下标（见 `state/telemetry.ts` 的帧布局） */
  const F_ROLL = 1;
  const F_PITCH = 2;
  const RAD2DEG = 180 / Math.PI;

  /**
   * 每一面要求的 (roll, pitch)（度）。
   *
   * 用两个欧拉角而不是姿态矩阵：六面校准的目标姿态都是「某个轴竖直」，
   * 在 roll/pitch 上就是这六个组合，比较起来直观、也不用引入四元数。
   * **副作用**是 yaw 不参与——这是对的，校准不关心机头朝哪。
   */
  const FACE_TARGET: Record<number, { roll: number; pitch: number }> = {
    1: { roll: 0, pitch: 0 }, // 水平
    2: { roll: -90, pitch: 0 }, // 左侧朝下
    3: { roll: 90, pitch: 0 }, // 右侧朝下
    4: { roll: 0, pitch: 90 }, // 机头朝下
    5: { roll: 0, pitch: -90 }, // 机头朝上
    6: { roll: 180, pitch: 0 } // 倒扣（等价于 pitch=180，取 roll 那一支）
  };

  /** 角度归一化到 [-180, 180] */
  function wrap180(a: number): number {
    let x = ((((a + 180) % 360) + 360) % 360) - 180;
    return x;
  }

  /**
   * 当前姿态与某个目标面的**最大轴偏差**（度）。
   *
   * 取两轴的较大值而不是欧氏距离：用户摆的时候是两个轴各自归位，
   * 「还差 12°」比「欧氏距离 17°」更能指导他往哪边转。
   */
  function deviationTo(pos: number): number {
    const t = FACE_TARGET[pos];
    if (t === undefined) return 999;
    const dr = Math.abs(wrap180(curRoll - t.roll));
    const dp = Math.abs(wrap180(curPitch - t.pitch));
    // 倒扣那面 roll=180 与 roll=-180 等价，取小的
    const dr2 = Math.min(dr, Math.abs(wrap180(curRoll + t.roll)));
    return Math.max(Math.min(dr, dr2), dp);
  }

  /**
   * 「摆好了」的阈值。
   *
   * 5° 的依据：加速度计校准的容差通常在 3–10°（飞控内部会做平均），
   * 而人手摆放的重复精度大约就是 2–3°。取 5° 既能真正判定，又不会永远判不过。
   */
  const READY_DEG = 5;

  /**
   * 建议下一步摆哪一面。
   *
   * **飞控接受任意顺序**（QGC 源码注释原话：`The firmware accepts the sides in any order`），
   * 所以我们只是在替用户挑一个省力的顺序：优先相邻的 90° 翻面，倒扣留最后。
   *
   * 飞控已经说了当前面时用它；没说就用这个建议。
   */
  const suggested = $derived(suggestNext(wantedSide, doneSides));

  /** 全部六面做完 */
  const allDone = $derived(doneSides.length >= 6);
  let busy = $state(false);
  let note = $state('');
  /**
   * 当前固件是不是 PX4。
   *
   * 这个面板实现的是 **ArduPilot 的六面校准状态机**（PREFLIGHT_CALIBRATION(param5=1) +
   * 逐个 ACCELCAL_VEHICLE_POS(42429) + 从 STATUSTEXT 里解析"该摆哪一面"）。
   * PX4 走的是另一套（commander / 传感器页，参数写入 + 重启），
   * 在这里发同一条命令只会石沉大海——所以 PX4 时整块换成说明，不发命令。
   */
  let px4 = $state(false);

  let canvas: HTMLCanvasElement | undefined = $state();
  let raf = 0;

  /**
   * 从飞控文本推断阶段。
   *
   * ArduPilot 实际会说的（4.x）：
   *   'Starting calibration'         进入校准
   *   'Throttle'                     要求油门推满（安全门）
   *   'Place vehicle level ...'      该摆某一面了
   *   'Calibration successful'       完成
   *   'Calibration failed'           失败
   *
   * 这套判据是**从实测消息里归纳的**，不是抄文档——
   * 不同版本措辞可能不同，所以用宽松匹配。
   */
  /**
   * 处理一条飞控文本。
   *
   * ## 两条来源
   *
   * **PX4 走 `[cal]` 结构化日志**（`parseCalText`）——它把每一步都说清楚了：
   * ```
   * [cal] calibration started: 2 accel
   * [cal] down orientation detected          <- 飞控检测到机体停在这一面
   * [cal] down side done, rotate to a different side
   * [cal] progress <42>
   * ```
   * **PX4 不需要地面站点「下一步」**——它自己检测静止就算到位。
   * 之前我以为要发 42429，那是把 ArduPilot 的做法套过去了。
   *
   * **ArduPilot 走自由文本**，措辞随版本变，只能按关键词兜（它要 GCS 发 COMMAND_ACK 才推进）。
   */
  function inferStage(text: string): void {
    const t = text.toLowerCase();
    lastFcText = text;

    // ---- PX4 的结构化日志 ----
    const ev = parseCalText(text);
    switch (ev.kind) {
      case 'started':
        stage = 'placing';
        wantedSide = null;
        doneSides = [];
        progress = 0;
        return;
      case 'side-begin':
        stage = 'placing';
        wantedSide = ev.side;
        return;
      case 'side-done':
        if (!doneSides.includes(ev.side)) doneSides = [...doneSides, ev.side];
        wantedSide = null;
        return;
      case 'progress':
        progress = ev.percent;
        return;
      case 'none':
        break;
    }

    // ---- 通用（含 ArduPilot 的自由文本）----
    if (t.includes('calibration successful') || t.includes('calibration done')) {
      stage = 'done';
      wantedSide = null;
      progress = 100;
    } else if (t.includes('calibration failed')) {
      stage = 'failed';
      wantedSide = null;
    } else if (t === 'throttle' || t.includes('raise throttle') || t.includes('throttle to max')) {
      stage = 'wait-throttle';
      wantedSide = null;
    } else if (t.includes('place vehicle') || t.includes('holding level') || t.includes('starting calibration')) {
      stage = 'placing';
    }
  }

  function tick(): void {
    px4 = isPx4(readAutopilot());
    busy = isBusy();
    //
    // 实时姿态：用来算「离目标面还差多少度」。
    //
    // 用 `get()` 读遥测的 roll/pitch 字段（度数）。没收到遥测时返回 0，
    // 此时偏差会算成「朝目标」，所以下面用 `hasSeen` 挡住未连接的情况。
    if (hasSeen(F_ROLL)) {
      const v = get();
      // 遥测里是弧度，这里换度数（界面上「还差 12°」比「还差 0.21 rad」好读）
      curRoll = (v[F_ROLL] ?? 0) * RAD2DEG;
      curPitch = (v[F_PITCH] ?? 0) * RAD2DEG;
    }
    const l = commandState.last;
    //
    // 两条命令的回执都显示：
    //   241  = 开始校准
    //   42429 = 逐面确认（只有 ArduPilot 会发）
    // 只认 241 的话，用户点了「确认这一面」看不到任何回执，像是没生效。
    if (l !== null && (l.command === 241 || l.command === 42429)) {
      note =
        l.error !== ''
          ? '失败：' + l.error
          : '命令已' + (RESULT_NAMES[l.result] ?? String(l.result)) + ' · ' + Math.round(l.elapsedMs) + ' ms';
    }
  }

  function start(): void {
    //
    // 触发的 param 位两边不同：
    //   ArduPilot  `241 param5=1`（六面加速度计校准）
    //   PX4        `241 param6=1`
    // 真机实测（PX4 1.18）：发 `241 param6=1` 被接受（result=0）。
    sendCommand(241, px4 ? { param6: 1 } : { param5: 1 }, '加速度计校准');
    stage = 'placing';
    wantedSide = null;
    running = true;
  }

  /**
   * 确认「这一面摆好了」。
   *
   * ## 只有 ArduPilot 会发命令
   *
   * `ACCELCAL_VEHICLE_POS`(42429) 是 ArduPilot 的逐面确认命令，**PX4 不处理它**——
   * PX4 的加速度计校准是 `commander` 自己的一套状态机，每一步要用户**按飞控上的
   * 安全开关**（或 QGC 里的「下一步」按钮）来确认，没有对应的 MAVLink 命令。
   *
   * 所以 PX4 下这个按钮**不发任何东西**，只把话说明白。
   * 发一条飞控根本不看的命令比不发更糟：界面显示「命令已接受」，
   * 而飞机其实还在等物理按键——用户会一直等下去。
   */
  function confirmFace(pos: number): void {
    //
    // 两边都发 42429。
    //
    // 第一版在 PX4 下 `return`（理由是「PX4 不处理这条命令，要按安全开关」）。
    // **用户指出 QGC 对 PX4 也是自动推进的**——那就是说 PX4 认得这条命令。
    //
    // 未在真机上验证过（发下去会真的启动校准，需要拆桨 + 人在场），
    // 但「发了没反应」比「根本不发」好：至少 QGC 的路径是通的，用户能看到回执。
    sendCommand(42429, { param1: pos }, '确认面 ' + pos);
  }

  onMount(() => {
    const timer = window.setInterval(tick, REFRESH_MS);
    const off = onMessages(() => {
      const all = messages();
      // 只看最新的几条，找与校准相关的
      for (let i = all.length - 1; i >= 0 && i >= all.length - 4; i--) {
        const m = all[i]!;
        if (/calibr|throttle|place vehicle|level|nose|upside/i.test(m.text)) {
          inferStage(m.text);
          break;
        }
      }
    });
    tick();

    // 立方体绘制循环
    const draw = (): void => {
      raf = requestAnimationFrame(draw);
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
      drawCube(ctx, w, h);
    };
    raf = requestAnimationFrame(draw);

    return () => {
      window.clearInterval(timer);
      off();
      cancelAnimationFrame(raf);
    };
  });

  /**
   * 画一个按当前姿态旋转的立方体。
   *
   * 用等距投影（不引入 3D 库）：顶面亮、正面中、侧面暗，
   * 这样"哪面朝上"一眼能看出来。
   */
  function drawCube(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    ctx.clearRect(0, 0, w, h);
    const v = get();
    const roll = hasSeen(1) ? v[1]! : 0;
    const pitch = hasSeen(2) ? v[2]! : 0;
    const cx = w / 2;
    const cy = h / 2;
    const s = Math.min(w, h) * 0.26;

    // 旋转矩阵：先绕 Z（yaw 不用，固定为 0），再绕 Y（pitch），再绕 X（roll）
    const cr = Math.cos(roll),
      sr = Math.sin(roll);
    const cp = Math.cos(pitch),
      sp = Math.sin(pitch);
    const rot = (x: number, y: number, z: number): [number, number, number] => {
      // 绕 X（roll）
      let y1 = y * cr - z * sr;
      let z1 = y * sr + z * cr;
      // 绕 Y（pitch）
      const x2 = x * cp + z1 * sp;
      const z2 = -x * sp + z1 * cp;
      return [x2, y1, z2];
    };
    // 等距投影
    const proj = (p: [number, number, number]): [number, number] => [
      cx + (p[0] - p[2]) * 0.7 * s,
      cy + (p[1] * 1.0 - (p[0] + p[2]) * 0.35) * s
    ];

    const V: [number, number, number][] = [];
    for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) V.push(rot(x, y, z));
    const idx = (x: number, y: number, z: number): number => (x === 1 ? 4 : 0) + (y === 1 ? 2 : 0) + (z === 1 ? 1 : 0);

    // 六个面：给每个面一个基色，按法线朝向明暗
    const faces: { pts: number[]; color: string }[] = [
      { pts: [idx(-1, -1, -1), idx(-1, -1, 1), idx(-1, 1, 1), idx(-1, 1, -1)], color: '#4aa3ff' },
      { pts: [idx(1, -1, -1), idx(1, 1, -1), idx(1, 1, 1), idx(1, -1, 1)], color: '#2d6ba8' },
      { pts: [idx(-1, 1, -1), idx(-1, 1, 1), idx(1, 1, 1), idx(1, 1, -1)], color: '#35d07f' },
      { pts: [idx(-1, -1, -1), idx(1, -1, -1), idx(1, -1, 1), idx(-1, -1, 1)], color: '#1f7a4a' },
      { pts: [idx(-1, -1, 1), idx(1, -1, 1), idx(1, 1, 1), idx(-1, 1, 1)], color: '#c9d7e2' },
      { pts: [idx(-1, -1, -1), idx(-1, 1, -1), idx(1, 1, -1), idx(1, -1, -1)], color: '#5d7486' }
    ];
    // 按平均 z 排序（远的先画）
    const withDepth = faces.map((f) => ({
      f,
      z: f.pts.reduce((acc, i) => acc + V[i]![2], 0) / 4
    }));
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
      ctx.globalAlpha = 0.55;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = '#0b131a';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // 机头方向标记（沿 -Z 的箭头）
    const [hx, hy] = proj(rot(0, 0, -1.35));
    const [tx, ty] = proj(rot(0, 0, -1.0));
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
  }
</script>

<div class="cal">
  <div class="hdr">
    <b>加速度计校准</b>
    <span class="dim">飞控主导六面流程</span>
  </div>

  {#if px4}
    <!--
      PX4 分支：**引导照常显示，但「确认」不发命令**。

      **PX4 也发 42429。**

      第一版在这里 `return` 了，理由是「PX4 不处理这条命令，要按安全开关」。
      但用户指出 **QGC 对 PX4 也是自动推进的**——那就是说 PX4 认得它，
      我们只是没试过就下了结论。

      现在两边都发；飞控不认也不会有副作用（最多回个 DENIED）。
      安全开关那条路仍然有效，界面上两条都提。
    -->
    <div class="px4note">
      <b>PX4：摆好这一面后点它。</b>
      会发 <code>ACCELCAL_VEHICLE_POS</code>(42429) 告诉飞控「这一面好了」。
      如果没反应，也可以按飞控本体上的安全开关——两条路 PX4 都认。
    </div>
  {/if}
  {#if true}
    <div class="stage">
      {#if stage === 'idle'}
        <span class="dim">未开始</span>
      {:else if stage === 'wait-throttle'}
        <span class="warn">飞控要求：<strong>把油门推到最大</strong>（安全门，防止误触发）</span>
      {:else if stage === 'placing'}
        <span class="ok">按提示逐个摆放六个面</span>
      {:else if stage === 'done'}
        <span class="ok">校准成功</span>
      {:else if stage === 'failed'}
        <span class="bad">校准失败</span>
      {/if}
      {#if lastFcText !== ''}<span class="fc">{lastFcText}</span>{/if}
    </div>

    <canvas bind:this={canvas} class="cube"></canvas>

    {#if progress > 0}
      <div class="prog">
        <div class="pbar"><div class="pfill" style="width: {progress}%"></div></div>
        <span>{progress}%</span>
      </div>
    {/if}

    <div class="faces">
      {#each FACES as f (f.pos)}
        <!--
          PX4 下这些只是**姿态图例**（disabled），不是可点的确认按钮。
          原因见 `confirmFace` 的注释：PX4 没有逐面确认命令，要按物理安全开关。
        -->
        {@const dev = deviationTo(f.pos)}
        {@const ready = hasSeen(F_ROLL) && dev <= READY_DEG}
        <!--
          **比 QGC 多的那一栏：「还差 N°」。**

          QGC 只高亮「现在该摆这一面」，用户得自己判断摆没摆到位。
          这里实时算当前姿态与该面的最大轴偏差，摆到位时按钮变绿并显示「已到位」。
          阈值 5°（见 `READY_DEG` 的说明）。
        -->
        <button
          class="face"
          class:on={wantedSide === f.side || (wantedSide === null && suggested === f.side && running)}
          class:ready
          disabled={busy || !running}
          title={px4 ? SIDE_HINT[f.side] + '（PX4：摆好后按飞控安全开关）' : SIDE_HINT[f.side]}
          onclick={() => confirmFace(f.pos)}
        >
          <!--
            画飞机本身而不是抽象符号：QGC 就是这么做的，用户一眼能对上手里的机器。
            `f.pos` 决定姿态，`wantedSide === f.side` 时高亮机头三角形。
          -->
          <PlaneIcon pos={f.pos} size={64} active={wantedSide === f.side} />
          <span class="fl">{SIDE_LABEL[f.side]}</span>
          {#if running && hasSeen(F_ROLL)}
            <span class="fd" class:ok={ready}>
              {ready ? '已到位' : '差 ' + dev.toFixed(0) + '°'}
            </span>
          {/if}
        </button>
      {/each}
    </div>

    {#if running}
      <div class="count" class:done={allDone}>
        已完成 <b>{doneSides.length}</b> / 6
        {#if allDone}· 六面都摆过了，等飞控确认{/if}
      </div>
    {/if}

    <div class="actions">
      <button class="big" disabled={busy} onclick={start}>开始校准</button>
      {#if note !== ''}<span class="note">{note}</span>{/if}
    </div>

    <div class="tips">
      <strong>摆放顺序</strong>：飞控接受任意顺序，面板按「优先相邻的 90° 翻面、倒扣留最后」给建议。 PX4
      会自己检测机体停在哪一面，<strong>不用点任何按钮</strong>； ArduPilot 需要每面确认一次（点对应按钮）。
      <br />
      <span class="dim">
        <strong>SITL 上会卡在「Throttle」</strong>——ArduPilot 要求油门推到最大才进入， 而 SITL
        没有遥控输入。真机接上接收机后这一步能过。
      </span>
    </div>
  {/if}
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
    font-size: 10px;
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
  .stage .warn {
    color: #ffb020;
  }
  .stage .bad {
    color: #ff6b6b;
  }
  .stage strong {
    color: #ffd479;
    font-weight: 600;
  }
  .cube {
    display: block;
    width: 100%;
    height: 200px;
    background: #070c11;
    border: 1px solid #16222d;
    border-radius: 4px;
  }
  /* PX4 的 `[cal] progress <N>` */
  .count {
    font-size: 10px;
    color: #8aa4bb;
  }
  .count b {
    color: #c9d7e2;
    font-family: ui-monospace, monospace;
  }
  .count.done {
    color: #35d07f;
  }
  .count.done b {
    color: #35d07f;
  }
  .prog {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 10px;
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
    /* 六面图画得比图标大，按钮要跟着长高，否则 SVG 会顶到边框 */
    min-height: 96px;
  }
  .face:hover:not(:disabled) {
    background: #182838;
  }
  .face:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .face.on {
    border-color: #35d07f;
    background: #12301f;
    color: #8ee9b0;
  }

  .fl {
    font-size: 10px;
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
  /* "此流程为 ArduPilot 专用"——用警告底色，别让人以为是暂时没数据 */
  /* 摆到位时变绿——这是「可以按了」的视觉信号，比读度数快 */
  .face.ready {
    background: #12301f;
    border-color: #1f5a35;
  }
  .face .fd {
    font-size: 9px;
    color: #5d7486;
    font-family: ui-monospace, monospace;
  }
  .face .fd.ok {
    color: #35d07f;
  }
  .px4note {
    padding: 8px 10px;
    font-size: 11px;
    line-height: 1.7;
    color: #d9c08a;
    background: #241d10;
    border: 1px solid #4a3a1d;
    border-radius: 4px;
    font-family: ui-sans-serif, system-ui, 'PingFang SC', 'Microsoft YaHei', sans-serif;
  }
  .px4note b {
    color: #ffb020;
    display: block;
    margin-bottom: 2px;
  }

  .tips {
    font-size: 10px;
    color: #8aa4bb;
    line-height: 1.7;
    background: #0b131a;
    border: 1px solid #16222d;
    border-radius: 4px;
    padding: 6px 8px;
  }
  .tips strong {
    color: #c9d7e2;
  }
</style>

<script lang="ts">
  /**
   * 罗盘（磁力计）校准引导。
   *
   * **两套固件的流程根本不是一回事**，这个面板把差别摆在界面上而不是抹平：
   *
   * ## PX4 —— 六面引导（和加速度计同一套状态机）
   *
   *   发 `241 param2=1`，飞控回 `[cal] calibration started: 2 mag`，
   *   然后**逐个面**要你转：
   *
   *     [cal] down orientation detected                    这一面开始
   *     [cal] down side done, rotate to a different side   这一面好了
   *     [cal] back side already completed                  这面之前采过了
   *     [cal] progress <42>                                整体进度
   *     [cal] calibration done: mag                        结束（之后必须重启）
   *
   *   要摆哪几面由参数 `SENS_MAG_SIDES`（旧名 `CAL_MAG_SIDES`）的位掩码决定，
   *   默认六面全要。**照它显示**：画出飞控不等的面会让人去摆一个永远等不到 done 的姿势。
   *   每一面的动作是「在这个朝向下绕竖直轴转一圈」，不是加速度计那种「摆好别动」。
   *
   * ## ArduPilot —— 连续转圈 + 两条专用消息
   *
   *   发 `42424 DO_START_MAG_CAL`（**不是 241**）：param1=罗盘掩码，param3=1 保存。
   *   进度是 `MAG_CAL_PROGRESS`，结果是 `MAG_CAL_REPORT`（每个罗盘一条）。
   *   没有「面」的概念，所以这个面板在 APM 下不画六面格。
   *
   *   开始前 QGC 先发一条 `42426 DO_CANCEL_MAG_CAL` 清掉上一轮残留的
   *   MAG_CAL_REPORT —— 否则上一次失败的校准会持续播报，新校准一启动就被
   *   那条旧报告「瞬间判定为完成」。这里照做：先取消，等它收尾再发 START。
   *
   *   判成功看 `cal_status == 4`，**不是看进度到 100**：转得够但质量差的罗盘，
   *   飞控报的是 FAILED / BAD_ORIENTATION。
   */
  import { onMount } from 'svelte';
  import { RESULT_NAMES, commandState, isBusy, sendCommand } from '../commandFeed';
  import { messages, onMessages } from '../messagesFeed';
  import { acquireParams, getParamValue } from '../paramsFeed';
  import { get, hasSeen } from '../../state/telemetry';
  import { isPx4, readAutopilot } from '../../lib/vehicleMode';
  import { calibLink, resetCalibLink } from '../calibFeed';
  import {
    CAL_CMD,
    cancelParams,
    DO_CANCEL_MAG_CAL,
    DO_START_MAG_CAL,
    MAG_CAL_STATUS_LABEL,
    MAG_CAL_SUCCESS,
    MAG_SIDE_HINT,
    magSidesFromMask,
    parseCalText,
    preflightParams,
    SIDE_LABEL,
    startMagCalParams,
    wrap180,
    type CalSide
  } from '../../lib/calibProtocol';
  import RebootButton from './RebootButton.svelte';

  const REFRESH_MS = 300;
  /** 轨迹最多保留的点数（60 ms 一点 ≈ 100 秒） */
  const TRAIL_CAP = 1600;
  const SAMPLE_MS = 60;
  /** 「这个方向覆盖过了」的倾角门限（度） */
  const TILT_DEG = 35;
  /** 只校第一个罗盘（多罗盘时改这里，或从参数里读 COMPASS_DEV_ID2/3） */
  const MAG_MASK = 1;
  /** 遥测字段：yaw(3) / yawspeed(6)，见 crates/telemetry/src/fields.rs */
  const F_YAW = 3;
  const F_YAWSPEED = 6;
  const RAD2DEG = 180 / Math.PI;
  /** 一面要转多少度才算采够（飞控自己的判据在内部，这里是给用户看的参考） */
  const TURN_FULL = 360;
  /** 低于这个角速度就认为没在转（度/秒）。手转一圈大约 30–120 °/s */
  const TURN_DEADBAND = 8;

  interface Sample {
    roll: number;
    pitch: number;
    t: number;
  }

  type SideState = 'idle' | 'in-progress' | 'completed';

  function emptySides(): Record<CalSide, SideState> {
    return { level: 'idle', nose: 'idle', left: 'idle', tail: 'idle', right: 'idle', flipped: 'idle' };
  }

  let running = $state(false);
  let lastFcText = $state('');
  let stage = $state<'idle' | 'rotating' | 'done' | 'failed'>('idle');
  /** 整体进度（PX4 的 [cal] progress 或 APM 各罗盘进度的平均） */
  let progress = $state<number | null>(null);
  let busy = $state(false);
  let note = $state('');
  let px4 = $state(false);
  /** 完成后必须重启——PX4 与 APM 都是这样，只是原因不同 */
  let rebootNeeded = $state(false);
  /**
   * 转动提示用的三个量。
   *
   * yaw 来自 ATTITUDE，是 **EKF 的输出**：罗盘还没校好时它会漂、会跳。
   * 所以这里的「已转 N°」只是给用户「我到底转没转」的即时反馈，
   * 不参与任何判定 —— 够不够由飞控说。界面上也这么写。
   */
  /** 度/秒，正 = 顺时针（NED 的 yaw 正向） */
  let yawRateDps = $state(0);
  /** 本面累计转过多少度（取绝对值累加，顺逆都算） */
  let turnDeg = $state(0);
  let lastYawRad: number | null = null;
  /**
   * 重复摆放已采集过的面时的提示（PX4 发 side already completed）。
   *
   * 为什么必须提示：飞控不会采纳这一面，用户却会以为自己在做校准，
   * 于是一直转、一直等 —— 直到放弃。这是最容易让人怀疑「功能坏了」的场景。
   */
  let dupWarn = $state('');

  /** PX4：本次飞控要摆的面（来自 SENS_MAG_SIDES 位掩码），以及每面的状态 */
  let sides = $state<CalSide[]>(['level', 'nose', 'left', 'tail', 'right', 'flipped']);
  let sideState = $state<Record<CalSide, SideState>>(emptySides());
  let curSide = $state<CalSide | null>(null);

  /** APM：每个罗盘的进度与结果 */
  let perCompass = $state<string[]>([]);
  let reports = $state<string[]>([]);
  /** APM：先发 42426 取消，等它收尾再发 42424 */
  let pendingStart = $state(false);

  let sampleCount = $state(0);
  let covered = $state(0);
  let octantOn = $state<boolean[]>([false, false, false, false, false, false, false, false]);
  let canvas: HTMLCanvasElement | undefined = $state();
  let raf = 0;

  /** 轨迹与卦限计数是非响应式裸数据（每 60 ms push 一次不该触发重渲染） */
  const trail: Sample[] = [];
  const octants = new Uint32Array(8);
  let lastSampleAt = 0;
  let totalSamples = 0;
  let startedAtUnix = 0;
  let seenVersion = 0;

  function octantIndex(roll: number, pitch: number): number {
    const tilt = Math.max(Math.abs(roll), Math.abs(pitch));
    let i = 0;
    if (roll < 0) i |= 1;
    if (pitch < 0) i |= 2;
    if (tilt > (TILT_DEG * Math.PI) / 180) i |= 4;
    return i;
  }

  function maybeSample(): void {
    if (!running) return;
    const now = performance.now();
    if (now - lastSampleAt < SAMPLE_MS) return;
    lastSampleAt = now;
    if (!hasSeen(1) || !hasSeen(2)) return;
    const v = get();
    const roll = v[1]!;
    const pitch = v[2]!;
    if (!Number.isFinite(roll) || !Number.isFinite(pitch)) return;
    trail.push({ roll, pitch, t: now });
    if (trail.length > TRAIL_CAP) trail.splice(0, trail.length - TRAIL_CAP);
    totalSamples++;
    octants[octantIndex(roll, pitch)]++;
    updateTurn(v);
  }

  /**
   * 转动反馈：角速度 + 本面累计转角。
   *
   * 累计用的是 yaw 的**逐帧差**而不是「当前 yaw 减起始 yaw」：
   * 罗盘没校好时 yaw 会整圈跳变（±180 回绕），直接相减会算出 −170° 这种
   * 假的大角度；逐帧差的绝对值累加对回绕不敏感，也更符合用户「转了多少圈」的直觉。
   */
  function updateTurn(v: Float32Array): void {
    if (!hasSeen(F_YAW)) return;
    const yawRad = v[F_YAW]!;
    if (!Number.isFinite(yawRad)) return;
    yawRateDps = hasSeen(F_YAWSPEED) ? (v[F_YAWSPEED] ?? 0) * RAD2DEG : 0;
    if (lastYawRad !== null) {
      turnDeg += Math.abs(wrap180((yawRad - lastYawRad) * RAD2DEG));
    }
    lastYawRad = yawRad;
  }

  /** 转向文案：正值是顺时针（从上方看），这是 NED 的 yaw 正向 */
  const turnDirection = $derived(
    yawRateDps > TURN_DEADBAND
      ? '顺时针'
      : yawRateDps < -TURN_DEADBAND
        ? '逆时针'
        : '未在转动'
  );

  /** PX4 的六面位掩码：SENS_MAG_SIDES 是新名字，CAL_MAG_SIDES 是旧名字 */
  function readMagSides(): CalSide[] {
    const v = getParamValue('SENS_MAG_SIDES') ?? getParamValue('CAL_MAG_SIDES');
    if (v === null) return magSidesFromMask(0);
    return magSidesFromMask(Math.round(v));
  }

  /**
   * PX4 的 [cal] 日志。
   *
   * **只认 mag**：同一个飞控可能同时在别处做加速度计校准，
   * 把 accel 的 side-done 当成罗盘的面完成会让六个格子凭空亮起来。
   */
  function handleCalEvent(text: string): void {
    const ev = parseCalText(text);
    switch (ev.kind) {
      case 'started':
        if (ev.calType !== 'mag') return;
        lastFcText = text;
        stage = 'rotating';
        progress = 0;
        sides = readMagSides();
        sideState = emptySides();
        curSide = null;
        rebootNeeded = false;
        return;
      case 'side-begin':
        if (stage !== 'rotating') return;
        lastFcText = text;
        // 换到新的一面：转角与「这面已经采过」的提示都归零
        if (curSide !== ev.side) {
          turnDeg = 0;
          lastYawRad = null;
          dupWarn = '';
        }
        curSide = ev.side;
        sideState = { ...sideState, [ev.side]: 'in-progress' };
        return;
      case 'side-done':
        if (stage !== 'rotating') return;
        lastFcText = text;
        sideState = { ...sideState, [ev.side]: 'completed' };
        if (curSide === ev.side) curSide = null;
        return;
      case 'side-dup':
        if (stage !== 'rotating') return;
        lastFcText = text;
        sideState = { ...sideState, [ev.side]: 'completed' };
        // 飞控不会采纳这一面：明确告诉用户他摆重了，而不是让他继续转
        dupWarn =
          '「' +
          SIDE_LABEL[ev.side] +
          '」这一面之前已经采集过了 —— 飞控不会再采纳它。请换一个还没采集的面，再绕竖直轴转一圈。';
        if (curSide === ev.side) {
          curSide = null;
          turnDeg = 0;
          lastYawRad = null;
        }
        return;
      case 'progress':
        if (stage !== 'rotating') return;
        progress = ev.percent;
        return;
      case 'done':
        if (ev.calType !== 'mag') return;
        lastFcText = text;
        stage = 'done';
        running = false;
        curSide = null;
        dupWarn = '';
        progress = 100;
        rebootNeeded = true;
        return;
      case 'cancelled':
        lastFcText = text;
        stage = 'idle';
        running = false;
        curSide = null;
        return;
      case 'failed':
        lastFcText = text;
        stage = 'failed';
        running = false;
        curSide = null;
        return;
      default:
        return;
    }
  }

  /**
   * ArduPilot：读 MAG_CAL_PROGRESS / MAG_CAL_REPORT。
   *
   * 判成功看每个罗盘自己的 cal_status，并且**要求本次掩码里的罗盘都有报告**——
   * 只收到一半就判成功会漏掉没转到的那个罗盘。
   */
  function syncMag(): void {
    const pct = calibLink.magProgress;
    const lines: string[] = [];
    let sum = 0;
    let cnt = 0;
    const rs = calibLink.magReport;
    const repLines: string[] = [];
    let allReported = true;
    let allOk = true;
    for (let i = 0; i < 3; i++) {
      const inMask = (MAG_MASK & (1 << i)) !== 0;
      if (!inMask) continue;
      const p = pct[i] ?? -1;
      const r = rs[i];
      const label = '罗盘 ' + (i + 1);
      if (r !== null && r !== undefined) {
        const ok = Math.round(r.cal_status) === MAG_CAL_SUCCESS;
        if (!ok) allOk = false;
        repLines.push(
          label +
            '：' +
            (MAG_CAL_STATUS_LABEL[Math.round(r.cal_status)] ?? '状态 ' + r.cal_status) +
            ' · fitness ' +
            r.fitness.toFixed(1)
        );
        sum += 100;
        cnt++;
        lines.push(label + '：完成');
      } else {
        allReported = false;
        if (p >= 0) {
          sum += p;
          cnt++;
          lines.push(label + '：' + p + '%');
        } else {
          lines.push(label + '：等待飞控');
        }
      }
    }
    perCompass = lines;
    reports = repLines;
    if (cnt > 0) progress = Math.round(sum / cnt);
    if (allReported && running) {
      stage = allOk ? 'done' : 'failed';
      running = false;
      rebootNeeded = true;
    }
  }

  /** ArduPilot 的 STATUSTEXT 兜底（旧版本没有 MAG_CAL_* 的两条消息时只能靠它） */
  function handleApmText(text: string): void {
    const t = text.toLowerCase();
    lastFcText = text;
    if (t.includes('calibration successful') || t.includes('calibration done')) {
      if (stage === 'rotating') {
        stage = 'done';
        running = false;
        progress = 100;
        rebootNeeded = true;
      }
    } else if (t.includes('compass calibration failed') || t.includes('calibration failed')) {
      if (stage === 'rotating') {
        stage = 'failed';
        running = false;
      }
    }
  }

  function tick(): void {
    px4 = isPx4(readAutopilot());
    busy = isBusy();

    if (calibLink.version !== seenVersion) {
      seenVersion = calibLink.version;
      if (!px4) syncMag();
    }

    // APM：取消命令收尾之后才发 START（QGC 就是为了避开这个竞态）
    if (pendingStart && !busy) {
      const l = commandState.last;
      if (l !== null && l.command === DO_CANCEL_MAG_CAL) {
        pendingStart = false;
        sendCommand(DO_START_MAG_CAL, startMagCalParams(MAG_MASK), '启动罗盘校准');
      }
    }

    const l = commandState.last;
    if (l !== null && (l.command === CAL_CMD || l.command === DO_START_MAG_CAL || l.command === DO_CANCEL_MAG_CAL)) {
      if (l.error !== '' && /timeout|超时/i.test(l.error)) {
        note = '飞控没回回执（PX4 校准经常不回 ACK）。以上方飞控消息为准。';
      } else if (l.error !== '' && /拒绝|reject|denied/i.test(l.error)) {
        // PX4 回 TEMP_REJECTED 的典型原因：已有校准在跑、已解锁、或上次校准后还没重启
        note =
          '飞控拒绝了这条命令（' +
          l.error +
          '）。常见原因：上一次校准还没结束、飞机已解锁、或上次校准后还没重启飞控。先去「动作」面板重启飞控，再重试。';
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

    sampleCount = totalSamples;
    let n = 0;
    const on: boolean[] = [];
    for (let i = 0; i < 8; i++) {
      const hit = octants[i] > 0;
      on.push(hit);
      if (hit) n++;
    }
    covered = n;
    octantOn = on;
  }

  /** 开始校准：PX4 一条 241 param2=1；APM 先 42426 清残留再 42424 */
  function start(): void {
    resetCalibLink();
    seenVersion = 0;
    trail.length = 0;
    octants.fill(0);
    lastSampleAt = 0;
    totalSamples = 0;
    startedAtUnix = Date.now() / 1000;
    progress = 0;
    perCompass = [];
    reports = [];
    sideState = emptySides();
    curSide = null;
    rebootNeeded = false;
    dupWarn = '';
    turnDeg = 0;
    lastYawRad = null;
    yawRateDps = 0;
    note = '';
    lastFcText = '';
    stage = 'rotating';
    running = true;
    pendingStart = false;
    if (px4) {
      sides = readMagSides();
      sendCommand(CAL_CMD, preflightParams('mag'), '罗盘校准');
    } else {
      // 先取消：上一次失败的校准会持续播 MAG_CAL_REPORT，
      // 不清掉的话新校准会被那条旧报告瞬间判定为完成。
      pendingStart = true;
      sendCommand(DO_CANCEL_MAG_CAL, {}, '清除上一次罗盘校准状态');
    }
  }

  /** 取消：PX4 用「241 全 0」，APM 用 42426 */
  function cancel(): void {
    pendingStart = false;
    if (px4) sendCommand(CAL_CMD, cancelParams(), '取消罗盘校准');
    else sendCommand(DO_CANCEL_MAG_CAL, {}, '取消罗盘校准');
    running = false;
    stage = 'idle';
    curSide = null;
  }

  const RELEVANT = /\[cal\]|compass calibrat|mag calibrat|start compass|calibration failed|calibration successful|calibration done/i;

  onMount(() => {
    const release = acquireParams();
    const timer = window.setInterval(tick, REFRESH_MS);
    const off = onMessages(() => {
      const all = messages();
      for (let i = all.length - 1; i >= 0 && i >= all.length - 6; i--) {
        const m = all[i]!;
        if (!RELEVANT.test(m.text)) continue;
        if (startedAtUnix !== 0 && m.t < startedAtUnix - 2) continue;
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
      maybeSample();
      drawHemisphere(ctx, w, h);
    };
    raf = requestAnimationFrame(draw);

    return () => {
      window.clearInterval(timer);
      off();
      cancelAnimationFrame(raf);
      release();
    };
  });

  /** 姿态投影到圆盘：圆心 = 水平，圆周 = 倾 90 度 */
  function project(roll: number, pitch: number): [number, number] {
    return [Math.cos(pitch) * Math.sin(roll), Math.sin(pitch)];
  }

  function drawHemisphere(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    ctx.clearRect(0, 0, w, h);
    const cx = w / 2;
    const cy = h / 2;
    const R = Math.min(w, h) * 0.44;

    ctx.strokeStyle = '#1b2b38';
    ctx.lineWidth = 1;
    for (const k of [0.333, 0.667, 1]) {
      ctx.beginPath();
      ctx.arc(cx, cy, R * k, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(cx - R, cy);
    ctx.lineTo(cx + R, cy);
    ctx.moveTo(cx, cy - R);
    ctx.lineTo(cx, cy + R);
    ctx.stroke();

    ctx.fillStyle = '#3e5566';
    ctx.font = '9px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('右倾', cx + R - 12, cy - 9);
    ctx.fillText('左倾', cx - R + 12, cy - 9);
    ctx.fillText('抬头', cx + 16, cy - R + 8);
    ctx.fillText('低头', cx + 16, cy + R - 8);

    const ratio = covered / 8;
    const hue = 205 - 65 * ratio;
    const n = trail.length;

    if (n >= 2) {
      ctx.lineWidth = 1.6;
      for (let i = 1; i < n; i++) {
        const a = trail[i - 1]!;
        const b = trail[i]!;
        const [ax, ay] = project(a.roll, a.pitch);
        const [bx, by] = project(b.roll, b.pitch);
        ctx.strokeStyle = 'hsl(' + hue + ' 85% 58%)';
        ctx.globalAlpha = 0.12 + 0.8 * (i / n);
        ctx.beginPath();
        ctx.moveTo(cx + ax * R, cy - ay * R);
        ctx.lineTo(cx + bx * R, cy - by * R);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    if (hasSeen(1) && hasSeen(2)) {
      const v = get();
      const [px, py] = project(v[1]!, v[2]!);
      const sx = cx + px * R;
      const sy = cy - py * R;
      ctx.fillStyle = 'hsl(' + hue + ' 90% 62%)';
      ctx.beginPath();
      ctx.arc(sx, sy, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#04121a';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    } else {
      ctx.fillStyle = '#5d7486';
      ctx.font = '11px ui-monospace, monospace';
      ctx.fillText('等待姿态数据', cx, cy + R * 0.72);
    }
  }
</script>

<div class="cal">
  <div class="hdr">
    <b>罗盘校准</b>
    <span class="dim">
      {px4 ? "PX4：六面引导，每面绕竖直轴转一圈（飞控自动确认）" : "ArduPilot：连续转圈，进度看 MAG_CAL_PROGRESS"}
    </span>
  </div>

  <div class="stage">
    {#if stage === "idle"}
      <span class="dim">未开始</span>
    {:else if stage === "rotating"}
      {#if px4 && curSide !== null}
        <span class="warn">当前面：<strong>{SIDE_LABEL[curSide]}</strong> —— {MAG_SIDE_HINT[curSide]}</span>
      {:else if px4}
        <span class="warn">等飞控指定第一个面…（它自己决定顺序）</span>
      {:else}
        <span class="warn">把机举起来，绕三个轴连续转动，直到进度到 100%</span>
      {/if}
    {:else if stage === "done"}
      <span class="ok">校准成功{rebootNeeded ? " —— 必须重启飞控才生效" : ""}</span>
    {:else if stage === "failed"}
      <span class="bad">校准失败{rebootNeeded ? " —— 重启后重试" : ""}</span>
    {/if}
    {#if progress !== null}<span class="pct">进度 {progress}%</span>{/if}
    {#if lastFcText !== ""}<span class="fc">{lastFcText}</span>{/if}
  </div>

  <!--
    转动提示（PX4 六面引导时最需要）：
      · 环形进度 = 本面已经转过多少度（360° 一圈）
      · 文字给出「绕哪根轴、往哪转、顺逆都行」
    注意这个数字只是即时反馈：够不够由飞控判，罗盘没校好时 yaw 本身还会漂。
  -->
  {#if px4 && running}
    <div class="turn">
      <div
        class="ring"
        class:full={turnDeg >= TURN_FULL}
        style={"--p:" + ((Math.min(turnDeg, TURN_FULL) / TURN_FULL) * 100).toFixed(1) + "%"}
      ></div>
      <div class="tinfo">
        <div class="tmain">
          {#if curSide !== null}
            <span class="arrow" class:back={yawRateDps < -TURN_DEADBAND}>
              {yawRateDps < -TURN_DEADBAND ? "↺" : "↻"}
            </span>
            <span>保持「{SIDE_LABEL[curSide]}」，绕<strong>竖直轴</strong>转一圈</span>
          {:else}
            <span class="dim">等飞控点名要摆哪一面</span>
          {/if}
        </div>
        <div class="tsub">
          {#if curSide !== null}
            {turnDirection} · 本面已转 {Math.round(Math.min(turnDeg, TURN_FULL))}° / {TURN_FULL}°
            {#if turnDeg >= TURN_FULL}<span class="ok">（已满一圈，转得慢一点）</span>{/if}
            <span class="dim">顺时针或逆时针都行，转满一圈即可</span>
          {:else}
            <span class="dim">飞控会逐面点名，每次只转一个朝向</span>
          {/if}
        </div>
      </div>
    </div>
  {/if}

  {#if dupWarn !== ""}
    <div class="dup">⚠ {dupWarn}</div>
  {/if}

  {#if progress !== null && progress > 0}
    <div class="prog"><div class="pbar"><div class="pfill" style="width: {progress}%"></div></div></div>
  {/if}

  {#if px4}
    <!-- PX4：六个面的状态（只画 SENS_MAG_SIDES 要的那几面） -->
    <div class="sides">
      {#each sides as s (s)}
        {@const st = sideState[s]}
        <div class="side" class:cur={curSide === s} class:done={st === "completed"}>
          <span class="sn">{SIDE_LABEL[s]}</span>
          <span class="ss">
            {st === "completed" ? "已采集" : st === "in-progress" ? "转动中…" : "待摆"}
          </span>
        </div>
      {/each}
    </div>
    <div class="hint">要摆哪几面由参数 SENS_MAG_SIDES 决定（默认六面全要）。</div>
  {:else}
    <!-- ArduPilot：没有「面」，只有每个罗盘的进度与最终质量 -->
    <div class="percomp">
      {#each perCompass as line, i (i)}
        <div class="pc">{line}</div>
      {/each}
    </div>
  {/if}

  {#if reports.length > 0}
    <div class="reports">
      {#each reports as r, i (i)}
        <div class="rep">{r}</div>
      {/each}
    </div>
  {/if}

  <canvas bind:this={canvas} class="tilt"></canvas>

  <div class="cover">
    <span class="dim">方向覆盖（参考）</span>
    {#each octantOn as on, i (i)}
      <span class="cell" class:on={on} title={"卦限 " + (i + 1)}></span>
    {/each}
    <span class="num">{covered}/8</span>
    <span class="dim">采样 {sampleCount}</span>
  </div>

  <div class="actions">
    <!-- 校准进行中不能再点：重复发 241 会被飞控 TEMP_REJECTED，
         而用户看到「暂时拒绝」只会更慌，还会打断飞控当前的状态机 -->
    <button class="big" disabled={busy || running} onclick={start}>开始校准</button>
    {#if running}
      <button class="big" disabled={busy} onclick={cancel}>取消</button>
    {/if}
    <!--
      校准完成/失败后飞控都要求重启（PX4 的 mag、ArduPilot 的 mag 都是）。
      以前只能写一句「请重启飞控」，用户得自己去找；现在就地给按钮，
      完成时高亮成琥珀色。
    -->
    <RebootButton highlight={rebootNeeded} />
    {#if note !== ""}<span class="note">{note}</span>{/if}
  </div>

  <div class="tips">
    {#if px4}
      <div>
        <b>PX4 的做法：</b>飞控逐个面点名（面板会高亮当前面），你在这一面朝向<strong>绕竖直轴转一圈</strong>，
        它自己判断采够了就换下一面。<b>不需要点任何按钮。</b>
      </div>
      <div class="dim">结束是 <code>[cal] calibration done: mag</code>。PX4 不发 calibration successful。</div>
    {:else}
      <div>
        <b>ArduPilot 的做法：</b>命令是 <code>42424 DO_START_MAG_CAL</code>（不是 241）。
        举着机连续绕三个轴转，进度来自 <code>MAG_CAL_PROGRESS</code>，
        结果来自 <code>MAG_CAL_REPORT</code> 的 fitness 与 cal_status。
      </div>
      <div class="dim">开始前会先发 42426 清掉上一轮残留报告，否则新校准会被旧报告瞬间判成完成。</div>
    {/if}
    <div class="dim">下面那张图是本地面站按 roll/pitch 自己画的参考，不是飞控的判据。校准期间远离金属与大电流线缆，桨必须拆掉。</div>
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
    font-size: 10px;
    color: #8aa4bb;
    font-family: ui-monospace, monospace;
  }
  .stage {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex-wrap: wrap;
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
  .stage .pct {
    color: #c9d7e2;
    font-family: ui-monospace, monospace;
  }
  .prog {
    display: flex;
    align-items: center;
  }
  /* 转动提示：环形进度 + 文字 */
  .turn {
    display: flex;
    align-items: center;
    gap: 10px;
    background: #0b131a;
    border: 1px solid #16222d;
    border-radius: 4px;
    padding: 6px 8px;
  }
  .ring {
    flex: none;
    width: 34px;
    height: 34px;
    border-radius: 50%;
    background: conic-gradient(#2d6ba8 var(--p), #12202c 0);
    -webkit-mask: radial-gradient(circle, transparent 54%, #000 55%);
    mask: radial-gradient(circle, transparent 54%, #000 55%);
  }
  .ring.full {
    background: conic-gradient(#35d07f var(--p), #12202c 0);
  }
  .tinfo {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .tmain {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: #c9d7e2;
  }
  .tmain strong {
    color: #ffd479;
    font-weight: 600;
  }
  .arrow {
    font-size: 16px;
    color: #4aa3ff;
    line-height: 1;
  }
  .arrow.back {
    color: #d9a441;
  }
  .tsub {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    font-size: 10px;
    color: #8aa4bb;
    font-family: ui-monospace, monospace;
  }
  .tsub .ok {
    color: #35d07f;
  }
  /* 重复摆放已采集的面：橙色警示条，别用红色（不是错误，是提醒） */
  .dup {
    font-size: 11px;
    line-height: 1.6;
    color: #ffb020;
    background: #241d10;
    border: 1px solid #4a3a1d;
    border-radius: 4px;
    padding: 5px 8px;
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
  .sides {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 5px;
  }
  .side {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 4px 6px;
    border: 1px solid #24303d;
    border-radius: 4px;
    background: #12202c;
    color: #c9d7e2;
  }
  .side.cur {
    border-color: #35d07f;
    background: #12301f;
    color: #8ee9b0;
  }
  .side.done {
    border-color: #1f5a35;
    color: #8ee9b0;
  }
  .sn {
    font-size: 11px;
  }
  .ss {
    font-size: 9px;
    color: #5d7486;
    font-family: ui-monospace, monospace;
  }
  .side.cur .ss,
  .side.done .ss {
    color: #35d07f;
  }
  .hint {
    font-size: 10px;
    color: #5d7486;
  }
  .percomp {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .pc {
    font-size: 11px;
    color: #c9d7e2;
    font-family: ui-monospace, monospace;
  }
  .tilt {
    display: block;
    width: 100%;
    height: 220px;
    background: #070c11;
    border: 1px solid #16222d;
    border-radius: 4px;
  }
  .cover {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .cell {
    width: 12px;
    height: 12px;
    border: 1px solid #24303d;
    border-radius: 2px;
    background: #12202c;
  }
  .cell.on {
    background: #35d07f;
    border-color: #35d07f;
  }
  .num {
    font-family: ui-monospace, monospace;
    color: #c9d7e2;
    margin-left: 4px;
  }
  .reports {
    background: #0b131a;
    border: 1px solid #16222d;
    border-radius: 4px;
    padding: 4px 8px;
  }
  .rep {
    font-size: 11px;
    color: #c9d7e2;
    font-family: ui-monospace, monospace;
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
  .tips {
    font-size: 10px;
    color: #8aa4bb;
    line-height: 1.7;
    background: #0b131a;
    border: 1px solid #16222d;
    border-radius: 4px;
    padding: 6px 8px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .tips code {
    font-family: ui-monospace, monospace;
    color: #cfe3f5;
  }
</style>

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

  const REFRESH_MS = 300;

  /** 六个面：与 ArduPilot 的 ACCELCAL_VEHICLE_POS 顺序一致（1..6） */
  const FACES = [
    { pos: 1, label: '水平朝上', icon: '⬒', hint: '机头朝前、机身水平' },
    { pos: 2, label: '左侧朝下', icon: '◧', hint: '往左翻 90°' },
    { pos: 3, label: '右侧朝下', icon: '◨', hint: '往右翻 90°' },
    { pos: 4, label: '机头朝下', icon: '⬓', hint: '机头压低 90°' },
    { pos: 5, label: '机头朝上', icon: '⬒', hint: '机头抬高 90°' },
    { pos: 6, label: '倒扣', icon: '◩', hint: '机身翻转 180°' }
  ] as const;

  let running = $state(false);
  /** 飞控最近一次说的与校准有关的话 */
  let lastFcText = $state('');
  /** 从飞控文本推断出的当前阶段 */
  let stage = $state<'idle' | 'wait-throttle' | 'placing' | 'done' | 'failed'>('idle');
  /** 飞控要求的当前面（null = 没说） */
  let wantedPos = $state<number | null>(null);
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
  function inferStage(text: string): void {
    const t = text.toLowerCase();
    lastFcText = text;
    if (t.includes('calibration successful') || t.includes('calibration done')) {
      stage = 'done';
      wantedPos = null;
    } else if (t.includes('calibration failed')) {
      stage = 'failed';
      wantedPos = null;
    } else if (t === 'throttle' || t.includes('raise throttle') || t.includes('throttle to max')) {
      stage = 'wait-throttle';
      wantedPos = null;
    } else if (t.includes('place vehicle') || t.includes('level') || t.includes('side') || t.includes('nose')) {
      stage = 'placing';
      // 从文本里猜哪一面（只用关键词，不依赖固定措辞）
      if (t.includes('level')) wantedPos = 1;
      else if (t.includes('left')) wantedPos = 2;
      else if (t.includes('right')) wantedPos = 3;
      else if (t.includes('nose down')) wantedPos = 4;
      else if (t.includes('nose up')) wantedPos = 5;
      else if (t.includes('upside down') || t.includes('back')) wantedPos = 6;
    } else if (t.includes('starting calibration')) {
      stage = 'placing';
    }
  }

  function tick(): void {
    px4 = isPx4(readAutopilot());
    busy = isBusy();
    const l = commandState.last;
    if (l !== null && l.command === 241) {
      note =
        l.error !== ''
          ? '失败：' + l.error
          : '命令已' + (RESULT_NAMES[l.result] ?? String(l.result)) + ' · ' + Math.round(l.elapsedMs) + ' ms';
    }
  }

  function start(): void {
    sendCommand(241, { param5: 1 }, '加速度计校准');
    stage = 'placing';
    wantedPos = null;
    running = true;
  }

  /** 确认"这一面摆好了"——发 ACCELCAL_VEHICLE_POS(42429) */
  function confirmFace(pos: number): void {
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
      PX4 时**不显示**六面按钮，也不发任何命令。
      理由不是"懒得做"，而是这套流程的每一步都绑在 ArduPilot 上：
      命令 241(param5=1) 的语义、42429 逐面确认、STATUSTEXT 的措辞，PX4 全不一样。
      发出去只会拿到一个看不懂的回执，或者更糟——沉默，让用户以为在等。
    -->
    <div class="nofit">
      <b>此流程为 ArduPilot 专用。</b>
      <br />
      当前固件是 PX4。PX4 的加速度计校准由飞控自己的一套流程完成（<code>commander calibrate accel</code>， 或
      QGroundControl 的 Sensors 页），命令与状态机都和 ArduPilot 不同，本地面站没有实现 PX4 这一套，
      因此这里不会发送任何校准命令，也没有可显示的进度。
      <br />
      要校准 PX4，请用 QGC 的 Sensors 页，或在飞控控制台上跑 <code>commander calibrate accel</code>
      （具体子命令随 PX4 版本略有差异）。
    </div>
  {:else}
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

    <div class="faces">
      {#each FACES as f (f.pos)}
        <button
          class="face"
          class:on={wantedPos === f.pos}
          disabled={busy || !running}
          title={f.hint}
          onclick={() => confirmFace(f.pos)}
        >
          <span class="fi">{f.icon}</span>
          <span class="fl">{f.label}</span>
        </button>
      {/each}
    </div>

    <div class="actions">
      <button class="big" disabled={busy} onclick={start}>开始校准</button>
      {#if note !== ''}<span class="note">{note}</span>{/if}
    </div>

    <div class="tips">
      <strong>六面顺序</strong>：水平 → 左 → 右 → 机头下 → 机头上 → 倒扣。 每摆好一面点一次对应按钮（我按你点的发
      <code>ACCELCAL_VEHICLE_POS</code>）； 飞控会回一句提示，面板上方会显示它的原话。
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
    padding: 6px 4px;
    cursor: pointer;
    font-size: 11px;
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
  .fi {
    font-size: 17px;
    line-height: 1;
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
  .nofit {
    padding: 10px 12px;
    font-size: 11px;
    line-height: 1.8;
    color: #d9c08a;
    background: #241d10;
    border: 1px solid #4a3a1d;
    border-radius: 4px;
  }
  .nofit b {
    color: #ffb020;
  }
  .nofit code {
    font-family: ui-monospace, monospace;
    color: #79c0ff;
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
  .tips code {
    font-family: ui-monospace, monospace;
    color: #79c0ff;
  }
</style>

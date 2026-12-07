<script lang="ts">
  /**
   * 罗盘（磁力计）校准引导。
   *
   * 和加速度计校准的**根本区别**：
   *   加速度计是"六面静态摆放，每面点一次确认"——离散、有明确的目标姿态；
   *   罗盘是"**把机绕所有轴转一圈**"——连续、没有明确的单帧目标，
   *   飞控内部在统计"我在哪些朝向上采到了磁场向量"，覆盖够了才收敛。
   *
   * 所以这个面板的核心不是"摆姿势"，而是**给用户看覆盖**：
   *   - 把每帧的 roll/pitch 打点到一张半球俯视图上，形成轨迹；
   *   - 把姿态空间粗分成 8 个卦限，统计覆盖了几个（右下角那排小格）；
   *   - 覆盖越多，轨迹颜色越绿（蓝 → 绿）。
   *
   * **不做的事**：不判定"转够了"。是否收敛只有飞控知道，
   * 我们只能从 STATUSTEXT 里读它的原话（'Calibration successful' 等）。
   * 覆盖率是我们自己算的一个**参考指标**，不是飞控的判据——
   * 两者可能不一致（比如飞控先收敛、或者覆盖很高但仍然失败），
   * 面板底部如实说明这一点，不让用户误以为小格子满了就一定会成功。
   */

  import { onMount } from 'svelte';
  import { RESULT_NAMES, commandState, isBusy, sendCommand } from '../commandFeed';
  import { messages, onMessages } from '../messagesFeed';
  import { get, hasSeen } from '../../state/telemetry';
  import { isPx4, readAutopilot } from '../../lib/vehicleMode';

  /** UI 文字刷新节流（飞控回执、覆盖率数字）。绘制走 requestAnimationFrame，不受这个限制 */
  const REFRESH_MS = 300;

  /**
   * 轨迹最多保留的点数。
   * 60 ms 采一个点 ≈ 16 次/秒，1600 点 ≈ 100 秒——比一次校准长得多；
   * 再多的点对画面没有信息增量（同一个位置叠一堆），只是白烧 draw call。
   */
  const TRAIL_CAP = 1600;

  /** 采样间隔：遥测是 30–50 Hz，每帧都记会让轨迹全是原地抖动的点 */
  const SAMPLE_MS = 60;

  /**
   * "倾斜已到位"的门限（度）。
   * 为什么不一到 0 度就开始分卦限：水平悬停时 roll/pitch 有 ±2° 的噪声，
   * 用它去判断"这个方向覆盖过了"会被噪声刷满所有格子，覆盖率变成假的 100%。
   * 取 35° 是一个折中：正常抖动跨不过去，稍微认真地翻一下就跨过去了。
   */
  const TILT_DEG = 35;

  interface Sample {
    roll: number;
    pitch: number;
    /** 采样时刻（performance.now()），只用来做新旧渐变 */
    t: number;
  }

  let running = $state(false);
  /** 飞控最近一次说的与校准有关的话（原话，不改写） */
  let lastFcText = $state('');
  /** 从飞控文本推断出的阶段 */
  let stage = $state<'idle' | 'rotating' | 'done' | 'failed'>('idle');
  /** 飞控报的进度百分比（有些版本报，有些不报；null = 没报过） */
  let progress = $state<number | null>(null);
  let busy = $state(false);
  let note = $state('');
  /**
   * 当前固件是不是 PX4。
   *
   * 这个面板的两件事都绑在 ArduPilot 上：
   *   1. 触发命令 MAV_CMD_PREFLIGHT_CALIBRATION(241) + param7=1（罗盘位）
   *   2. 用 roll/pitch 自己算的"卦限覆盖率"当参考指标
   * PX4 的罗盘校准是另一套流程（commander / QGC Sensors 页），
   * 而且它的收敛判据与本面板的覆盖率没有对应关系——摆出 8/8 也说明不了任何事。
   */
  let px4 = $state(false);
  /** 已采样点数（给 DOM 显示） */
  let sampleCount = $state(0);
  /** 已覆盖的卦限个数（0–8） */
  let covered = $state(0);
  /** 8 个卦限的覆盖状态，给 DOM 那排小格用（绘制循环读的是裸数组，见下面 octants） */
  let octantOn = $state<boolean[]>([false, false, false, false, false, false, false, false]);

  let canvas: HTMLCanvasElement | undefined = $state();
  let raf = 0;

  /**
   * 轨迹与卦限计数**故意是非响应式的裸数据**：
   * 每 60 ms 往 $state 数组里 push 会触发 Svelte 响应式图遍历，
   * 一次校准几十秒下来就是几千次，完全没必要——画面由 canvas 自己的
   * rAF 循环重绘，DOM 只需要 300 ms 一次的数字。这条和 telemetry.ts 里
   * "遥测不进 $state"是同一个理由。
   */
  const trail: Sample[] = [];
  const octants = new Uint32Array(8);
  let lastSampleAt = 0;
  /** 累计采样数（trail 会被截断到 TRAIL_CAP，显示真实累计值才有参考意义） */
  let totalSamples = 0;

  /** 开始时刻（Unix 秒）。用来忽略"上一次校准"的旧消息，避免一按开始就显示 done */
  let startedAtUnix = 0;

  /**
   * 从飞控文本推断阶段。
   *
   * ArduPilot / PX4 与罗盘校准相关、实测会说的几句：
   *   'Compass calibration started'  开始
   *   'Rotate the vehicle ...'       提示转动（4.x 会用这句引导）
   *   'Calibration successful'       收敛成功
   *   'Calibration failed'           失败
   *   少数版本还会带百分比（'Compass calibration 40%'）
   *
   * 判据是**宽松关键词匹配**而不是精确等值：不同固件/版本措辞差别很大，
   * 而且标语（prefix）可能带机体名。顺序很重要——'compass calibration failed'
   * 同时命中 'compass calibration' 和 'calibration failed'，必须先判失败/成功。
   */
  function inferStage(text: string): void {
    const t = text.toLowerCase();
    lastFcText = text;

    // 进度百分比：有些版本才有，没有就保持上一次的值（不清零，避免闪）
    const pct = /(\d{1,3})\s*%/.exec(t);
    if (pct !== null) {
      const n = Number(pct[1]);
      if (Number.isFinite(n)) progress = Math.min(100, Math.max(0, n));
    }

    if (t.includes('calibration successful') || t.includes('calibration done')) {
      stage = 'done';
      running = false;
      progress = 100;
    } else if (t.includes('calibration failed')) {
      stage = 'failed';
      running = false;
    } else if (t.includes('compass calibration') || t.includes('start compass')) {
      stage = 'rotating';
    } else if (t.includes('rotate')) {
      // 'rotate' 这句在罗盘校准里就是"继续转"，单独出现也算阶段推进
      stage = 'rotating';
    }
  }

  /** 只关心与罗盘校准有关的几句话，其余 STATUSTEXT 不动状态 */
  const RELEVANT = /compass|calibrat|rotate/i;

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
    // 把裸计数镜像到 DOM 可见的 $state（低频，代价可忽略）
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

  /**
   * 开始校准：MAV_CMD_PREFLIGHT_CALIBRATION(241) + param7=1（罗盘）。
   *
   * 为什么是 param7：这条命令的 param1..param6 分别是
   * 陀螺/磁力计/气压/湿球/加速度计/水平校准，**罗盘是 param7=1**。
   * 发之前先把轨迹和卦限清空——否则上一次校准的轨迹会和这一次混在一起，
   * 覆盖率会瞬间显示成"已经满了"，用户就看不到自己这次转得怎么样。
   */
  function start(): void {
    //
    // 触发的 param 位两边不同：
    //   ArduPilot  `241 param7=1`（罗盘校准）
    //   PX4        `241 param2=1`
    // 真机实测（PX4 1.18）：241 的各个 param 位都被接受（result=0）。
    sendCommand(241, px4 ? { param2: 1 } : { param7: 1 }, '罗盘校准');
    stage = 'rotating';
    progress = null;
    trail.length = 0;
    octants.fill(0);
    lastSampleAt = 0;
    totalSamples = 0;
    startedAtUnix = Date.now() / 1000;
    running = true;
  }

  /** 手动停止：只是本地停止采样，不发命令（ArduPilot 这条命令没有取消语义） */
  function stop(): void {
    running = false;
    if (stage === 'rotating') stage = 'idle';
  }

  /**
   * 姿态 → 卦限索引（0..7）。
   *
   * 三个二进制位：
   *   bit0  roll  < 0        （往左倾还是往右倾）
   *   bit1  pitch < 0        （抬头还是低头）
   *   bit2  |倾角| > TILT_DEG（是"平着"还是"翻起来了"）
   *
   * 为什么不用 yaw 分位：yaw 恰恰是罗盘自己要被标定的量，
   * 拿它去判断覆盖会形成循环论证（yaw 错的时候覆盖率是对的也看不出来）。
   * roll/pitch 由加速度计给出，与磁力计无关，用它分区才是独立的参考。
   */
  function octantIndex(roll: number, pitch: number): number {
    const tilt = Math.max(Math.abs(roll), Math.abs(pitch));
    let i = 0;
    if (roll < 0) i |= 1;
    if (pitch < 0) i |= 2;
    if (tilt > (TILT_DEG * Math.PI) / 180) i |= 4;
    return i;
  }

  /** 按采样间隔打点（在 rAF 里调，所以只用 performance.now 判断） */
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
  }

  onMount(() => {
    const timer = window.setInterval(tick, REFRESH_MS);

    // 订阅 STATUSTEXT：只扫最新几条，且只认发起之后收到的（忽略历史残留）
    const off = onMessages(() => {
      const all = messages();
      for (let i = all.length - 1; i >= 0 && i >= all.length - 6; i--) {
        const m = all[i]!;
        if (!RELEVANT.test(m.text)) continue;
        // 没开始校准时的闲话（比如解锁时的其它 Calibration 提示）不改变阶段
        if (startedAtUnix !== 0 && m.t < startedAtUnix - 2) continue;
        inferStage(m.text);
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
    };
  });

  /**
   * 姿态投影到圆盘。
   *
   * 圆心 = 机身水平（roll=pitch=0）；越靠圆周 = 倾得越狠；圆周 = 90°。
   * 用的是等面积式（Lambert）的简化版：
   *   x = cos(pitch)·sin(roll)   （横向：右倾为正）
   *   y = sin(pitch)             （纵向：抬头为正，画面上朝上）
   * 半径 = √(x²+y²)，正好随倾角单调增长，且 |x,y| ≤ 1，天然落在单位圆内。
   *
   * 为什么用"等面积"而不是简单的角度线性映射：
   * 用户要看的是**覆盖**，希望"面积"和"姿态空间量"大致对应。
   * 线性映射会把所有大倾角全挤到圆周附近一条细边上，看不出密度。
   *
   * 符号说明：这里刻意只保证**单调、一致、可读**，不追求与 MAVLink 的
   * FRD 约定严格同号——这个图是给人看"转过哪些方向"，不参与任何控制/判据。
   */
  function project(roll: number, pitch: number): [number, number] {
    return [Math.cos(pitch) * Math.sin(roll), Math.sin(pitch)];
  }

  function drawHemisphere(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    ctx.clearRect(0, 0, w, h);
    const cx = w / 2;
    const cy = h / 2;
    const R = Math.min(w, h) * 0.44;

    // ---- 半球参考轮廓：外圆（90°）+ 内圈（30°/60°）+ 十字轴 ----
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

    // 轴向标注（不写 roll/pitch 字母，直接说人话）
    ctx.fillStyle = '#3e5566';
    ctx.font = '9px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('右倾', cx + R - 12, cy - 9);
    ctx.fillText('左倾', cx - R + 12, cy - 9);
    ctx.fillText('抬头', cx + 16, cy - R + 8);
    ctx.fillText('低头', cx + 16, cy + R - 8);

    // ---- 轨迹 ----
    // 颜色按**当前覆盖率**整体走：0% 蓝 → 100% 绿。这样"越转越绿"本身就是反馈。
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
        // 越新的段越亮：用线性透明度渐变，眼睛能看出"转动方向"
        ctx.strokeStyle = 'hsl(' + hue + ' 85% 58%)';
        ctx.globalAlpha = 0.12 + 0.8 * (i / n);
        ctx.beginPath();
        ctx.moveTo(cx + ax * R, cy - ay * R);
        ctx.lineTo(cx + bx * R, cy - by * R);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    // ---- 当前点 ----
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
      // 没有姿态数据时说清楚，而不是画一个假的圆心点
      ctx.fillStyle = '#5d7486';
      ctx.font = '11px ui-monospace, monospace';
      ctx.fillText('等待姿态数据', cx, cy + R * 0.72);
    }
  }
</script>

<div class="cal">
  <div class="hdr">
    <b>罗盘校准</b>
    <span class="dim">绕所有轴转一圈</span>
  </div>

  {#if px4}
    <!--
      PX4 分支：**引导照常显示**，只把覆盖率的口径说清。

      覆盖率和轨迹都是本地面站自己按 roll/pitch 算的参考值，
      PX4 的收敛判据在飞控内部，两者不一定同步。这一点写在下面那行提示里，
      而不是把整个面板藏起来——转圈引导对两边都成立。
    -->
    <div class="px4note">
      <b>PX4：飞控自己判断什么时候转够了。</b>
      下面的轨迹与覆盖率是<strong>本地面站按 roll/pitch 自己算的参考</strong>，
      与飞控内部的收敛判据无关——格子满了也未必成功，格子没满也可能已经够了。 以飞控消息（STATUSTEXT）说的为准。
    </div>
  {/if}
  {#if true}
    <div class="stage">
      {#if stage === 'idle'}
        <span class="dim">未开始</span>
      {:else if stage === 'rotating'}
        <span class="warn">按飞控提示<strong>缓慢转动</strong>机头 / 翻滚</span>
      {:else if stage === 'done'}
        <span class="ok">校准成功</span>
      {:else if stage === 'failed'}
        <span class="bad">校准失败</span>
      {/if}
      {#if progress !== null}<span class="pct">飞控进度 {progress}%</span>{/if}
      {#if lastFcText !== ''}<span class="fc">{lastFcText}</span>{/if}
    </div>

    <canvas bind:this={canvas} class="tilt"></canvas>

    <div class="cover">
      <span class="dim">卦限覆盖</span>
      {#each octantOn as on, i (i)}
        <span class="cell" class:on title={'卦限 ' + (i + 1)}></span>
      {/each}
      <span class="num">{covered}/8</span>
      <span class="dim">采样 {sampleCount}</span>
    </div>

    <div class="actions">
      {#if running}
        <button class="big" onclick={stop}>停止采样</button>
      {:else}
        <button class="big" disabled={busy} onclick={start}>开始校准</button>
      {/if}
      {#if note !== ''}<span class="note">{note}</span>{/if}
    </div>

    <div class="tips">
      <strong>怎么转</strong>：先绕竖轴慢慢转一整圈（机头朝 8 个方向各停一下）， 再把机头压低、抬高各翻一遍，
      最后左右各侧倾一次。<strong>圆盘上的轨迹铺得越开、绿色越浓，覆盖越好</strong>； 下方 8 个小格是"姿态空间 8
      个卦限"的粗略统计（按 roll 正负 / pitch 正负 / 是否倾斜超过
      {TILT_DEG}° 分区），全亮说明各个方向都走过一遍。
      <br />
      <span class="dim">
        <strong> 如实说明 </strong>：小格全亮<strong>
          不等于
        </strong>飞控已经收敛——是否成功只由飞控判定，面板上方显示的飞控原话才是结论。 在
        <code>SITL</code>
        上做罗盘校准会真实改写飞控的传感器状态（compass offsets / 校准标志位）， 而且<strong>
          不一定会成功
        </strong>（模拟磁场与地面环境差异大，常报
        <code>Calibration failed</code> 或长时间不收敛）。 想让罗盘校准可靠，请在真机上做，并且远离磁干扰源（电机线、铁架、手机）。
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
  .pct {
    font-size: 11px;
    color: #79c0ff;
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
  .tilt {
    display: block;
    width: 100%;
    height: 200px;
    background: #070c11;
    border: 1px solid #16222d;
    border-radius: 4px;
  }
  .cover {
    display: flex;
    align-items: center;
    gap: 5px;
  }
  .cell {
    width: 14px;
    height: 14px;
    border: 1px solid #24303d;
    border-radius: 3px;
    background: #0b131a;
  }
  .cell.on {
    background: #35d07f;
    border-color: #35d07f;
  }
  .num {
    font-family: ui-monospace, monospace;
    color: #c9d7e2;
    margin-left: 2px;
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
  /* 与加速度计面板同一条：这是"不适用"，不是"暂时没数据" */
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
  .tips code {
    font-family: ui-monospace, monospace;
    color: #79c0ff;
  }
</style>

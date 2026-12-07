<script lang="ts">
  /**
   * 电机测试面板（对应 MP 的 Motor Test 页）。
   *
   * **安全前置**：DO_MOTOR_TEST 会让电机真的转起来。所以这里强制两步——
   * 先勾"桨已拆除"，按钮才可用。这不是形式主义：剥桨测试是行业标准做法，
   * 少一步就可能有人在地面上带着桨点下去。
   *
   * 命令走服务端白名单（209 已在 ALLOWED 里），前端禁用不算安全措施。
   */
  import { onMount } from 'svelte';
  import { RESULT_NAMES, commandState, isBusy, sendCommand } from '../commandFeed';

  /** ArduCopter 的四轴顺序：A=右前 B=左后 C=左前 D=右后（与电机编号不同） */
  const MOTORS = [
    { letter: 'A', label: '右前', testMotor: 1 },
    { letter: 'B', label: '左后', testMotor: 2 },
    { letter: 'C', label: '左前', testMotor: 3 },
    { letter: 'D', label: '右后', testMotor: 4 }
  ];

  let propsOff = $state(false);
  let throttle = $state(10);
  let durationS = $state(2);
  let busy = $state(false);
  let lastText = $state('');

  onMount(() => {
    const release = acquireParams();
    readPx4Motors();
    const timer = window.setInterval(() => {
      busy = isBusy();
      // PX4 的电机表跟着参数走（改 PWM_*_FUNC 后不用重启）
      if (px4) readPx4Motors();
      const l = commandState.last;
      lastText =
        l === null
          ? ''
          : l.error !== ''
            ? '失败：' + l.error
            : '命令 ' +
              l.command +
              ' → ' +
              (RESULT_NAMES[l.result] ?? l.result) +
              ' · ' +
              Math.round(l.elapsedMs) +
              ' ms';
    }, 200);
    return () => {
      window.clearInterval(timer);
      release();
    };
  });

  /**
   * DO_MOTOR_TEST: param1=电机序号(1..4), param2=油门%(0..100),
   * param3=持续秒数, param4=测试类型(0=百分比) ——— 见 MAV_CMD_DO_MOTOR_TEST。
   */
  function testMotor(n: number): void {
    if (!propsOff) return;
    sendCommand(
      209,
      { param1: n, param2: throttle, param3: durationS, param4: 0 },
      '电机 ' + n + ' 测试 ' + throttle + '% / ' + durationS + 's'
    );
  }
  import { isPx4Now } from '../autopilotStore.svelte';
  import { acquireParams, getParamValue } from '../paramsFeed';

  // 固件号不是 $state，读一次不会跟随变化——用响应式 store
  const px4 = $derived(isPx4Now());

  /**
   * PX4 的电机通道：**从飞控自己报告的配置里读**，不是猜的。
   *
   * `PWM_MAIN_FUNC1..8` / `PWM_AUX_FUNC1..8` 的值是这个通道的功能编号：
   *   101..108 = Motor 1..8
   *   0        = 未使用
   *   301..304 = Servo 1..4（舵面，不是电机）
   *
   * 真机实测（PX4 1.18，四轴）：
   * ```
   * PWM_AUX_FUNC1 = 101   -> Motor 1  在 AUX1
   * PWM_AUX_FUNC2 = 104   -> Motor 4  在 AUX2   <- 注意不是 Motor 2！
   * PWM_AUX_FUNC3 = 103   -> Motor 3  在 AUX3
   * PWM_AUX_FUNC4 = 102   -> Motor 2  在 AUX4
   * PWM_MAIN_FUNC1 = 301  -> Servo 1（不是电机）
   * ```
   *
   * 这就是为什么**不能像 ArduPilot 那样写死 A/B/C/D**：PX4 的通道顺序由机型混控决定，
   * 四轴 / 六轴 / Y6 各不相同。但**飞控已经把这些都告诉我们了**——
   * 读参数即可，不存在「猜错方向」的风险。
   */
  interface Px4Motor {
    /** 电机序号（FUNC 值 - 100），恰好是 `DO_MOTOR_TEST.param1` 要的数 */
    motor: number;
    /** 物理输出通道，如 `AUX2` */
    channel: string;
    /** 该通道的行程（PWM_*_MIN/MAX），用来在界面上给出建议油门范围 */
    min: number;
    max: number;
  }

  let px4Motors = $state<Px4Motor[]>([]);

  function readPx4Motors(): void {
    const out: Px4Motor[] = [];
    for (const grp of ['MAIN', 'AUX'] as const) {
      for (let n = 1; n <= 8; n++) {
        const f = getParamValue('PWM_' + grp + '_FUNC' + n);
        if (f === null) continue;
        // 101..108 才是电机；0 未使用、3xx 是舵面、其它是别的功能
        if (f < 101 || f > 108) continue;
        out.push({
          motor: f - 100,
          channel: grp + n,
          min: getParamValue('PWM_' + grp + '_MIN' + n) ?? 1000,
          max: getParamValue('PWM_' + grp + '_MAX' + n) ?? 2000
        });
      }
    }
    out.sort((a, b) => a.motor - b.motor);
    px4Motors = out;
  }
</script>

{#if px4}
  <div class="mt">
    <div class="hdr"><b>电机测试</b><span class="dim">DO_MOTOR_TEST (209) · PX4</span></div>

    <label class="safety" class:ok={propsOff}>
      <input type="checkbox" bind:checked={propsOff} />
      <b>桨已拆除</b>
      <span class="dim">—— 不勾选则所有测试按钮禁用</span>
    </label>

    <div class="row">
      <label class="fld">
        <span>油门</span>
        <input type="range" min="5" max="50" step="1" bind:value={throttle} disabled={!propsOff} />
        <b>{throttle}%</b>
      </label>
      <label class="fld">
        <span>时长</span>
        <input type="range" min="1" max="5" step="1" bind:value={durationS} disabled={!propsOff} />
        <b>{durationS}s</b>
      </label>
    </div>

    {#if px4Motors.length === 0}
      <div class="warnbox">
        <b>没读到电机通道。</b>
        这个面板从 <code>PWM_MAIN_FUNCn</code> / <code>PWM_AUX_FUNCn</code> 读出哪些通道是电机 （功能编号 101..108）。一条都没有说明：
        参数还没拉完，或者这架飞机的输出不是 PWM（DShot 也走同一套参数，但可能未配置）。
      </div>
    {:else}
      <div class="mnote">
        电机通道读自飞控自己的配置（<code>PWM_*_FUNCn</code>），不是猜的。 点的是<strong>
          电机序号
        </strong>，飞控按它自己的混控映射到输出通道。
      </div>
      <div class="grid">
        {#each px4Motors as m (m.motor)}
          <button
            class="mbtn"
            disabled={!propsOff || busy}
            onclick={() => testMotor(m.motor)}
            title={'输出通道 ' + m.channel + ' · 行程 ' + m.min + '–' + m.max + ' us'}
          >
            <b>Motor {m.motor}</b>
            <span class="ch">{m.channel}</span>
          </button>
        {/each}
      </div>
      <div class="mnote dim">
        顺序来自 <code>PWM_*_FUNCn</code>：真机上四轴是 AUX1=Motor1、AUX2=Motor4、 AUX3=Motor3、AUX4=Motor2——所以这里按
        Motor 序号排，不按通道排。
      </div>
    {/if}

    <div class="stat">
      系统状态 {commandState.last === null ? '—' : ''}
      {#if lastText !== ''}{lastText}{/if}
    </div>
  </div>

  <div class="mt">
    <div class="hdr"><b>电机测试</b><span class="dim">DO_MOTOR_TEST (209)</span></div>

    <label class="safety" class:ok={propsOff}>
      <input type="checkbox" bind:checked={propsOff} />
      <b>桨已拆除</b>
      <span class="dim">—— 不勾选则所有测试按钮禁用</span>
    </label>

    <div class="row">
      <label class="fld">
        <span>油门</span>
        <input type="range" min="5" max="50" step="1" bind:value={throttle} disabled={!propsOff} />
        <b>{throttle}%</b>
      </label>
      <label class="fld">
        <span>时长</span>
        <input type="range" min="1" max="5" step="1" bind:value={durationS} disabled={!propsOff} />
        <b>{durationS}s</b>
      </label>
    </div>

    <div class="grid">
      {#each MOTORS as m (m.letter)}
        <button
          class="mb"
          disabled={!propsOff || busy}
          onclick={() => testMotor(m.testMotor)}
          title={m.label + '（test motor ' + m.testMotor + '）'}
        >
          <span class="lt">{m.letter}</span>
          <span class="lb">{m.label}</span>
        </button>
      {/each}
    </div>

    <div class="row">
      <button
        class="big"
        disabled={!propsOff || busy}
        onclick={() => [1, 2, 3, 4].forEach((n) => setTimeout(() => testMotor(n), (n - 1) * 3000))}
      >
        顺序测试 A→D（每个 3 秒间隔）
      </button>
    </div>

    {#if busy}
      <div class="note run">命令在途…（一次只允许一条，顺序测试会排队）</div>
    {:else if lastText !== ''}
      <div class="note">{lastText}</div>
    {/if}

    <div class="note warn">
      顺序测试用的是 setTimeout 间隔发送，但命令通道<strong>一次只允许一条在途</strong>；
      如果上一条还没回执，后面几条会被拒。看到"上一条命令还没回执"就再点一次。
    </div>
  </div>
{/if}

<style>
  .mt {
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
    align-items: baseline;
    gap: 8px;
  }
  .dim {
    color: #5d7486;
    font-size: 11px;
  }
  .safety {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 8px;
    background: #3a1d1d;
    border: 1px solid #5a2a2a;
    border-radius: 4px;
    color: #ffb0b0;
  }
  .safety.ok {
    background: #12301f;
    border-color: #1f5a35;
    color: #8ee9b0;
  }
  /* PX4：按飞控报告的电机序号排的按钮 */
  .mbtn {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1px;
    padding: 8px 6px;
    background: #12202c;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 4px;
    cursor: pointer;
    font-size: 12px;
  }
  .mbtn:hover:not(:disabled) {
    background: #1b3550;
    border-color: #2f557f;
  }
  .mbtn:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .mbtn .ch {
    font-size: 10px;
    color: #5d7486;
    font-family: ui-monospace, monospace;
  }
  .mnote {
    font-size: 11px;
    color: #9fb4c7;
    line-height: 1.7;
    font-family: ui-sans-serif, system-ui, 'PingFang SC', 'Microsoft YaHei', sans-serif;
  }
  .mnote code {
    font-family: ui-monospace, monospace;
    color: #9ab8d4;
  }
  .mnote.dim {
    color: #5d7486;
    font-size: 10px;
  }
  .warnbox {
    background: #2a2113;
    border: 1px solid #4a3a1d;
    border-radius: 4px;
    padding: 8px 10px;
    font-size: 11px;
    line-height: 1.7;
    color: #d9a441;
    font-family: ui-sans-serif, system-ui, 'PingFang SC', 'Microsoft YaHei', sans-serif;
  }
  .warnbox b {
    color: #ffd479;
  }
  .warnbox code {
    font-family: ui-monospace, monospace;
    color: #ffb020;
  }
  .safety input {
    width: 16px;
    height: 16px;
  }
  .row {
    display: flex;
    gap: 12px;
    align-items: center;
  }
  .fld {
    display: flex;
    align-items: center;
    gap: 6px;
    color: #8aa4bb;
  }
  .fld input[type='range'] {
    width: 7rem;
  }
  .fld b {
    color: #c9d7e2;
    font-family: ui-monospace, monospace;
    min-width: 2.4rem;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 6px;
  }
  .mb {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
    padding: 10px 4px;
    background: #121c26;
    color: #cfe3f5;
    border: 1px solid #1d2a36;
    border-radius: 4px;
    cursor: pointer;
  }
  .mb:hover:not(:disabled) {
    background: #182838;
    border-color: #2b3d4f;
  }
  .mb:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }
  .lt {
    font-size: 18px;
    font-weight: 600;
  }
  .lb {
    font-size: 10px;
    color: #8aa4bb;
  }
  .big {
    flex: 1;
    padding: 8px;
    background: #12202c;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 4px;
    cursor: pointer;
  }
  .big:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .note {
    font-size: 11px;
    color: #8aa4bb;
    line-height: 1.5;
  }
  .note.run {
    color: #ffb020;
  }
  .note.warn {
    color: #6c8399;
  }
</style>

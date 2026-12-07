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
    const timer = window.setInterval(() => {
      busy = isBusy();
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
    return () => window.clearInterval(timer);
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
  import ArduPilotOnly from './ArduPilotOnly.svelte';
  import { isPx4Now } from '../autopilotStore.svelte';
  // 固件号不是 $state，读一次不会跟随变化——用响应式 store
  const px4 = $derived(isPx4Now());
</script>

{#if px4}
  <!--
    **这里故意保留守卫**，与其他面板不同。理由不是「没时间做」，而是做了会更危险：

      1. PX4 的 Motor1..N 是**机型/混控决定的顺序**（由 SYS_AUTOSTART 选中的 mixer 给出），
         不存在 ArduCopter 那种固定的 A/B/C/D = 右前/左后/左前/右后；
         同一个 Motor 2 在四轴 / 六轴 / Y6 上对应不同的物理位置。
      2. DO_MOTOR_TEST 的 param1 在 MAVLink 里是 motor number，但 PX4 是否按 mixer 序号解释、
         param4（测试类型）是否被支持，**我们没在真机上验证过**。
      3. 猜错顺序的直接后果是「按界面提示确认了错误的电机转向」，装机阶段最容易在这里出事。

    所以这一块交给 QGC 的 Actuators 页 —— 它读的是飞控自己报告的 mixer 输出，
    不存在我们二次翻译的问题。
  -->
  <ArduPilotOnly
    what="ArduCopter 的电机编号顺序（A/B/C/D = 右前/左后/左前/右后）"
    alt="QGC 的 Actuators 页有 PX4 自己的电机测试（逐个点转），它用的是飞控报告的真实混控顺序。"
  />
  <div class="px4why">
    <b>为什么这个面板不做 PX4 版</b>
    <ul>
      <li>
        PX4 的 Motor1..N 顺序由机型/混控（SYS_AUTOSTART 选中的 mixer）决定，<strong>不是固定的四轴 A/B/C/D</strong>：
        同一个 Motor 2 在四轴、六轴、Y6 上是不同的物理位置。
      </li>
      <li>
        <code>DO_MOTOR_TEST</code> 的 param1 在 MAVLink 里是「motor number」，但 PX4 是否按 mixer 序号解释、 param4
        的测试类型是否支持，<strong>我们没在真机上验证过</strong>。
      </li>
      <li>猜错顺序的后果是「照着界面确认了错误的电机转向」—— 装机阶段最容易在这里出事，比少一个面板严重得多。</li>
    </ul>
  </div>
{:else}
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
  .px4why {
    margin: 8px;
    background: #0d1a22;
    border: 1px solid #16222d;
    border-radius: 4px;
    padding: 8px 10px;
    font-size: 10px;
    line-height: 1.7;
    color: #9fb4c7;
  }
  .px4why b {
    color: #d8e6f2;
    display: block;
    margin-bottom: 3px;
  }
  .px4why ul {
    margin: 0;
    padding-left: 16px;
  }
  .px4why code {
    font-family: ui-monospace, monospace;
    background: #1a1408;
    color: #ffb020;
    padding: 0 3px;
    border-radius: 2px;
  }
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

<script lang="ts">
  /**
   * 校准面板（对应 MP 的 Initial Setup > Mandatory Hardware）。
   *
   * **这个面板做得到的和做不到的，必须说清楚**：
   *   做得到：显示每个传感器"是否已校准"、触发校准命令、显示进行中/结果。
   *   做不到：六面加速度计校准需要用户按提示翻转机身、罗盘校准需要抱着飞机转圈——
   *           那些物理步骤只能由人完成，地面站只负责发命令和显示进度。
   *
   * 所以这里不假装是"向导"，只做一个诚实的触发+状态面板。
   */
  import { onMount } from 'svelte';
  import { acquireParams, getParamValue } from '../paramsFeed';
  import { RESULT_NAMES, commandState, isBusy, sendCommand } from '../commandFeed';
  import { isPx4, readAutopilot } from '../../lib/vehicleMode';

  const REFRESH_MS = 400;

  interface Item {
    key: string;
    name: string;
    /** 判断是否已校准：任一参数非零即认为校准过 */
    probes: string[];
    /** 触发用的命令与参数 */
    cmd: number;
    params: Record<string, number>;
    /** 物理步骤提示（做不到的部分，如实写） */
    physical: string;
    /**
     * 判定方向：
     *   'nonzero' —— 校准后写入非零偏移（加速度计、罗盘）
     *   'zero'    —— 校准后应接近 0（水平微调：trim 为 0 表示"不需要修正"）
     * 第一版把水平微调也按 nonzero 判，于是 trim=0 被读成"未校准"——判反了。
     */
    polarity: 'nonzero' | 'zero';
    done: boolean | null;
  }

  /**
   * 参数名依据 ArduPilot 的校准存储位置：
   *   加速度计 INS_ACCOFFS_*（校准后写入非零偏移）
   *   罗盘     COMPASS_OFS_*（同上）
   *   水平     AHRS_TRIM_*（微调量，接近 0 才算"已调平"）
   */
  const ITEMS: Item[] = [
    {
      key: 'accel',
      name: '加速度计',
      probes: ['INS_ACCOFFS_X', 'INS_ACCOFFS_Y', 'INS_ACCOFFS_Z'],
      cmd: 241,
      // param5=3 表示六面校准（1=简单 2=? 3=六面）
      params: { param5: 3 },
      physical: '需要按提示把机身摆到 6 个方向（平放、倒放、左右侧、前后侧）',
      polarity: 'nonzero',
      done: null
    },
    {
      key: 'compass',
      name: '罗盘',
      probes: ['COMPASS_OFS_X', 'COMPASS_OFS_Y', 'COMPASS_OFS_Z'],
      cmd: 42424,
      params: { param1: 0, param2: 1 },
      physical: '需要抱着飞机绕三个轴各转一圈（或使用自动校准）',
      polarity: 'nonzero',
      done: null
    },
    {
      key: 'level',
      name: '水平微调',
      probes: ['AHRS_TRIM_X', 'AHRS_TRIM_Y'],
      cmd: 241,
      // param6=1 是 ArduPilot 的水平校准
      params: { param6: 1 },
      physical: '只需把飞机放在水平面上，无需移动',
      polarity: 'zero',
      done: null
    }
  ];

  let items = $state<Item[]>([]);
  /**
   * 当前固件是不是 PX4。
   *
   * 这个面板的三项**从头到尾都是 ArduPilot 的**：
   *   * "是否已校准"读 INS_ACCOFFS_* / COMPASS_OFS_* / AHRS_TRIM_*
   *   * 触发用 PREFLIGHT_CALIBRATION(241) 的 param5/param6 与 42424
   * PX4 里既不存这些参数名，这几条命令的语义也不一样。
   * 所以在 PX4 下一律不显示列表 —— 显示出来就是一排假的"未校准"。
   */
  let px4 = $state(false);
  let busy = $state(false);
  let lastText = $state('');
  let lastCmd = $state(-1);

  function refresh(): void {
    px4 = isPx4(readAutopilot());
    for (const it of items) {
      let any = false;
      let anySeen = false;
      for (const p of it.probes) {
        const v = getParamValue(p);
        if (v === null) continue;
        anySeen = true;
        if (Math.abs(v) > 1e-6) any = true;
      }
      // nonzero：任一分量非零 = 已校准；zero：所有分量都接近 0 = 已调平
      it.done = anySeen ? (it.polarity === 'nonzero' ? any : !any) : null;
    }
    busy = isBusy();
    const l = commandState.last;
    if (l !== null) {
      lastCmd = l.command;
      lastText =
        l.error !== ''
          ? '失败：' + l.error
          : '命令 ' +
            l.command +
            ' → ' +
            (RESULT_NAMES[l.result] ?? l.result) +
            ' · ' +
            Math.round(l.elapsedMs) +
            ' ms';
    }
  }

  function trigger(it: Item): void {
    sendCommand(it.cmd, it.params, '校准：' + it.name);
  }

  onMount(() => {
    // 深拷贝一份，避免直接改常量表
    items = ITEMS.map((x) => ({ ...x }));
    const release = acquireParams();
    const timer = window.setInterval(refresh, REFRESH_MS);
    refresh();
    return () => {
      window.clearInterval(timer);
      release();
    };
  });
</script>

<div class="cal">
  <div class="hdr">
    <b>传感器校准</b>
    <span class="dim">只负责触发与显示进度；物理步骤必须由人完成</span>
  </div>

  {#if px4}
    <div class="nofit">
      <b>此流程为 ArduPilot 专用。</b>
      <br />
      当前固件是 PX4。这一栏的三项（加速度计 / 罗盘 / 水平微调）都是 ArduPilot 的流程： "是否已校准"读的是
      <code>INS_ACCOFFS_*</code>
      / <code>COMPASS_OFS_*</code> / <code>AHRS_TRIM_*</code>， 触发用的是 <code>PREFLIGHT_CALIBRATION</code> 的
      param5/param6。PX4 里没有这些参数名，存储和命令语义也不同。
      <br />
      所以这里不显示状态、也不发命令——排一排"未校准"只会让人以为自己的 PX4 没校准过。 要校准 PX4：用 QGroundControl 的 Sensors
      页，或飞控控制台上的 <code>commander calibrate …</code>。
    </div>
  {:else}
    {#each items as it (it.key)}
      <div class="item">
        <div class="ih">
          <b>{it.name}</b>
          {#if it.done === null}
            <span class="tag unk">参数未就绪</span>
          {:else if it.done}
            <span class="tag ok">已校准</span>
          {:else}
            <span class="tag bad">未校准</span>
          {/if}
          <span class="grow"></span>
          <button class="tb" disabled={busy} onclick={() => trigger(it)}>开始校准</button>
        </div>
        <div class="phys">⚠ {it.physical}</div>
        {#if lastCmd === it.cmd && lastText !== ''}
          <div class="res">{lastText}</div>
        {/if}
      </div>
    {/each}

    {#if busy}
      <div class="note run">校准命令在途…飞控会先回 IN_PROGRESS(5)，完成后才回最终结果</div>
    {/if}

    <div class="note">
      校准期间不要断电、不要移动（除了提示要求的那一步）。
      完成后必须重新解锁检查一次——校准失败时飞控通常只在下次解锁时才报 EKF 异常。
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
  .item {
    background: #0b131a;
    border: 1px solid #16222d;
    border-radius: 4px;
    padding: 8px;
  }
  .ih {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .grow {
    flex: 1;
  }
  .tag {
    font-size: 10px;
    padding: 1px 6px;
    border-radius: 3px;
  }
  .tag.ok {
    background: #12301f;
    color: #8ee9b0;
  }
  .tag.bad {
    background: #3a1d1d;
    color: #ff9b9b;
  }
  .tag.unk {
    background: #1d2a36;
    color: #8aa4bb;
  }
  .phys {
    font-size: 11px;
    color: #d9a441;
    margin-top: 4px;
    line-height: 1.5;
  }
  .res {
    font-size: 11px;
    color: #8aa4bb;
    margin-top: 4px;
    font-family: ui-monospace, monospace;
  }
  .tb {
    padding: 3px 10px;
    background: #12202c;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    cursor: pointer;
    font-size: 11px;
  }
  .tb:hover:not(:disabled) {
    background: #182838;
  }
  .tb:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .note {
    font-size: 11px;
    color: #8aa4bb;
    line-height: 1.6;
  }
  .note.run {
    color: #ffb020;
  }
  /* 与加速度计/罗盘面板同一条：这是"不适用"，不是"暂时没数据" */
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
</style>

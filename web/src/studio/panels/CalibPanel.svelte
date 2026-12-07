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
  //
  // 引导面板：它们各自是自包含的（有自己的「开始校准」按钮、STATUSTEXT 解析、
  // 姿态/覆盖绘制）。这里只做入口，点开就展开，不重复实现一遍。
  import AccelCalibPanel from './AccelCalibPanel.svelte';
  import CompassCalibPanel from './CompassCalibPanel.svelte';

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
    /**
     * PX4 的对应项。**没有就说明这个传感器 PX4 上不通过这个面板校**。
     *
     * 参数名依据真机实测（PX4 1.18）：
     * ```
     * CAL_ACC0_ID  = 6946826   <- 校准过就是非零的设备 ID
     * CAL_GYRO0_ID = 6684682
     * CAL_MAG0_ID  = 396321
     * SENS_BOARD_X_OFF = 0.5517（水平微调，弧度）
     * ```
     * 命令都是 `PREFLIGHT_CALIBRATION`(241)，只是 param 位不同：
     * ```
     * param1 = 陀螺   param2 = 罗盘
     * param5 = 水平   param6 = 加速度计
     * ```
     */
    px4?: {
      probes: string[];
      cmd: number;
      params: Record<string, number>;
      physical: string;
      polarity: 'nonzero' | 'zero';
    };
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
      done: null,
      px4: {
        probes: ['CAL_ACC0_ID'],
        cmd: 241,
        params: { param6: 1 },
        physical: 'Pixhawk 会提示「把飞机放平后按确认」，之后依次翻到各个方向；进度看飞控消息',
        polarity: 'nonzero'
      }
    },
    {
      key: 'compass',
      name: '罗盘',
      probes: ['COMPASS_OFS_X', 'COMPASS_OFS_Y', 'COMPASS_OFS_Z'],
      cmd: 42424,
      params: { param1: 0, param2: 1 },
      physical: '需要抱着飞机绕三个轴各转一圈（或使用自动校准）',
      polarity: 'nonzero',
      done: null,
      px4: {
        probes: ['CAL_MAG0_ID'],
        cmd: 241,
        params: { param2: 1 },
        physical: '绕三个轴各转一圈；PX4 会通过飞控消息告诉你要不要继续转',
        polarity: 'nonzero'
      }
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
      done: null,
      px4: {
        // PX4 把水平微调存成 SENS_BOARD_X_OFF / Y_OFF（弧度），校准后接近 0 表示不用修正
        probes: ['SENS_BOARD_X_OFF', 'SENS_BOARD_Y_OFF'],
        cmd: 241,
        params: { param5: 1 },
        physical: '只需把飞机放在水平面上，无需移动',
        polarity: 'zero'
      }
    },
    {
      key: 'gyro',
      name: '陀螺仪',
      // ArduPilot 没有单独的「陀螺校准」参数（开机自校），所以这一项只对 PX4 有意义
      probes: [],
      cmd: 241,
      params: { param1: 1 },
      physical: '保持机身在静止平面上，不要碰它',
      polarity: 'nonzero',
      done: null,
      px4: {
        probes: ['CAL_GYRO0_ID'],
        cmd: 241,
        params: { param1: 1 },
        physical: '保持机身在静止平面上，不要碰它',
        polarity: 'nonzero'
      }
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
  /**
   * 当前展开的引导：'' 表示都收起。
   *
   * 为什么折叠而不是常驻：这个面板是「状态总览」，四项常驻展开会把列表挤没；
   * 用户来这里是先看「哪些没校准」，只有要动手的那一项才需要引导。
   */
  let guide = $state<'' | 'accel' | 'compass'>('');
  /**
   * 最近一次触发的是**哪一项**（`Item.key`）。
   *
   * **必须按项匹配回执，不能按命令号**：这个面板里四项用的都是
   * `PREFLIGHT_CALIBRATION`(241)，只靠 `lastCmd === 241` 判断的话，
   * 点一项会让四项底下都显示同一条「命令 241 → 已接受」。
   * 那不是显示 bug，是**误导**——用户会以为四个传感器同时在校准。
   */
  let lastTriggered = $state('');

  function refresh(): void {
    px4 = isPx4(readAutopilot());
    for (const it of items) {
      // 按固件选用哪一套 probes；PX4 上没定义 px4 的项（ArduPilot 独有的）不判
      const src = px4 ? it.px4 : it;
      if (src === undefined) {
        it.done = null;
        continue;
      }
      let any = false;
      let anySeen = false;
      for (const p of src.probes) {
        const v = getParamValue(p);
        if (v === null) continue;
        anySeen = true;
        if (Math.abs(v) > 1e-6) any = true;
      }
      // nonzero：任一分量非零 = 已校准；zero：所有分量都接近 0 = 已调平
      it.done = anySeen ? (src.polarity === 'nonzero' ? any : !any) : null;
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
    const src = px4 ? it.px4 : it;
    if (src === undefined) return;
    lastTriggered = it.key;
    sendCommand(src.cmd, src.params, '校准：' + it.name);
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

  <!--
    **一项都不预先排除**：ArduPilot 独有的项（probes 为空且没有 px4 定义）在
    `refresh()` 里就不判状态，界面上显示「参数未就绪」——这比整块藏起来好，
    因为用户至少能看到「有这么一项」并知道为什么看不到状态。
  -->
  {#each items as it (it.key)}
    {@const src = px4 ? it.px4 : it}
    <div class="item">
      <div class="ih">
        <b>{it.name}</b>
        {#if src === undefined}
          <span class="tag unk">此固件无此流程</span>
        {:else if it.done === null}
          <span class="tag unk">参数未就绪</span>
        {:else if it.done}
          <span class="tag ok">已校准</span>
        {:else}
          <span class="tag bad">未校准</span>
        {/if}
        <span class="grow"></span>
        {#if it.key === 'accel' || it.key === 'compass'}
          <!--
            这两项有专门的引导面板（六面姿态 / 半球覆盖）。
            按钮变成「打开引导」，点开在下方展开——**不在这一行直接发命令**，
            因为校准是飞控主导的多步流程，没有引导用户不知道下一步该干什么。
          -->
          <button
            class="tb"
            class:on={guide === it.key}
            disabled={src === undefined}
            onclick={() => (guide = guide === it.key ? '' : (it.key as 'accel' | 'compass'))}
          >
            {guide === it.key ? '收起引导' : '打开引导'}
          </button>
        {:else}
          <button class="tb" disabled={busy || src === undefined} onclick={() => trigger(it)}>开始校准</button>
        {/if}
      </div>
      <div class="phys">⚠ {src === undefined ? it.physical : src.physical}</div>
      {#if src !== undefined && lastTriggered === it.key && lastCmd === src.cmd && lastText !== ''}
        <div class="res">{lastText}</div>
      {/if}
      {#if guide === it.key && it.key === 'accel'}
        <div class="guide"><AccelCalibPanel /></div>
      {:else if guide === it.key && it.key === 'compass'}
        <div class="guide"><CompassCalibPanel /></div>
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
  /* 按钮的「当前展开」态 */
  .tb.on {
    background: #1b3550;
    color: #cfe3f5;
    border-color: #2f557f;
  }
  /*
    展开的引导面板。
    它原本是独立面板（高度 100%），嵌进来要给个固定高度——
    否则子面板的 100% 会塌成 0。
    420px 是量出来的：够放下那个 3D 立方体 + 六个方向的按钮行。
  */
  .guide {
    height: 420px;
    min-height: 320px;
    margin-top: 6px;
    border: 1px solid #16222d;
    border-radius: 4px;
    overflow: hidden;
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
</style>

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
  // 校准命令**只能**从这里构造：参数位写错就是另一件事，而界面上看不出来。
  import {
    CAL_CMD,
    DO_START_MAG_CAL,
    preflightParams,
    startMagCalParams
  } from '../../lib/calibProtocol';
  //
  // 引导面板：它们各自是自包含的（有自己的「开始校准」按钮、STATUSTEXT 解析、
  // 姿态/覆盖绘制）。这里只做入口，点开就展开，不重复实现一遍。
  import AccelCalibPanel from './AccelCalibPanel.svelte';
  import CompassCalibPanel from './CompassCalibPanel.svelte';
  // 校准后重启飞控是这一步的常规收尾（罗盘尤其），就地给按钮省一次找入口
  import RebootButton from './RebootButton.svelte';
  // 配置区直接复用声明式渲染器：一份 defs/*.json 驱动，写入走 params.set
  import PanelEditor from './dsl/PanelEditor.svelte';

  /**
   * 每份 def 的 config 对象必须**稳定**：模板里现写 { def: 'x' } 每次渲染都是新对象，
   * 会让子组件反复重建（面板内有输入框，重建会丢焦点）。
   */
  const DEF_CFG: Record<string, Record<string, unknown>> = {
    compass: { def: 'compass' },
    airspeed: { def: 'airspeed' },
    battery: { def: 'battery' },
    orientation: { def: 'orientation' }
  };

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
     * 状态标签的可选改写。
     *
     * 空速计这一类「装了/没装」不等于「校了/没校」——直接显示「已校准」会骗人。
     * 所以文案由数据本身决定，而不是由 probe 的极性决定。
     */
    doneLabel?: string;
    undoneLabel?: string;
    /**
     * 这一项没有「开始校准」命令，只有状态和配置。
     *
     * 电池就是这样：飞控没有对应的 MAV_CMD，校准=按实测电压改分压比，
     * 那是参数写入而不是命令。给一个点了没反应的按钮不如不给。
     */
    noTrigger?: boolean;
    /**
     * 不判状态、也不显示「已校准/未校准」的项。
     *
     * 安装朝向就是这种：AHRS_ORIENTATION = 0 表示正装，那是**合法配置**，
     * 按「非零才算配置过」判会把它显示成「未配置」——直接误导用户去乱改。
     */
    noState?: boolean;
    /**
     * 这项对应的**声明式配置定义**（defs/<id>.json）。
     *
     * 校准和配置是同一件事的两半：校完还要改安装朝向、偏角、融合开关。
     * 以前它们在面板栏里是两个独立面板（「传感器校准」和「罗盘」各占一栏），
     * 用户得来回切。现在配置直接展开在这一项下面，参数写入仍走同一套
     * params.set 串行队列（渲染器是 dsl/PanelEditor，声明式，没有重复代码）。
     */
    def?: string;
    /** 配置区那一行说明（每项不同，别用一句通用文案糊过去） */
    cfgHint?: string;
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
     * 命令都是 `PREFLIGHT_CALIBRATION`(241)，只是 param 位不同（照 QGC 的
     * `Vehicle::startCalibration`）：
     * ```
     * param1 = 陀螺   param2 = 罗盘   param3 = 气压/空速
     * param5 = 1 加速度计六面    param5 = 2 水平
     * param6 = 2 空速（PX4）
     * ```
     * **param6 = 1 是 ArduPilot 的「罗盘电机干扰」，param7 = 1 是 ESC 电调校准**——
     * 这两个位曾经被当成加速度计和罗盘用过，界面上完全看不出来。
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
      key: 'orientation',
      name: '安装方向',
      // 「正装 = 0」本身就是合法配置，所以这一项不判状态：
      // 按「非零才算配置过」会把默认的正装显示成「未配置」，把人骗去乱改。
      probes: [],
      cmd: 0,
      params: {},
      physical:
        '飞控在机架上的安装朝向：正装保持 0；转着装必须设成对应编号，否则姿态与航向整体偏',
      polarity: 'nonzero',
      done: null,
      noTrigger: true,
      noState: true,
      def: 'orientation',
      cfgHint: '正装 = 0（箭头朝机头、元件朝上）；只有把飞控转着装才改这一项',
      px4: {
        probes: [],
        cmd: 0,
        params: {},
        physical: 'PX4 是 SENS_BOARD_ROT + 三个板子偏角（弧度）；编号与 ArduPilot 不是同一套',
        polarity: 'nonzero'
      }
    },
    {
      key: 'accel',
      name: '加速度计',
      probes: ['INS_ACCOFFS_X', 'INS_ACCOFFS_Y', 'INS_ACCOFFS_Z'],
      cmd: CAL_CMD,
      // 六面加速度计：param5 = 1（QGC 的 CalibrationAccel）
      params: preflightParams('accel6'),
      physical: '需要按提示把机身摆到 6 个方向（平放、倒放、左右侧、前后侧）',
      polarity: 'nonzero',
      done: null,
      px4: {
        probes: ['CAL_ACC0_ID'],
        cmd: CAL_CMD,
        params: preflightParams('accel6'),
        physical: 'PX4 自动检测每一面：摆好保持不动即可，进度看飞控消息',
        polarity: 'nonzero'
      }
    },
    {
      key: 'compass',
      name: '罗盘',
      probes: ['COMPASS_OFS_X', 'COMPASS_OFS_Y', 'COMPASS_OFS_Z'],
      // ArduPilot 的罗盘校准是 DO_START_MAG_CAL(42424)：param1 = 罗盘掩码，param3 = 完成后保存
      cmd: DO_START_MAG_CAL,
      params: startMagCalParams(1),
      physical: '需要抱着飞机绕三个轴各转一圈（或使用自动校准）',
      polarity: 'nonzero',
      done: null,
      // 罗盘的安装朝向、偏角、融合开关都在这一份定义里（原「罗盘」声明式面板）
      def: 'compass',
      cfgHint: '安装朝向 / 安装偏角 / 偏角修正 / EKF 融合开关 —— 全都在这',
      px4: {
        probes: ['CAL_MAG0_ID'],
        cmd: CAL_CMD,
        params: preflightParams('mag'),
        physical: '绕三个轴各转一圈；PX4 用 [cal] progress 播报进度，完成后必须重启',
        polarity: 'nonzero'
      }
    },
    {
      key: 'level',
      name: '水平微调',
      probes: ['AHRS_TRIM_X', 'AHRS_TRIM_Y'],
      cmd: CAL_CMD,
      // 水平：param5 = 2（不是 param6！）
      params: preflightParams('level'),
      physical: '只需把飞机放在水平面上，无需移动',
      polarity: 'zero',
      done: null,
      px4: {
        // PX4 把水平微调存成 SENS_BOARD_X_OFF / Y_OFF（弧度），校准后接近 0 表示不用修正
        probes: ['SENS_BOARD_X_OFF', 'SENS_BOARD_Y_OFF'],
        cmd: CAL_CMD,
        params: preflightParams('level'),
        physical: '只需把飞机放在水平面上，无需移动',
        polarity: 'zero'
      }
    },
    {
      key: 'gyro',
      name: '陀螺仪',
      // ArduPilot 没有单独的「陀螺校准」参数（开机自校），所以这一项只对 PX4 有意义
      probes: [],
      cmd: CAL_CMD,
      params: preflightParams('gyro'),
      physical: '保持机身在静止平面上，不要碰它',
      polarity: 'nonzero',
      done: null,
      px4: {
        probes: ['CAL_GYRO0_ID'],
        cmd: CAL_CMD,
        params: preflightParams('gyro'),
        physical: '保持机身在静止平面上，不要碰它',
        polarity: 'nonzero'
      }
    },
    {
      key: 'airspeed',
      name: '空速计',
      // ARSPD_TYPE != 0 只表示「装了空速计」，不代表校准过 —— 文案里要写清
      probes: ['ARSPD_TYPE'],
      cmd: CAL_CMD,
      // ArduPilot 的气压/空速共用 param3（QGC: CalibrationAPMPressureAirspeed）
      params: preflightParams('apmAirspeed'),
      physical: '空速校准只写零偏/比例；多旋翼默认没有 ARSPD_* 参数',
      polarity: 'nonzero',
      done: null,
      doneLabel: '已装',
      undoneLabel: '未安装',
      def: 'airspeed',
      cfgHint: '空速计型号 / 比例 / 管序；PX4 还有 CAL_AIR_CMODEL 管模型',
      px4: {
        probes: ['SYS_HAS_NUM_ASPD'],
        cmd: CAL_CMD,
        // PX4 的空速是 param6=2（1 已废弃）
        params: preflightParams('airspeed'),
        physical: 'PX4 空速校准是 241 param6=2；这里的状态只表示装了差压传感器',
        polarity: 'nonzero'
      }
    },
    {
      key: 'battery',
      name: '电池传感器',
      // BATT_MONITOR = 0 表示不用电池监控（ArduPilot 的枚举）
      probes: ['BATT_MONITOR'],
      cmd: 0,
      params: {},
      physical:
        '电池没有校准命令：按实测电压改分压比（BATT_VOLT_MULT）、按实测电流改 BATT_AMP_PERVLT，都在下面的配置区',
      polarity: 'nonzero',
      done: null,
      doneLabel: '已配置',
      undoneLabel: '未配置',
      noTrigger: true,
      def: 'battery',
      cfgHint: '分压比（V_DIV/VOLT_MULT）/ 电流系数 / 容量 / 电压曲线 / 低电动作',
      px4: {
        // PX4 用 BAT1_SOURCE（0 = disabled）
        probes: ['BAT1_SOURCE'],
        cmd: 0,
        params: {},
        physical: 'PX4 是 BAT1_V_DIV / BAT1_A_PER_V；改之前先把原值记下来',
        polarity: 'nonzero'
      }
    }
  ];

  let items = $state<Item[]>([]);
  /**
   * 当前固件是不是 PX4。
   *
   * 两套固件的**参数名、命令、参数位全都不一样**，所以每一项都带一个 px4 分支：
   *   * 是否已校准：ArduPilot 读 INS_ACCOFFS_* / COMPASS_OFS_* / AHRS_TRIM_*，
   *     PX4 读 CAL_ACC0_ID / CAL_GYRO0_ID / CAL_MAG0_ID / SENS_BOARD_*_OFF；
   *   * 触发：加速度计两边都是 241 param5=1，但水平是 param5=2，
   *     罗盘 PX4 走 241 param2=1、ArduPilot 走 42424 DO_START_MAG_CAL。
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
   * 哪些项的「配置参数」是展开的。
   *
   * 为什么折叠：一个传感器有 6~15 个参数，五项全展开会把「哪些没校准」这条
   * 主线信息淹掉。默认收起，展开的是用户当前真在动的那个传感器。
   */
  let cfgOpen = $state<Record<string, boolean>>({});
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
    <span class="grow"></span>
    <RebootButton />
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
        {:else if it.noState}
          <span class="tag unk">配置项</span>
        {:else if it.done === null}
          <span class="tag unk">参数未就绪</span>
        {:else if it.done}
          <span class="tag ok">{it.doneLabel ?? "已校准"}</span>
        {:else}
          <span class="tag bad">{it.undoneLabel ?? "未校准"}</span>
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
        {:else if it.noTrigger}
          <!-- 电池这类没有飞控命令：只显示状态，动作全在下面的配置区 -->
          <span class="dim">无独立命令</span>
        {:else}
          <button class="tb" disabled={busy || src === undefined} onclick={() => trigger(it)}>开始校准</button>
        {/if}
      </div>
      <div class="phys">⚠ {src === undefined ? it.physical : src.physical}</div>
      {#if src !== undefined && lastTriggered === it.key && lastCmd === src.cmd && lastText !== ''}
        <div class="res">{lastText}</div>
      {/if}

      <!--
        一体化：校准在这一行，**这个传感器的参数也在这一行**。
        校完还常要改安装朝向/偏角/融合开关（原来这些散在「罗盘」「空速计」
        两个独立面板里，用户得来回切面板），现在就地展开。
        配置的渲染与写入完全复用声明式面板（dsl/PanelEditor），没有第二份实现。
      -->
      {#if it.def !== undefined}
        <div class="cfgrow">
          <button
            class="tb"
            class:on={cfgOpen[it.key] === true}
            onclick={() => (cfgOpen[it.key] = cfgOpen[it.key] !== true)}
          >
            {cfgOpen[it.key] === true ? '收起配置' : '配置参数'}
          </button>
          <span class="dim">{it.cfgHint ?? "参数与校准同一处"}</span>
        </div>
        {#if cfgOpen[it.key] === true}
          <div class="cfg">
            <PanelEditor
              config={DEF_CFG[it.def]}
              panelId={'calib-' + it.key}
              panelType={'def-' + it.def}
              editing={false}
            />
          </div>
        {/if}
      {/if}
      {#if guide === it.key && it.key === 'accel'}
        <div class="guide"><AccelCalibPanel /></div>
      {:else if guide === it.key && it.key === 'compass'}
        <div class="guide"><CompassCalibPanel /></div>
      {/if}
    </div>
  {/each}

  {#if busy}
    <div class="note run">
      命令已发出，等待飞控回应。校准通常要几十秒到几分钟：飞控先回「已接受」，
      之后才真正开始采样 —— 实时进度看对应传感器的引导面板。
    </div>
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
  /* 配置区：给固定高度，否则子面板的 height:100% 会塌成 0 */
  .cfgrow {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 6px;
  }
  .cfg {
    height: 320px;
    margin-top: 6px;
    border: 1px solid #16222d;
    border-radius: 4px;
    overflow: hidden;
    background: #070c11;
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

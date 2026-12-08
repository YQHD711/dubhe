<script lang="ts">
  /**
   * 起飞前检查（对应 MP 的 PreFlight Check / QGC 的 Pre-Flight Checklist）。
   *
   * **两类判断，缺一不可**：
   *
   *   1. 本地启发式：从遥测/参数读 GPS fix、电池、EKF、校准、遥控……
   *      优点是能给出"差多少"（GPS 5 颗，需要 6 颗），
   *      缺点是**我们猜的规则可能和固件不一致**。
   *
   *   2. 飞控自己说的话：STATUSTEXT 里的 `PreArm: xxx` / `Arm: xxx`。
   *      优点是**权威**——飞控拒绝解锁时说的就是这个原因；
   *      缺点是没有结构化数据，只能整条显示。
   *
   * 所以两张都显示，本地启发式用来提前发现，飞控消息用来核对真相。
   */
  import { onMount } from 'svelte';
  import { acquireParams, getParamValue, paramsState } from '../paramsFeed';
  import { get, hasSeen } from '../../state/telemetry';
  import { messages, onMessages } from '../messagesFeed';
  import { isPx4Now } from '../autopilotStore.svelte';
  import { PX4_CAL, PX4_PREFLIGHT } from '../../lib/paramNames';

  const REFRESH_MS = 400;

  /** 当前是不是 PX4：**检查项的参数名完全不同**，判据也就不同 */
  const px4 = $derived(isPx4Now());

  type Level = 'pass' | 'warn' | 'fail' | 'unknown';

  interface Check {
    key: string;
    title: string;
    level: Level;
    detail: string;
    /** 不通过时怎么修 */
    fix: string;
  }

  let checks = $state<Check[]>([]);
  /** 飞控最近说的 PreArm/Arm 相关消息（最新的在前，最多 5 条） */
  let fcMessages = $state<{ text: string; sev: number }[]>([]);
  let tick = $state(0);

  function p(name: string): number | null {
    return getParamValue(name) ?? null;
  }

  function build(): void {
    const v = get();
    const out: Check[] = [];

    // 1) 链路
    const hb = hasSeen(40) ? v[40]! : -1;
    out.push({
      key: 'link',
      title: '心跳',
      level: hb < 0 ? 'unknown' : hb < 2 ? 'pass' : 'fail',
      detail: hb < 0 ? '还没收到心跳' : hb < 2 ? `${hb.toFixed(1)} s 前` : `已 ${hb.toFixed(0)} s 没有心跳`,
      fix: '检查数传/USB 连接与波特率'
    });

    // 2) GPS
    const fix = hasSeen(27) ? v[27]! : -1;
    const sats = hasSeen(28) ? v[28]! : -1;
    const eph = hasSeen(29) ? v[29]! : -1;
    const gpsOk = fix >= 3 && sats >= 6;
    out.push({
      key: 'gps',
      title: 'GPS',
      level: fix < 0 ? 'unknown' : gpsOk ? 'pass' : 'fail',
      detail:
        fix < 0
          ? '还没收到 GPS 数据'
          : `fix=${fix.toFixed(0)} 卫星=${sats.toFixed(0)}${eph >= 0 ? ' 精度=' + eph.toFixed(1) + 'm' : ''}`,
      fix: '移到空旷处等定位（需要 3D fix 且卫星 ≥ 6）'
    });

    // 3) 电池
    //
    // 两边的**门限参数完全不同**：
    //   ArduPilot：BATT_ARM_VOLT 是整包电压门限
    //   PX4      ：BAT1_V_EMPTY / BAT1_V_CHARGED 是**每节**电压，要乘 BAT1_N_CELLS 才是整包
    // 这不是「名字不一样」，而是量纲不一样 —— 直接把 V_EMPTY 当整包门限会得出
    // 「3.5V 就该报警」这种错误结论。
    const bat = hasSeen(21) ? v[21]! : -1;
    const batSource = px4 ? p(PX4_PREFLIGHT.batSource.name) : null;
    const armVolt = px4 ? null : p('BATT_ARM_VOLT');
    let min = 0;
    let minFrom = '';
    if (px4) {
      const cells = p(PX4_PREFLIGHT.nCells.name);
      const vEmpty = p(PX4_PREFLIGHT.vEmpty.name);
      if (cells !== null && cells > 0 && vEmpty !== null && vEmpty > 0) {
        min = cells * vEmpty;
        minFrom = 'BAT1_N_CELLS × BAT1_V_EMPTY = ' + cells.toFixed(0) + ' × ' + vEmpty.toFixed(2);
      }
    } else if (armVolt !== null && armVolt > 0) {
      min = armVolt;
      minFrom = 'BATT_ARM_VOLT';
    }
    if (bat > 0) {
      out.push({
        key: 'batt',
        title: '电池电压',
        level: bat < min ? 'fail' : bat < min * 1.1 ? 'warn' : 'pass',
        detail: bat.toFixed(2) + ' V' + (min > 0 ? '（门限 ' + min.toFixed(1) + ' V，来自 ' + minFrom + '）' : ''),
        fix:
          min > 0
            ? '换满电电池，或检查 ' + (px4 ? 'BAT1_V_EMPTY' : 'BATT_ARM_VOLT') + ' 是否设得过高'
            : '检查电池监测是否启用'
      });
    } else {
      out.push({
        key: 'batt',
        title: '电池电压',
        level: 'warn',
        detail: px4
          ? '没有电池监测数据（BAT1_SOURCE = ' + (batSource ?? '读不到') + '，0 表示没启用这一路）'
          : '没有电池监测数据（BATT_MONITOR 可能为 0）',
        fix: '在「电池监控」面板启用监测；没有监测时无法判断电量'
      });
    }

    // 4) 加速度计校准
    //
    // 判据两边不同：
    //   ArduPilot：INS_ACCOFFS_* 全零 = 从未校准
    //   PX4      ：CAL_ACC0_ID = 0 = 没有识别到 / 未校准（PX4 用传感器 ID 记「校没校过」）
    if (px4) {
      const id = p(PX4_CAL.accelId.name);
      const xoff = p(PX4_CAL.accelXoff.name);
      out.push({
        key: 'accel',
        title: '加速度计',
        level: id === null ? 'unknown' : id === 0 ? 'fail' : 'pass',
        detail:
          id === null
            ? '读不到 ' + PX4_CAL.accelId.name
            : id === 0
              ? PX4_CAL.accelId.name + ' = 0（未校准或未识别）'
              : 'ID ' + id + '，X 偏移 ' + (xoff ?? '—'),
        fix: '到「传感器校准」做加速度计校准，或发 commander calibrate accel'
      });
    } else {
      const ax = p('INS_ACCOFFS_X');
      const ay = p('INS_ACCOFFS_Y');
      const az = p('INS_ACCOFFS_Z');
      const accZero = ax === 0 && ay === 0 && az === 0;
      out.push({
        key: 'accel',
        title: '加速度计',
        level: ax === null ? 'unknown' : accZero ? 'fail' : 'pass',
        detail: ax === null ? '读不到 INS_ACCOFFS_*' : accZero ? '偏移全为零，说明从未校准' : '已校准',
        fix: '在「传感器校准」里做加速度计校准'
      });
    }

    // 5) 罗盘
    //   ArduPilot：COMPASS_DEV_ID；PX4：CAL_MAG0_ID（同样是 0 = 未识别）
    const cidParam = px4 ? PX4_CAL.magId.name : 'COMPASS_DEV_ID';
    const cid = p(cidParam);
    out.push({
      key: 'compass',
      title: '罗盘',
      level: cid === null ? 'unknown' : cid === 0 ? 'fail' : 'pass',
      detail: cid === null ? '读不到 ' + cidParam : cid === 0 ? '未识别到罗盘' : '已识别',
      fix: '检查罗盘接线；有罗盘但读数为 0 时做一次罗盘校准'
    });

    // 6) EKF
    // 47 = ekf_vel_ratio，48 = ekf_pos_horiz；这两个字段在 SITL 上可能是 0（未填）
    const ekfPos = hasSeen(48) ? v[48]! : -1;
    //
    // PX4 通常不发 EKF_STATUS_REPORT，所以方差字段大概率为空（状态 unknown）。
    // 这时不编一个「EKF 正常」，而是退化到**参数层判断**：EKF2_EN 有没有开、
    // 解锁前要求的卫星数是多少（EKF2_REQ_NSATS），并在 detail 里把话说清楚。
    const ekfOn = px4 ? p(PX4_PREFLIGHT.ekfEnable.name) : null;
    const ekfSats = px4 ? p(PX4_PREFLIGHT.reqNsats.name) : null;
    out.push({
      key: 'ekf',
      title: 'EKF',
      level:
        ekfPos >= 0
          ? ekfPos < 1
            ? 'pass'
            : ekfPos < 4
              ? 'warn'
              : 'fail'
          : px4
            ? ekfOn === null
              ? 'unknown'
              : ekfOn === 0
                ? 'fail'
                : 'pass'
            : 'unknown',
      detail:
        ekfPos >= 0
          ? '水平位置方差 ' + ekfPos.toFixed(2)
          : px4
            ? '没有 EKF 方差遥测（部分固件不发 EKF_STATUS_REPORT）。参数层：EKF2_EN = ' +
              (ekfOn ?? '读不到') +
              '，解锁要求卫星 >= ' +
              (ekfSats ?? '—') +
              ' 颗'
            : '没有 EKF 方差数据（这条链路不发 EKF_STATUS_REPORT）',
      fix: '方差 >1 时等 EKF 收敛；持续 >4 检查 IMU/罗盘/振动'
    });

    // 7) 振动
    const vx = hasSeen(49) ? Math.abs(v[49]!) : 0;
    const vy = hasSeen(50) ? Math.abs(v[50]!) : 0;
    const vz = hasSeen(51) ? Math.abs(v[51]!) : 0;
    const peak = Math.max(vx, vy, vz);
    out.push({
      key: 'vibe',
      title: '振动',
      level: !hasSeen(49) ? 'unknown' : peak > 30 ? 'fail' : peak > 15 ? 'warn' : 'pass',
      detail: hasSeen(49) ? `峰值 ${peak.toFixed(1)} m/s²` : '没有振动数据',
      fix: '>30 时检查桨平衡、机架松动、飞控减震'
    });

    // 8) 遥控
    const rssi = hasSeen(52) ? v[52]! : -1;
    // PX4 的映射参数是 RC_MAP_*（ArduPilot 是 RCMAP_*）。值为 0 表示没映射 ——
    // 这是「校准过但没映射」「根本没校准」的可见证据，所以顺手一起报。
    const rcMap = [PX4_PREFLIGHT.rcRoll, PX4_PREFLIGHT.rcPitch, PX4_PREFLIGHT.rcThrottle, PX4_PREFLIGHT.rcYaw];
    const rcUnmapped = px4 ? rcMap.filter((m) => p(m.name) === 0).map((m) => m.name) : [];
    out.push({
      key: 'rc',
      title: '遥控信号',
      level: rssi < 0 ? 'unknown' : rssi > 0 ? 'pass' : 'fail',
      detail:
        (rssi < 0 ? '没有 RC_CHANNELS 数据' : 'RSSI ' + rssi.toFixed(0) + '%') +
        (rcUnmapped.length > 0 ? '；未映射：' + rcUnmapped.join(', ') : ''),
      fix: '没有遥控时只能做无桨地面测试；飞行前必须确认遥控可用'
    });

    // 9) 参数表完整性
    out.push({
      key: 'params',
      title: '参数表',
      level: paramsState.stage === 'done' ? 'pass' : paramsState.stage === 'idle' ? 'unknown' : 'warn',
      detail:
        paramsState.stage === 'done'
          ? `${paramsState.received} 条已就绪`
          : paramsState.stage === 'idle'
            ? '未开始（没有飞控）'
            : `拉取中 ${paramsState.received}/${paramsState.total || '?'}`,
      fix: '参数没拉完时，上面几项（校准/门限）的判断可能不准'
    });

    checks = out;

    // 飞控自己说的 PreArm/Arm 消息
    const all = messages();
    const picked: { text: string; sev: number }[] = [];
    for (let i = all.length - 1; i >= 0 && picked.length < 5; i--) {
      const m = all[i]!;
      if (/^(PreArm|Arm)[:：]/.test(m.text) || m.text.includes('PreArm')) {
        picked.push({ text: m.text, sev: m.severity });
      }
    }
    fcMessages = picked;
  }

  onMount(() => {
    const release = acquireParams();
    const timer = window.setInterval(build, REFRESH_MS);
    const off = onMessages(() => {
      tick++;
      build();
    });
    build();
    return () => {
      window.clearInterval(timer);
      off();
      release();
    };
  });

  const counts = $derived.by(() => {
    const t = tick;
    void t;
    let pass = 0,
      warn = 0,
      fail = 0,
      unk = 0;
    for (const c of checks) {
      if (c.level === 'pass') pass++;
      else if (c.level === 'warn') warn++;
      else if (c.level === 'fail') fail++;
      else unk++;
    }
    return { pass, warn, fail, unk };
  });

  function icon(l: Level): string {
    return l === 'pass' ? '✓' : l === 'fail' ? '✗' : l === 'warn' ? '!' : '?';
  }
</script>

<div class="pf">
  <div class="hdr">
    <b>起飞前检查</b>
    {#if counts.fail > 0}
      <span class="bad">{counts.fail} 项不通过</span>
    {:else if counts.unk === checks.length}
      <span class="dim">等待数据…</span>
    {:else}
      <span class="ok">无明显阻塞</span>
    {/if}
    <span class="grow"></span>
    <span class="dim">{counts.pass} 通过 · {counts.warn} 警告 · {counts.fail} 失败</span>
  </div>

  {#if px4}
    <!--
        这些检查项在这一侧照做，只是**参数名与判据不同**。
        说明写出来是为了让人知道每行读的是哪个参数，而不是对比两套固件。
      -->
    <div class="pnote">
      这一页读的参数：电池门限 <code>BAT1_V_EMPTY</code> × <code>BAT1_N_CELLS</code>（每节电压换整包）， 加速度计/罗盘
      <code>CAL_ACC0_ID</code>
      / <code>CAL_MAG0_ID</code> 是否为 0， EKF 看 <code>EKF2_EN</code> 与 <code>EKF2_REQ_NSATS</code>，遥控看
      <code>RC_MAP_*</code>。
      <strong>下面「飞控自己说的」那张表与参数无关</strong>——它直接读飞控的 PreArm 文本。
    </div>
  {/if}

  {#if fcMessages.length > 0}
    <div class="fcbox">
      <div class="fctitle">飞控自己说的（最新在前）</div>
      {#each fcMessages as m, i (i)}
        <div class="fcmsg" class:crit={m.sev <= 3}>• {m.text}</div>
      {/each}
      <div class="fchint">这些是 STATUSTEXT 里的原文——比我们的推测更权威。</div>
    </div>
  {/if}

  {#each checks as c (c.key)}
    <div class="item" class:ok={c.level === 'pass'} class:bad={c.level === 'fail'} class:warn={c.level === 'warn'}>
      <div class="ih">
        <span class="ic">{icon(c.level)}</span>
        <span class="tt">{c.title}</span>
        <span class="dt">{c.detail}</span>
      </div>
      {#if c.level === 'fail' || c.level === 'warn'}
        <div class="fix">→ {c.fix}</div>
      {/if}
    </div>
  {/each}
</div>

<style>
  .pf {
    height: 100%;
    overflow: auto;
    padding: 8px;
    font-size: 12px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .hdr {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .dim {
    color: #5d7486;
    font-size: 11px;
  }
  .ok {
    color: #35d07f;
    font-size: 11px;
  }
  .bad {
    color: #ff6b6b;
    font-size: 11px;
    font-weight: 600;
  }
  .grow {
    flex: 1;
  }
  .pnote {
    font-size: 10px;
    color: #9fb4c7;
    background: #0d1a22;
    border-left: 3px solid #4aa3ff;
    border-radius: 3px;
    padding: 5px 8px;
    line-height: 1.65;
  }
  .fcbox {
    background: #1a1410;
    border: 1px solid #3a2a12;
    border-radius: 4px;
    padding: 6px 8px;
  }
  .fctitle {
    font-size: 10px;
    color: #d9a441;
    margin-bottom: 3px;
  }
  .fcmsg {
    font-size: 11px;
    color: #c9d7e2;
    line-height: 1.6;
    font-family: ui-monospace, monospace;
  }
  .fcmsg.crit {
    color: #ff8c8c;
  }
  .fchint {
    font-size: 10px;
    color: #5d7486;
    margin-top: 3px;
  }
  .item {
    background: #0b131a;
    border: 1px solid #16222d;
    border-left: 3px solid #2a3a48;
    border-radius: 3px;
    padding: 4px 8px;
  }
  .item.ok {
    border-left-color: #35d07f;
  }
  .item.bad {
    border-left-color: #ff6b6b;
  }
  .item.warn {
    border-left-color: #d9a441;
  }
  .ih {
    display: flex;
    align-items: baseline;
    gap: 6px;
    flex-wrap: wrap;
  }
  .ic {
    width: 1em;
    text-align: center;
    font-weight: bold;
  }
  .item.ok .ic {
    color: #35d07f;
  }
  .item.bad .ic {
    color: #ff6b6b;
  }
  .item.warn .ic {
    color: #d9a441;
  }
  .tt {
    color: #c9d7e2;
    min-width: 5rem;
  }
  .dt {
    font-size: 10px;
    color: #8aa4bb;
    font-family: ui-monospace, monospace;
  }
  .fix {
    font-size: 10px;
    color: #d9a441;
    margin-top: 2px;
    line-height: 1.5;
  }
</style>

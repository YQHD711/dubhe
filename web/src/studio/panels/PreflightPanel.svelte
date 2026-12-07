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

  const REFRESH_MS = 400;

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
    const bat = hasSeen(21) ? v[21]! : -1;
    const armVolt = p('BATT_ARM_VOLT');
    if (bat > 0) {
      const min = armVolt !== null && armVolt > 0 ? armVolt : 0;
      out.push({
        key: 'batt',
        title: '电池电压',
        level: bat < min ? 'fail' : bat < min * 1.1 ? 'warn' : 'pass',
        detail: `${bat.toFixed(2)} V` + (min > 0 ? `（解锁门限 ${min.toFixed(1)} V）` : ''),
        fix: min > 0 ? '换满电电池，或检查 BATT_ARM_VOLT 是否设得过高' : '检查电池监测是否启用'
      });
    } else {
      out.push({
        key: 'batt',
        title: '电池电压',
        level: 'warn',
        detail: '没有电池监测数据（BATT_MONITOR 可能为 0）',
        fix: '在「电池监控」面板启用监测；没有监测时无法判断电量'
      });
    }

    // 4) 加速度计校准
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

    // 5) 罗盘
    const cid = p('COMPASS_DEV_ID');
    out.push({
      key: 'compass',
      title: '罗盘',
      level: cid === null ? 'unknown' : cid === 0 ? 'fail' : 'pass',
      detail: cid === null ? '读不到 COMPASS_DEV_ID' : cid === 0 ? '未识别到罗盘' : '已识别',
      fix: '检查罗盘接线；有罗盘但读数为 0 时做一次罗盘校准'
    });

    // 6) EKF
    // 47 = ekf_vel_ratio，48 = ekf_pos_horiz；这两个字段在 SITL 上可能是 0（未填）
    const ekfPos = hasSeen(48) ? v[48]! : -1;
    out.push({
      key: 'ekf',
      title: 'EKF',
      level: ekfPos < 0 ? 'unknown' : ekfPos < 1 ? 'pass' : ekfPos < 4 ? 'warn' : 'fail',
      detail: ekfPos < 0 ? '没有 EKF 方差数据（这条链路不发 EKF_STATUS_REPORT）' : `水平位置方差 ${ekfPos.toFixed(2)}`,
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
    out.push({
      key: 'rc',
      title: '遥控信号',
      level: rssi < 0 ? 'unknown' : rssi > 0 ? 'pass' : 'fail',
      detail: rssi < 0 ? '没有 RC_CHANNELS 数据' : `RSSI ${rssi.toFixed(0)}%`,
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
  import ArduPilotOnly from './ArduPilotOnly.svelte';
  import { isPx4Now } from '../autopilotStore.svelte';
  // 固件号不是 $state，读一次不会跟随变化——用响应式 store
  const px4 = $derived(isPx4Now());
</script>

{#if px4}
  <ArduPilotOnly
    what="BATT_ARM_VOLT / INS_ACCOFFS_* / COMPASS_DEV_ID"
    alt="PX4 的解锁前检查在 QGC 的 Analyze 页；参数前缀是 EKF2_* / BAT1_*。"
  />
{:else}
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
{/if}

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

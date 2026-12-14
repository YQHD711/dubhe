<script lang="ts">
  /**
   * 状态总览：一屏看完"这架飞机现在能不能飞"。
   *
   * 对应 MP 的 Flight Data 页顶部那排状态栏，但做得更密——MP 是分散在多个角落，
   * 这里按**健康度**分组，每项带阈值判定，超限就变红/变黄。
   *
   * 阈值来源（写在这里，免得以后有人问"为什么 6 颗星"）：
   *   GPS 星数      < 6      ArduPilot 默认 GPS_HDOP_GOOD 与 EKF 的最低要求
   *   电池单节      < 3.5 V  3S/4S 通用的低压告警线（电芯数**按实测电压推断**，见 cellsSeen）
   *   EKF 检验比    > 1      创新检验比：0 = 测量与 EKF 解完全一致，1 = 滤波器拒绝该测量的阈值
   *   振动          > 30 m/s² ArduPilot 官方"需要做减振"的阈值
   */
  import { onMount } from 'svelte';
  import { commit, get, hasSeen } from '../../state/telemetry';
  import {
    F_ARMED,
    F_BATT_CURRENT,
    F_BATT_REMAIN,
    F_BATT_VOLTAGE,
    F_CUSTOM_MODE,
    F_LINK_QUALITY,
    F_SYS_STATUS,
    AUTOPILOT_UNKNOWN,
    modeColor,
    modeName,
    readAutopilot,
    sysStatusName
  } from '../../lib/vehicleMode';
  import { FIELDS_BY_NAME } from '../../lib/fields';

  const REFRESH_MS = 200;

  /**
   * 本次会话见过的**最高电池电压**，用来推断电芯数。
   *
   * 为什么不能写死 4S：接了 3S 飞机的人会看到「12.60 V 异常」—— 12.6/4 = 3.15 V/cell
   * 低于 3.4 的告警线，而 12.6 V 其实是 3S 的满电。写死 4S 等于给 3S/6S 的机器
   * 常驻一个红色告警。
   *
   * 为什么用「历史最高」而不是当前电压：电压会一路掉，按当前值推断会在深度放电时
   * 把 3S 估成 2S（10.5/4.2 = 2.5 → round 2），单节电压于是虚高、该报的不报了。
   * 满电那一刻最准，所以取最大值并**只增不减**。
   * 锂电池满电 4.2 V/cell 是通用约定（ArduPilot 的 MOT_BAT_VOLT_MAX 默认也按这个设）。
   */
  let maxVoltSeen = 0;

  function cellCount(volt: number | null): number {
    if (volt !== null && volt > maxVoltSeen) maxVoltSeen = volt;
    if (maxVoltSeen < 3) return 1;
    return Math.max(1, Math.min(12, Math.round(maxVoltSeen / 4.2)));
  }

  /**
   * 安全取字段 id。
   *
   * 原来写的是 `fid('x')`：只要后端少发一个字段名，
   * 这个 `!` 就在模块顶层抛 TypeError，**整个页面白屏** —— 而且报错位置离真正
   * 的原因（前后端字段表版本不一致）很远，极难定位。
   * 现在缺字段只让那一格显示「—」，其它照常。
   */
  const fid = (name: string): number => FIELDS_BY_NAME.get(name)?.id ?? -1;
  const F_HEARTBEAT_AGE = fid('heartbeat_age');
  const F_GPS_FIX = fid('gps_fix');
  const F_GPS_SATS = fid('gps_sats');
  const F_GPS_EPH = fid('gps_eph');
  const F_EKF_FLAGS = fid('ekf_flags');
  const F_EKF_VR = fid('ekf_vel_ratio');
  const F_EKF_PH = fid('ekf_pos_horiz');
  const F_VIBE_X = fid('vibe_x');
  const F_VIBE_Y = fid('vibe_y');
  const F_VIBE_Z = fid('vibe_z');
  const F_HOME_DIST = fid('home_dist');
  const F_WP_DIST = fid('wp_dist');
  const F_WP_INDEX = fid('wp_index');
  const F_TEMP = fid('temp');
  const F_LOAD = fid('load');
  const F_PRESS = fid('press_abs');
  const F_PRESS_ALT = fid('press_alt');
  const F_BATT_TEMP = fid('batt_temp');
  const F_CELL_MAX = fid('batt_cell_max');
  const F_CELL_MIN = fid('batt_cell_min');
  const F_MAH = fid('batt_mah');
  const F_SENS_HEALTH = fid('sens_health');
  const F_SENS_PRESENT = fid('sens_present');
  const F_DROP = fid('drop_rate');
  const F_ERR1 = fid('err1');
  const F_ERR2 = fid('err2');
  const F_ERR3 = fid('err3');
  const F_ERR4 = fid('err4');

  /** MAV_SYS_STATUS_SENSOR 位定义（只列常见的前 10 项，够判断「哪个传感器挂了」） */
  const SENSOR_BITS: { bit: number; name: string }[] = [
    { bit: 1, name: '3D 陀螺' },
    { bit: 2, name: '3D 加速度' },
    { bit: 4, name: '3D 磁力计' },
    { bit: 8, name: '绝对气压' },
    { bit: 16, name: '差分气压' },
    { bit: 32, name: 'GPS' },
    { bit: 64, name: '光流' },
    { bit: 128, name: '视觉位置' },
    { bit: 256, name: '激光测距' },
    { bit: 512, name: '外部控制' }
  ];
  const F_RC_RSSI = fid('rc_rssi');

  type Level = 'ok' | 'warn' | 'bad' | 'unknown';
  interface Cell {
    label: string;
    value: string;
    level: Level;
    hint: string;
  }
  interface Block {
    title: string;
    cells: Cell[];
  }

  let blocks = $state<Block[]>([]);

  function read(v: Float32Array, id: number): number | null {
    // id < 0 表示「后端字段表里没有这个名字」——直接当缺失，不要越界读
    if (id < 0) return null;
    return hasSeen(id) ? v[id]! : null;
  }

  function cell(label: string, value: string, level: Level, hint: string): Cell {
    return { label, value, level, hint };
  }

  function fmt(n: number | null, digits = 1, unit = ''): string {
    if (n === null || !Number.isFinite(n)) return '—';
    return n.toFixed(digits) + unit;
  }

  /**
   * 飞控没配某个传感器时，字段会**收到 0 而不是收不到**——`hasSeen` 判不出来。
   * 例如 SITL 默认没有电池监测，battery_voltage 一直是 0，
   * 直接按阈值判会显示成「0.00 V 异常」，看起来像电池坏了。
   * 所以对"物理上不可能是有效值"的 0 做一次降级：显示 —，不参与健康度统计。
   */
  function zeroIsMissing(n: number | null): number | null {
    return n === null || n === 0 ? null : n;
  }

  function rebuild(): void {
    const v = get();

    // ---- 链路 ----
    const hb = read(v, F_HEARTBEAT_AGE);
    const lq = read(v, F_LINK_QUALITY);
    const linkCells: Cell[] = [
      cell(
        '心跳',
        fmt(hb, 2, ' s'),
        hb === null ? 'unknown' : hb > 3 ? 'bad' : hb > 1.5 ? 'warn' : 'ok',
        hb !== null && hb > 3 ? '超过 3 秒没有心跳' : 'MAVLink HEARTBEAT 的年龄'
      ),
      cell(
        '链路质量',
        fmt(lq, 0, '%'),
        lq === null ? 'unknown' : lq < 30 ? 'bad' : lq < 70 ? 'warn' : 'ok',
        '内部估计：丢帧与重传的综合，不是飞控上报的 RSSI'
      )
    ];

    // ---- 电池 ----
    const volt = zeroIsMissing(read(v, F_BATT_VOLTAGE));
    const curr = zeroIsMissing(read(v, F_BATT_CURRENT));
    const rem = zeroIsMissing(read(v, F_BATT_REMAIN));
    const cells = cellCount(volt);
    const perCell = volt === null ? null : volt / cells;
    const battCells: Cell[] = [
      cell(
        '电压',
        fmt(volt, 2, ' V'),
        perCell === null ? 'unknown' : perCell < 3.4 ? 'bad' : perCell < 3.6 ? 'warn' : 'ok',
        volt === null
          ? '没有收到电压（飞控可能没配电池监测）'
          : '单节约 ' + perCell!.toFixed(2) + ' V（按 ' + cells + 'S 推断，满电 4.2 V/cell）'
      ),
      cell('电流', fmt(curr, 1, ' A'), 'ok', '实时放电电流'),
      cell('电池温度', fmt(zeroIsMissing(read(v, F_BATT_TEMP)), 1, ' °C'), 'ok', '来自 BATTERY_STATUS（不是飞控板温）'),
      cell('单节最高', fmt(zeroIsMissing(read(v, F_CELL_MAX)), 3, ' V'), 'ok', 'BATTERY_STATUS 里最高的一节'),
      cell(
        '单节最低',
        fmt(zeroIsMissing(read(v, F_CELL_MIN)), 3, ' V'),
        (() => {
          const mn = zeroIsMissing(read(v, F_CELL_MIN));
          return mn === null ? 'unknown' : mn < 3.4 ? 'bad' : mn < 3.6 ? 'warn' : 'ok';
        })(),
        '压差大说明电芯不均衡'
      ),
      cell('已耗容量', fmt(zeroIsMissing(read(v, F_MAH)), 0, ' mAh'), 'ok', '容量积分'),
      cell(
        '剩余',
        fmt(rem, 0, '%'),
        rem === null ? 'unknown' : rem < 15 ? 'bad' : rem < 30 ? 'warn' : 'ok',
        '飞控按容量积分估算'
      )
    ];

    // ---- GPS ----
    const fix = read(v, F_GPS_FIX);
    const sats = read(v, F_GPS_SATS);
    const eph = read(v, F_GPS_EPH);
    const FIX_NAMES = ['no gps', 'no fix', '2D', '3D', 'DGPS', 'RTK float', 'RTK fixed', 'static'];
    const gpsCells: Cell[] = [
      cell(
        '定位',
        fix === null ? '—' : (FIX_NAMES[Math.round(fix)] ?? 'fix ' + fix),
        fix === null ? 'unknown' : fix < 3 ? 'bad' : fix >= 4 ? 'ok' : 'warn',
        '3D fix 及以上才允许自动模式解锁'
      ),
      cell(
        '卫星',
        fmt(sats, 0),
        sats === null ? 'unknown' : sats < 6 ? 'bad' : sats < 10 ? 'warn' : 'ok',
        '少于 6 颗时 EKF 通常拒绝解锁'
      ),
      cell(
        '水平精度',
        fmt(eph, 1, ' m'),
        eph === null ? 'unknown' : eph > 3 ? 'bad' : eph > 1.5 ? 'warn' : 'ok',
        'GPS_RAW_INT.eph：接收机自报的水平位置不确定度'
      )
    ];

    // ---- EKF ----
    // flags 是 MAV_EKF_STATUS_FLAG，直接说明各估计量当前能不能信。
    // PX4 的 SYS_STATUS 健康位语义不标准，这个才是判「能不能飞」的依据。
    const ekfFlags = read(v, F_EKF_FLAGS);
    const ekfItem = (bit: number, name: string, why: string): Cell => {
      if (ekfFlags === null) return cell(name, '—', 'unknown', why);
      const ok = (ekfFlags & bit) !== 0;
      return cell(name, ok ? '正常' : '未收敛', ok ? 'ok' : 'bad', why);
    };
    const ekfCells2: Cell[] = [
      ekfItem(1, '姿态', 'MAV_EKF_STATUS_FLAG_ATTITUDE'),
      ekfItem(2, '水平速度', 'MAV_EKF_STATUS_FLAG_VELOCITY_HORIZ'),
      ekfItem(16, '绝对水平位置', '需要 GPS/视觉定位；没有就只能在手动/自稳模式飞'),
      ekfItem(32, '绝对高度', '气压计或 GPS 高度是否可信')
    ];
    // 检验比不能用 zeroIsMissing：0 是**合法值**（测量与 EKF 解完全一致），
    // 把它当缺失会让最健康的状态显示成「—」。
    const vr = read(v, F_EKF_VR);
    const ph = read(v, F_EKF_PH);
    const ekfCells: Cell[] = [
      ...ekfCells2,
      cell(
        '速度检验比',
        fmt(vr, 2),
        vr === null ? 'unknown' : vr > 1 ? 'bad' : vr > 0.8 ? 'warn' : 'ok',
        '创新检验比：0 = 完全一致，1 = 滤波器拒绝该测量的阈值'
      ),
      cell(
        '位置检验比',
        fmt(ph, 2),
        ph === null ? 'unknown' : ph > 1 ? 'bad' : ph > 0.8 ? 'warn' : 'ok',
        '创新检验比：>1 表示水平位置测量已被拒绝'
      )
    ];

    // ---- 振动 ----
    const vx = zeroIsMissing(read(v, F_VIBE_X));
    const vy = zeroIsMissing(read(v, F_VIBE_Y));
    const vz = zeroIsMissing(read(v, F_VIBE_Z));
    const vmax = Math.max(vx ?? 0, vy ?? 0, vz ?? 0);
    const vibeCells: Cell[] = [
      cell('X', fmt(vx, 1), vx === null ? 'unknown' : vx > 30 ? 'bad' : vx > 20 ? 'warn' : 'ok', ''),
      cell('Y', fmt(vy, 1), vy === null ? 'unknown' : vy > 30 ? 'bad' : vy > 20 ? 'warn' : 'ok', ''),
      cell('Z', fmt(vz, 1), vz === null ? 'unknown' : vz > 30 ? 'bad' : vz > 20 ? 'warn' : 'ok', ''),
      cell(
        '峰值',
        fmt(vmax, 1, ' m/s²'),
        vmax > 30 ? 'bad' : vmax > 20 ? 'warn' : 'ok',
        '超过 30 需要做减振（官方建议）'
      )
    ];

    // ---- 导航 ----
    const hd = read(v, F_HOME_DIST);
    const wd = read(v, F_WP_DIST);
    const wi = read(v, F_WP_INDEX);
    const navCells: Cell[] = [
      cell('离 home', fmt(hd, 0, ' m'), 'ok', ''),
      cell('离航点', fmt(wd, 0, ' m'), 'ok', ''),
      cell('航点序号', wi === null ? '—' : String(Math.round(wi)), 'ok', '自动模式下当前目标')
    ];

    // ---- 环境 ----
    const temp = read(v, F_TEMP);
    const rssi = read(v, F_RC_RSSI);
    const envCells: Cell[] = [
      cell('温度', fmt(temp, 0, ' °C'), 'ok', '飞控板载传感器'),
      cell('遥控 RSSI', fmt(rssi, 0, '%'), rssi === null ? 'unknown' : rssi < 30 ? 'warn' : 'ok', '来自 RC 通道'),
      cell('气压', fmt(zeroIsMissing(read(v, F_PRESS)), 1, ' hPa'), 'ok', 'SCALED_PRESSURE.press_abs'),
      cell('气压高度', fmt(read(v, F_PRESS_ALT), 1, ' m'), 'ok', '按国际标准大气换算，不是 EKF 高度')
    ];

    // ---- 飞控内部 ----
    const load = read(v, F_LOAD);
    const health = read(v, F_SENS_HEALTH);
    const present = read(v, F_SENS_PRESENT);
    const drop = read(v, F_DROP);
    const errSum = (read(v, F_ERR1) ?? 0) + (read(v, F_ERR2) ?? 0) + (read(v, F_ERR3) ?? 0) + (read(v, F_ERR4) ?? 0);
    // 哪些传感器报了不健康：present 里有、health 里没有的那些位
    /**
     * 逐项健康判断，但**先自检飞控有没有按标准语义填这三个位掩码**。
     *
     * PX4 实测：present = 0x400B（陀螺/加速度/气压/XY位置），
     * health = 0x03200E00（位 9/10/11/21/22/25）—— 两者**完全不相交**。
     * 按「present 有、health 没有 = 异常」去判，PX4 上会一路报「陀螺/加速度/气压异常」，
     * 而飞机其实一切正常。ArduPilot 是按标准填的，所以这个判断对它有效。
     *
     * 现在的规则：
     *   present ∩ health == 0 且 present != 0  → 认为该固件不提供逐项健康，只显示「未提供」；
     *   否则按标准语义列出异常项。
     */
    const healthUsable = health !== null && present !== null && present !== 0 && (health & present) !== 0;
    const unhealthy = !healthUsable
      ? []
      : SENSOR_BITS.filter((s) => (present & s.bit) !== 0 && (health & s.bit) === 0).map((s) => s.name);
    const sysCells: Cell[] = [
      cell(
        'CPU 占用',
        fmt(load, 0, '%'),
        load === null ? 'unknown' : load > 90 ? 'bad' : load > 75 ? 'warn' : 'ok',
        'SYS_STATUS.load（千分比）—— 飞控主循环负载'
      ),
      cell(
        '传感器',
        health === null
          ? '—'
          : !healthUsable
            ? '未提供逐项健康'
            : unhealthy.length === 0
              ? '全部正常'
              : unhealthy.join('、') + ' 异常',
        health === null ? 'unknown' : !healthUsable ? 'unknown' : unhealthy.length === 0 ? 'ok' : 'bad',
        healthUsable
          ? 'SYS_STATUS 的健康位：只检查飞控声明存在（present）的那些传感器'
          : '健康位掩码与 present 不重叠，无法逐项判断'
      ),
      cell(
        '丢包率',
        fmt(drop, 2, '%'),
        drop === null ? 'unknown' : drop > 10 ? 'bad' : drop > 3 ? 'warn' : 'ok',
        '飞控统计的 MAVLink 下行丢包'
      ),
      cell(
        '错误计数',
        health === null ? '—' : String(Math.round(errSum)),
        errSum > 0 ? 'warn' : 'ok',
        'SYS_STATUS.errors_count1~4 之和（飞控自检报的异常次数）'
      )
    ];

    blocks = [
      { title: '链路', cells: linkCells },
      { title: '飞控', cells: sysCells },
      { title: '电池', cells: battCells },
      { title: 'GPS', cells: gpsCells },
      { title: 'EKF', cells: ekfCells },
      { title: '振动', cells: vibeCells },
      { title: '导航', cells: navCells },
      { title: '环境', cells: envCells }
    ];
  }

  /** 顶部的总体判断：任一 bad 就红，有 warn 就黄 */
  const overall = $derived.by(() => {
    let bad = 0;
    let warn = 0;
    let unknown = 0;
    for (const b of blocks) {
      for (const c of b.cells) {
        if (c.level === 'bad') bad++;
        else if (c.level === 'warn') warn++;
        else if (c.level === 'unknown') unknown++;
      }
    }
    if (bad > 0) return { text: bad + ' 项异常', cls: 'bad' };
    if (warn > 0) return { text: warn + ' 项注意', cls: 'warn' };
    if (unknown > 0) return { text: unknown + ' 项无数据', cls: 'unknown' };
    return { text: '全部正常', cls: 'ok' };
  });

  let armed = $state(false);
  let mode = $state(-1);
  let sys = $state(-1);
  let seen = $state(false);
  /** 当前固件（HEARTBEAT.autopilot）。-1 = 还没收到心跳；模式名/颜色都要按它选表 */
  let ap = $state(AUTOPILOT_UNKNOWN);

  onMount(() => {
    const timer = window.setInterval(() => {
      commit();
      rebuild();
      const v = get();
      seen = hasSeen(F_CUSTOM_MODE);
      ap = readAutopilot();
      if (seen) {
        armed = v[F_ARMED]! > 0.5;
        mode = Math.round(v[F_CUSTOM_MODE]!);
        sys = Math.round(v[F_SYS_STATUS]!);
      }
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  });
</script>

<div class="ov">
  <div class="top">
    <span class="mode" style:color={modeColor(ap, mode)}>{seen ? modeName(ap, mode) : '—'}</span>
    <span class="pill" class:on={armed}>{armed ? '已解锁' : '未解锁'}</span>
    {#if seen}<span class="dim">{sysStatusName(sys)}</span>{/if}
    <span class="grow"></span>
    <span class="overall {overall.cls}">{overall.text}</span>
  </div>

  <div class="grid">
    {#each blocks as b (b.title)}
      <div class="blk">
        <div class="bt">{b.title}</div>
        {#each b.cells as c (c.label)}
          <div class="cell" title={c.hint}>
            <span class="lbl">{c.label}</span>
            <span class="val {c.level}">{c.value}</span>
          </div>
        {/each}
      </div>
    {/each}
  </div>
</div>

<style>
  .ov {
    height: 100%;
    overflow: auto;
    padding: 8px;
    font-size: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .top {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .mode {
    font-size: 18px;
    font-weight: 600;
  }
  .pill {
    padding: 1px 8px;
    border-radius: 3px;
    background: #1d2a36;
    color: #8aa4bb;
    font-size: 11px;
  }
  .pill.on {
    background: #3a1d1d;
    color: #ff9b9b;
  }
  .dim {
    color: #5d7486;
    font-size: 11px;
  }
  .grow {
    flex: 1;
  }
  .overall {
    font-size: 11px;
    padding: 1px 8px;
    border-radius: 3px;
  }
  .overall.ok {
    background: #12301f;
    color: #8ee9b0;
  }
  .overall.warn {
    background: #2a2113;
    color: #ffc861;
  }
  .overall.bad {
    background: #3a1d1d;
    color: #ff9b9b;
  }
  .overall.unknown {
    background: #1d2a36;
    color: #8aa4bb;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr));
    gap: 6px;
  }
  .blk {
    background: #0b131a;
    border: 1px solid #16222d;
    border-radius: 4px;
    padding: 6px 8px;
  }
  .bt {
    font-size: 11px;
    color: #5d7486;
    margin-bottom: 4px;
  }
  .cell {
    display: flex;
    justify-content: space-between;
    gap: 6px;
    line-height: 1.6;
  }
  .lbl {
    color: #8aa4bb;
  }
  .val {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .val.ok {
    color: #35d07f;
  }
  .val.warn {
    color: #ffb020;
  }
  .val.bad {
    color: #ff6b6b;
  }
  .val.unknown {
    color: #5d7486;
  }
  /* ---- 窄屏（横屏手机）----
     414 px 宽的面板里，11rem 的列只能排一列，每块之间 6 px 空隙 + 1.6 行高
     一屏就只剩三行。压到 8.5rem 两列、行高 1.35，能多看一半。 */
  @media (max-width: 1100px), (max-height: 700px) {
    .grid {
      grid-template-columns: repeat(auto-fill, minmax(8.5rem, 1fr));
      gap: 4px;
    }
    .blk {
      padding: 4px 6px;
    }
    .bt {
      font-size: 11px;
      margin-bottom: 2px;
    }
    .cell {
      line-height: 1.35;
    }
  }
</style>

<script lang="ts">
  /**
   * 状态总览：一屏看完"这架飞机现在能不能飞"。
   *
   * 对应 MP 的 Flight Data 页顶部那排状态栏，但做得更密——MP 是分散在多个角落，
   * 这里按**健康度**分组，每项带阈值判定，超限就变红/变黄。
   *
   * 阈值来源（写在这里，免得以后有人问"为什么 6 颗星"）：
   *   GPS 星数      < 6      ArduPilot 默认 GPS_HDOP_GOOD 与 EKF 的最低要求
   *   电池单节      < 3.5 V  3S/4S 通用的低压告警线（按 4S 计，见 CELL_COUNT）
   *   EKF 速度比    > 0.8    接近 1.0 表示 EKF 不信任速度估计，会拒绝解锁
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
  /** 电池节数。TODO(unknown-spec)：应该从 BATT_CELLS 参数读，先按 4S 估 */
  const CELL_COUNT = 4;

  const F_HEARTBEAT_AGE = FIELDS_BY_NAME.get('heartbeat_age')!.id;
  const F_GPS_FIX = FIELDS_BY_NAME.get('gps_fix')!.id;
  const F_GPS_SATS = FIELDS_BY_NAME.get('gps_sats')!.id;
  const F_GPS_EPH = FIELDS_BY_NAME.get('gps_eph')!.id;
  const F_EKF_VR = FIELDS_BY_NAME.get('ekf_vel_ratio')!.id;
  const F_EKF_PH = FIELDS_BY_NAME.get('ekf_pos_horiz')!.id;
  const F_VIBE_X = FIELDS_BY_NAME.get('vibe_x')!.id;
  const F_VIBE_Y = FIELDS_BY_NAME.get('vibe_y')!.id;
  const F_VIBE_Z = FIELDS_BY_NAME.get('vibe_z')!.id;
  const F_HOME_DIST = FIELDS_BY_NAME.get('home_dist')!.id;
  const F_WP_DIST = FIELDS_BY_NAME.get('wp_dist')!.id;
  const F_WP_INDEX = FIELDS_BY_NAME.get('wp_index')!.id;
  const F_TEMP = FIELDS_BY_NAME.get('temp')!.id;
  const F_RC_RSSI = FIELDS_BY_NAME.get('rc_rssi')!.id;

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
    const perCell = volt === null ? null : volt / CELL_COUNT;
    const battCells: Cell[] = [
      cell(
        '电压',
        fmt(volt, 2, ' V'),
        perCell === null ? 'unknown' : perCell < 3.4 ? 'bad' : perCell < 3.6 ? 'warn' : 'ok',
        volt === null
          ? '没有收到电压（飞控可能没配电池监测）'
          : '单节约 ' + perCell!.toFixed(2) + ' V（按 ' + CELL_COUNT + 'S 估）'
      ),
      cell('电流', fmt(curr, 1, ' A'), 'ok', '实时放电电流'),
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
        'HDOP 换算的水平误差估计'
      )
    ];

    // ---- EKF ----
    const vr = zeroIsMissing(read(v, F_EKF_VR));
    const ph = zeroIsMissing(read(v, F_EKF_PH));
    const ekfCells: Cell[] = [
      cell(
        '速度比',
        fmt(vr, 2),
        vr === null ? 'unknown' : vr > 0.9 ? 'bad' : vr > 0.8 ? 'warn' : 'ok',
        '接近 1.0 表示 EKF 不信任速度估计'
      ),
      cell(
        '水平位置',
        fmt(ph, 2, ' m'),
        ph === null ? 'unknown' : ph > 2 ? 'bad' : ph > 1 ? 'warn' : 'ok',
        'EKF 自估的位置不确定度'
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
        '超过 30 需要做减振（ArduPilot 官方建议）'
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
      cell('遥控 RSSI', fmt(rssi, 0, '%'), rssi === null ? 'unknown' : rssi < 30 ? 'warn' : 'ok', '来自 RC 通道')
    ];

    blocks = [
      { title: '链路', cells: linkCells },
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
</style>

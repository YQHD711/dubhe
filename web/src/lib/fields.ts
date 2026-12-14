/**
 * frames.md §3 字段字典，原样抄录（id / name / unit）。
 *
 * 铁律：内部一律 SI —— 角度 rad、距离 m、速度 m/s、电压 V、电流 A。
 * 原始消息单位只在注释里保留，转换发生在 telemetry crate，前端**不要再转**。
 *
 * 注意 PITFALLS B2/B4：同样的物理量在不同 MAVLink 消息里单位不同
 * （高度 mm / m，角度 rad / deg / cdeg），这里只记录**归一后**的单位。
 */

export interface FieldInfo {
  readonly id: number;
  readonly name: string;
  readonly unit: string;
}

/** 1..78，顺序与 frames.md §3 表格一致。**改后端字段表必须同步这里**——
 *  这是前端唯一的一份硬编码副本，缺一项只会让对应格显示「—」，不会崩。 */
export const FIELDS: readonly FieldInfo[] = [
  { id: 1, name: 'roll', unit: 'rad' }, //                     ATTITUDE.roll (rad)
  { id: 2, name: 'pitch', unit: 'rad' }, //                    ATTITUDE.pitch (rad)
  { id: 3, name: 'yaw', unit: 'rad' }, //                      ATTITUDE.yaw (rad)
  { id: 4, name: 'rollspeed', unit: 'rad/s' }, //               ATTITUDE.rollspeed
  { id: 5, name: 'pitchspeed', unit: 'rad/s' }, //              ATTITUDE.pitchspeed
  { id: 6, name: 'yawspeed', unit: 'rad/s' }, //                ATTITUDE.yawspeed
  { id: 7, name: 'lat', unit: 'deg' }, //                      GLOBAL_POSITION_INT.lat (deg x 1e7)
  { id: 8, name: 'lon', unit: 'deg' }, //                      GLOBAL_POSITION_INT.lon (deg x 1e7)
  { id: 9, name: 'alt_msl', unit: 'm' }, //                    GLOBAL_POSITION_INT.alt (毫米)
  { id: 10, name: 'alt_rel', unit: 'm' }, //                   GLOBAL_POSITION_INT.relative_alt (毫米)
  { id: 11, name: 'vx', unit: 'm/s' }, //                      GLOBAL_POSITION_INT.vx (厘米/秒)
  { id: 12, name: 'vy', unit: 'm/s' }, //                      GLOBAL_POSITION_INT.vy (厘米/秒)
  { id: 13, name: 'vz', unit: 'm/s' }, //                      GLOBAL_POSITION_INT.vz (厘米/秒)
  { id: 14, name: 'hdg', unit: 'deg' }, //                     GLOBAL_POSITION_INT.hdg (厘度)
  { id: 15, name: 'groundspeed', unit: 'm/s' }, //             VFR_HUD.groundspeed (m/s)
  { id: 16, name: 'airspeed', unit: 'm/s' }, //                VFR_HUD.airspeed (m/s)
  { id: 17, name: 'throttle', unit: '%' }, //                  VFR_HUD.throttle (0-100)
  { id: 18, name: 'climb', unit: 'm/s' }, //                   VFR_HUD.climb (m/s)
  { id: 19, name: 'heading', unit: 'deg' }, //                 VFR_HUD.heading (deg)
  { id: 20, name: 'alt_vfr', unit: 'm' }, //                   VFR_HUD.alt (m)
  { id: 21, name: 'battery_voltage', unit: 'V' }, //           SYS_STATUS.voltage_battery (毫伏)
  { id: 22, name: 'battery_current', unit: 'A' }, //           SYS_STATUS.current_battery (厘安, -1 = 未知)
  { id: 23, name: 'battery_remaining', unit: '%' }, //         SYS_STATUS.battery_remaining (-1 = 未知)
  { id: 24, name: 'load', unit: '%' }, //                      SYS_STATUS.load (d%)
  { id: 25, name: 'voltage_2', unit: 'V' }, //                 SYS_STATUS.voltage_battery_2 (mV) (ext)
  { id: 26, name: 'current_2', unit: 'A' }, //                 SYS_STATUS.current_battery_2 (cA)
  { id: 27, name: 'gps_fix', unit: '-' }, //                   GPS_RAW_INT.fix_type (enum)
  { id: 28, name: 'gps_sats', unit: '-' }, //                  GPS_RAW_INT.satellites_visible
  { id: 29, name: 'gps_eph', unit: 'm' }, //                   GPS_RAW_INT.eph (厘米)
  { id: 30, name: 'gps_epv', unit: 'm' }, //                   GPS_RAW_INT.epv (厘米)
  { id: 31, name: 'gps_lat', unit: 'deg' }, //                 GPS_RAW_INT.lat (deg x 1e7)
  { id: 32, name: 'gps_lon', unit: 'deg' }, //                 GPS_RAW_INT.lon (deg x 1e7)
  { id: 33, name: 'gps_alt', unit: 'm' }, //                   GPS_RAW_INT.alt (毫米)
  { id: 34, name: 'gps_vel', unit: 'm/s' }, //                 GPS_RAW_INT.vel (厘米/秒)
  { id: 35, name: 'gps_cog', unit: 'deg' }, //                 GPS_RAW_INT.cog (厘度)
  { id: 36, name: 'armed', unit: '0/1' }, //                   HEARTBEAT.base_mode & 0x80
  { id: 37, name: 'custom_mode', unit: '-' }, //               HEARTBEAT.custom_mode
  { id: 38, name: 'system_status', unit: '-' }, //             HEARTBEAT.system_status (enum)
  { id: 39, name: 'autopilot', unit: '-' }, //                 HEARTBEAT.autopilot (enum)
  { id: 40, name: 'heartbeat_age', unit: 's' }, //             本地计算
  { id: 41, name: 'link_quality', unit: '%' }, //              本地计算
  { id: 42, name: 'attitude_age', unit: 's' }, //              本地计算
  // 保留：字符串无法进 f32 帧，走控制帧 status.mode
  { id: 43, name: 'mode_name', unit: '-' }, //                 TODO(unknown-spec) 占位，恒为 0
  { id: 44, name: 'press_abs', unit: 'hPa' }, //               SCALED_PRESSURE.press_abs
  { id: 45, name: 'press_alt', unit: 'm' }, //                 barometric formula 反算
  { id: 46, name: 'temp', unit: '°C' }, //                     SCALED_PRESSURE.temperature (厘摄氏度)
  // 47/48 来自 EKF_STATUS_REPORT 的 velocity_variance / pos_horiz_variance。
  // **字段名里的 variance 是 MAVLink 的历史误称**：ArduPilot 的 getVariances() 实际
  // 返回 sqrtF(velTestRatio)，即「创新检验比」——0 = 测量与 EKF 解完全一致，
  // 1 = 滤波器能接受的最大不一致（超过即拒绝该测量）。量纲为 1，不是方差、也不是米。
  { id: 47, name: 'ekf_vel_ratio', unit: '-' }, //             EKF 速度创新检验比
  { id: 48, name: 'ekf_pos_horiz', unit: '-' }, //            EKF 水平位置创新检验比
  { id: 49, name: 'vibe_x', unit: 'm/s²' }, //                  VIBRATION.vibration_x
  { id: 50, name: 'vibe_y', unit: 'm/s²' }, //                  VIBRATION.vibration_y
  { id: 51, name: 'vibe_z', unit: 'm/s²' }, //                  VIBRATION.vibration_z
  { id: 52, name: 'rc_rssi', unit: '%' }, //                   RC_CHANNELS.rssi
  { id: 53, name: 'home_dist', unit: 'm' }, //                 本地计算
  { id: 54, name: 'home_alt', unit: 'm' }, //                  HOME_POSITION.altitude (毫米)
  { id: 55, name: 'wp_dist', unit: 'm' }, //                   NAV_CONTROLLER_OUTPUT.wp_dist
  { id: 56, name: 'wp_index', unit: '-' }, //                  MISSION_CURRENT.seq
  { id: 57, name: 'sats_visible', unit: '-' }, //              同 28（历史别名，保留占位）
  { id: 58, name: 'ekf_flags', unit: 'bitmask' }, //           EKF_STATUS_REPORT.flags
  { id: 59, name: 'power_status', unit: 'bitmask' }, //        POWER_STATUS.flags
  { id: 60, name: 'clocksync_offset', unit: 's' }, //          TODO(unknown-spec) 占位，恒为 0
  { id: 61, name: 'batt_temp', unit: '°C' }, //                BATTERY_STATUS.temperature (厘摄氏度)
  { id: 62, name: 'batt_cell_max', unit: 'V' }, //             BATTERY_STATUS.voltages 最大值 (毫伏)
  { id: 63, name: 'batt_cell_min', unit: 'V' }, //             BATTERY_STATUS.voltages 最小值 (毫伏)
  { id: 64, name: 'batt_mah', unit: 'mAh' }, //                BATTERY_STATUS.current_consumed
  { id: 65, name: 'sens_health', unit: 'bitmask' }, //         SYS_STATUS.onboard_control_sensors_health
  { id: 66, name: 'drop_rate', unit: '%' }, //                 SYS_STATUS.drop_rate_comm (c%)
  { id: 67, name: 'err1', unit: '-' }, //                      SYS_STATUS.errors_count1
  { id: 68, name: 'err2', unit: '-' }, //                      SYS_STATUS.errors_count2
  { id: 69, name: 'err3', unit: '-' }, //                      SYS_STATUS.errors_count3
  { id: 70, name: 'err4', unit: '-' }, //                      SYS_STATUS.errors_count4
  { id: 71, name: 'sens_present', unit: 'bitmask' }, //        SYS_STATUS.onboard_control_sensors_present
  { id: 72, name: 'sens_enabled', unit: 'bitmask' }, //        SYS_STATUS.onboard_control_sensors_enabled
  // 73~78：PX4 上有数据、以前没进快照的那批（见 proto/frames.md §3.1/§3.2）
  { id: 73, name: 'landed_state', unit: '-' }, //              EXTENDED_SYS_STATE.landed_state（0未知/1地面/2空中/3起飞/4降落）
  { id: 74, name: 'est_pos_vert_ratio', unit: '-' }, //        ESTIMATOR_STATUS.pos_vert_ratio
  { id: 75, name: 'est_pos_horiz_acc', unit: 'm' }, //         ESTIMATOR_STATUS.pos_horiz_accuracy（1σ）
  { id: 76, name: 'est_pos_vert_acc', unit: 'm' }, //          ESTIMATOR_STATUS.pos_vert_accuracy（1σ）
  { id: 77, name: 'local_dist', unit: 'm' }, //                LOCAL_POSITION_NED → hypot(x,y)，相对 EKF 原点
  { id: 78, name: 'local_up', unit: 'm' } //                   LOCAL_POSITION_NED.z 取反，相对 EKF 原点向上为正
];

/** 名字 → 字段定义。**改字段名时这里会自动跟上**，不再靠各处硬编码 id。 */
export const FIELDS_BY_NAME = new Map(FIELDS.map((f) => [f.name, f]));

/**
 * 真正还没实现的字段——UI 上必须能容忍它们恒为 0。
 *
 * 47/48 曾在这里，但它们早已由 `EKF_STATUS_REPORT` 填入真实值（见上方注释）。
 * 留在占位名单里会让字段表面板给它们打星号、鼠标悬停说「语义未定，恒为 0 属正常」，
 * 而状态总览又在拿这两个数判红绿——同一份数据两处说法相反。
 */
export const UNKNOWN_SPEC_IDS: ReadonlySet<number> = new Set([43, 60]);

const BY_ID: Map<number, FieldInfo> = new Map(FIELDS.map((f) => [f.id, f]));

export function fieldInfo(id: number): FieldInfo | undefined {
  return BY_ID.get(id);
}

export function fieldName(id: number): string {
  return BY_ID.get(id)?.name ?? 'field_' + id;
}

export function fieldUnit(id: number): string {
  return BY_ID.get(id)?.unit ?? '';
}

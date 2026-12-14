/**
 * 字段与消息名的中文词典（纯数据 + 纯函数）。
 *
 * ## 为什么单独一份，不塞进 enums.ts / glossary.ts
 *
 * 那两份是**固件文档里的英文**（参数名、枚举值），由翻译流水线批量产出、按出现次数覆盖率考核。
 * 这里翻译的是**我们自己发明的名字**（frames.md §3 的 78 个 field name、raw 通道里的
 * MAVLink 消息名），固件文档里根本没有这些字符串，流水线抓不到。
 * 而这一层的量很小且有硬边界（78 + 几十条），手写并逐条审比机翻可靠。
 *
 * ## 术语来源
 *
 * roll/pitch/yaw 一律按 `data/i18n/zh/review.md` §1 权威术语表：**横滚 / 俯仰 / 偏航**
 * （禁用「卷」「滚动」「音高」「偏摆」）。其余沿用 StatusPanel 已在用的说法
 * （地速 / 空速 / 航向 / 油门 / 海拔 / 离 home / 航点序号 / 遥控 RSSI），
 * 避免同一份数据在两个面板里叫两个名字。
 *
 * ## 键是什么
 *
 * 键是 `web/src/lib/fields.ts` 里的**英文 name**（与 frames.md §3 一致），不是 id。
 * 与项目里其它词典的约定相同：按原文字符串做键，换个语言文件就能直接复用。
 */

import type { Lang } from './display.ts';

/** field name（英文）→ 中文短名。长度控制在 10 字以内，曲线芯片与下拉都放得下 */
export const FIELD_ZH: Readonly<Record<string, string>> = {
  roll: '横滚角',
  pitch: '俯仰角',
  yaw: '偏航角',
  rollspeed: '横滚角速度',
  pitchspeed: '俯仰角速度',
  yawspeed: '偏航角速度',
  lat: '纬度',
  lon: '经度',
  alt_msl: '海拔',
  alt_rel: '相对起飞高度',
  vx: '北向速度',
  vy: '东向速度',
  vz: '垂向速度',
  hdg: '航向',
  groundspeed: '地速',
  airspeed: '空速',
  throttle: '油门',
  climb: '爬升率',
  // 19/20 与 14/9 是同一物理量的第二个来源（VFR_HUD），加后缀区分，
  // 否则下拉里会出现两条一模一样的「航向」，用户无法判断该选哪个。
  heading: '航向（仪表）',
  alt_vfr: '海拔（仪表）',
  battery_voltage: '电池电压',
  battery_current: '电池电流',
  battery_remaining: '剩余电量',
  load: '飞控负载',
  voltage_2: '第二电池电压',
  current_2: '第二电池电流',
  gps_fix: '定位类型',
  gps_sats: '卫星数',
  gps_eph: '水平定位精度',
  gps_epv: '垂直定位精度',
  gps_lat: 'GPS 纬度',
  gps_lon: 'GPS 经度',
  gps_alt: 'GPS 海拔',
  gps_vel: 'GPS 地速',
  gps_cog: '航迹方位角',
  armed: '解锁状态',
  custom_mode: '飞行模式号',
  system_status: '系统状态',
  autopilot: '飞控类型',
  heartbeat_age: '心跳间隔',
  link_quality: '链路质量',
  attitude_age: '姿态延迟',
  mode_name: '模式名（占位）',
  press_abs: '气压',
  press_alt: '气压高度',
  temp: '板载温度',
  ekf_vel_ratio: '速度检验比',
  ekf_pos_horiz: '水平位置检验比',
  vibe_x: 'X 轴振动',
  vibe_y: 'Y 轴振动',
  vibe_z: 'Z 轴振动',
  rc_rssi: '遥控 RSSI',
  home_dist: '离 home 距离',
  home_alt: 'home 海拔',
  wp_dist: '离航点距离',
  wp_index: '航点序号',
  sats_visible: '卫星数（别名）',
  ekf_flags: 'EKF 状态位',
  power_status: '电源状态位',
  clocksync_offset: '时钟偏移（占位）',
  batt_temp: '电池温度',
  batt_cell_max: '单节最高',
  batt_cell_min: '单节最低',
  batt_mah: '已耗容量',
  sens_health: '传感器健康',
  drop_rate: '丢包率',
  err1: '错误计数 1',
  err2: '错误计数 2',
  err3: '错误计数 3',
  err4: '错误计数 4',
  sens_present: '传感器在位',
  sens_enabled: '传感器启用',
  landed_state: '着陆状态',
  est_pos_vert_ratio: '垂直位置检验比',
  est_pos_horiz_acc: '水平位置精度',
  est_pos_vert_acc: '垂直位置精度',
  local_dist: '离原点距离',
  local_up: '相对原点高'
};

/**
 * MAVLink 消息名 → 中文。**只收常用的那些**。
 *
 * 不追求全覆盖：消息名是**协议标识符**，调协议、查 ArduPilot/PX4 源码、跟厂商对数
 * 都得用英文原名，全译反而添乱。所以覆盖到「曲线下拉里一眼能认出是哪类数据」即止，
 * 未收录的回退英文原文 —— 那是能用的，比硬造一个「姿态消息 2 号」强。
 */
export const MSG_ZH: Readonly<Record<string, string>> = {
  ATTITUDE: '姿态',
  ATTITUDE_QUATERNION: '姿态（四元数）',
  ATTITUDE_TARGET: '姿态目标',
  ALTITUDE: '高度',
  BATTERY_STATUS: '电池',
  DISTANCE_SENSOR: '测距',
  EKF_STATUS_REPORT: 'EKF 状态（APM）',
  ESTIMATOR_STATUS: 'EKF 状态（PX4）',
  EXTENDED_SYS_STATE: '扩展系统状态',
  FENCE_STATUS: '围栏状态',
  GLOBAL_POSITION_INT: '全局位置',
  GPS2_RAW: 'GPS2',
  GPS_RAW_INT: 'GPS',
  HEARTBEAT: '心跳',
  HOME_POSITION: 'home 位置',
  LOCAL_POSITION_NED: '本地位置 NED',
  MISSION_CURRENT: '当前航点',
  NAV_CONTROLLER_OUTPUT: '导航输出',
  ODOMETRY: '里程计',
  POWER_STATUS: '电源状态',
  RAW_IMU: '原始 IMU',
  RC_CHANNELS: '遥控通道',
  SCALED_IMU: 'IMU',
  SCALED_PRESSURE: '气压',
  SERVO_OUTPUT_RAW: '舵机 / 电机输出',
  SIMSTATE: '仿真状态',
  STATUSTEXT: '文本消息',
  SYS_STATUS: '系统状态',
  TIMESYNC: '时间同步',
  VFR_HUD: '飞行仪表',
  VIBRATION: '振动'
};

/**
 * 取字段中文名。**未收录回退英文原文**（与 pickName 的约定一致）：
 * 显示一个英文名，用户还能拿去搜；显示空串或者「未译」什么也做不了。
 */
export function fieldLabel(name: string, lang: Lang): string {
  if (lang === 'en') return name;
  return FIELD_ZH[name] ?? name;
}

/** 取消息中文名；未收录回退英文原文 */
export function msgLabel(msg: string, lang: Lang): string {
  if (lang === 'en') return msg;
  return MSG_ZH[msg] ?? msg;
}

/**
 * raw 通道字段的显示名：`消息中文名 · 字段原名`。
 *
 * **字段名一律保留英文**：它是 MAVLink 方言里的标识符（`servo1_raw`、`chan3_raw`），
 * 译成中文之后就再也对不上飞控源码和 QGC 的 Inspector 了。
 * 中文只加在消息名那一层，负责「一眼看出这是哪类数据」。
 */
export function rawFieldLabel(msg: string, field: string, lang: Lang): string {
  return msgLabel(msg, lang) + ' · ' + field;
}

/**
 * 枚举值 / 位掩码文字的中文化（L1：词典 + 模板规则）。
 *
 * ## 为什么不机翻
 *
 * pdef 与 px4-parameters 里共有 **1917 条不同的枚举文字**（出现 15816 次）。
 * 其中前 120 条就占了大半——而且它们是高度模板化的（Motor 1..32、Servo 1..8、
 * Channel 1..18、RC AUX 1..6、Yaw 45°/90°…）。对这些做整句机翻是浪费且不可控：
 * 通用模型会把 "trim" 译成"修剪"、把 "Armed" 译成"手臂"。
 *
 * 所以这里分三层，命中即返回：
 *   1. **词典**（本文件 ENUM）：人工译好的固定词条，全站复用；
 *   2. **规则**（RULES）：编号型模板，一条规则覆盖几十条；
 *   3. **原样**：没命中就保留英文——猜错比看不懂更糟。
 *
 * 专用缩写（GPS / RTL / EKF / DShot / MAVLink / IMU / ESC / PWM / RC …）**保留原文**，
 * 这些词在国内社区本来就是英文交流的，译成中文反而更难认。
 */

import { nameZh } from './glossary.ts';
// 翻译流水线的产物（JSON 是事实来源，本文件由 scripts/build-i18n.mjs 生成）
import { ZH_ENUMS, ZH_FIX_ENUMS } from './zh.generated.ts';

/** 人工词典：英文 → 中文。键区分大小写（pdef 里大小写是稳定的） */
export const ENUM: Readonly<Record<string, string>> = {
  // ---- 通用开关 ----
  Disabled: '禁用',
  Disable: '禁用',
  Enabled: '启用',
  Enable: '启用',
  None: '无',
  Normal: '正常',
  Default: '默认',
  Auto: '自动',
  Manual: '手动',
  Always: '始终',
  Never: '从不',
  On: '开',
  Off: '关',
  Yes: '是',
  No: '否',
  Unknown: '未知',
  Unassigned: '未指派',
  Unused: '未使用',
  Custom: '自定义',
  Reserved: '保留',
  Test: '测试',
  Testing: '测试中',
  Ready: '就绪',
  Active: '生效中',
  Inactive: '未生效',
  High: '高',
  Low: '低',
  Medium: '中',
  Fast: '快',
  Slow: '慢',
  Inverted: '反向',
  Reversed: '反向',
  Reversible: '可反转',

  // ---- 飞行模式 ----
  Stabilize: '自稳',
  Acro: '特技',
  AltHold: '定高',
  Loiter: '悬停',
  PosHold: '定点悬停',
  Brake: '刹车',
  Land: '降落',
  Circle: '绕圈',
  Drift: '漂移',
  Sport: '运动',
  Flip: '翻滚',
  AutoTune: '自动调参',
  Guided: '引导',
  Guided_NoGPS: '引导（无 GPS）',
  Avoid_ADSB: '避让 ADS-B',
  Throw: '抛飞',
  Follow: '跟随',
  ZigZag: '之字',
  SystemID: '系统辨识',
  Autonomous: '自主',
  Autorotate: '自转下滑',
  QStabilize: '垂起自稳',
  QHover: '垂起定高',
  QLoiter: '垂起悬停',
  QLand: '垂起降落',
  QRTL: '垂起返航',
  Position: '定点',
  Altitude: '定高',
  Offboard: '外部控制',
  Hold: '保持',
  Return: '返航',
  Mission: '任务',
  Takeoff: '起飞',
  Terminate: '终止',
  Emergency: '紧急',

  // ---- 失效保护动作 ----
  'Warn only': '仅告警',
  RTL: 'RTL',
  'SmartRTL or RTL': '智能返航或 RTL',
  'SmartRTL or Land': '智能返航或降落',
  'Brake or Land': '刹车或降落',
  'Auto DO_LAND_START/DO_RETURN_PATH_START or RTL': '自动（开始降落航线 / 开始返航路径）或 RTL',
  'Continue with mission': '继续执行任务',
  'Continue landing': '继续降落',
  Disarm: '上锁',
  'Disarm or Land': '上锁或降落',

  // ---- 输出功能（SERVOn_FUNCTION / PWM_MAIN_FUNCn）----
  'Landing Gear': '起落架',
  'Landing Gear Wheel': '起落架轮',
  Parachute: '降落伞',
  Gripper: '抓取器',
  'Constant Min': '恒定最小',
  'Constant Max': '恒定最大',
  'RC Roll': '遥控横滚',
  'RC Pitch': '遥控俯仰',
  'RC Throttle': '遥控油门',
  'RC Yaw': '遥控偏航',
  'RC Flaps': '遥控襟翼',
  'RC AUX 1': '遥控辅助 1',
  'RC AUX 2': '遥控辅助 2',
  'RC AUX 3': '遥控辅助 3',
  'RC AUX 4': '遥控辅助 4',
  'RC AUX 5': '遥控辅助 5',
  'RC AUX 6': '遥控辅助 6',
  'Gimbal Roll': '云台横滚',
  'Gimbal Pitch': '云台俯仰',
  'Gimbal Yaw': '云台偏航',
  'IC Engine Choke': '油机阻风门',
  'IC Engine Throttle': '油机油门',
  'IC Engine Starter': '油机启动器',
  'IC Engine Ignition': '油机点火',
  'Peripheral via Actuator Set 1': '外设（执行器组 1）',
  'Peripheral via Actuator Set 2': '外设（执行器组 2）',
  'Peripheral via Actuator Set 3': '外设（执行器组 3）',
  'Peripheral via Actuator Set 4': '外设（执行器组 4）',
  'Peripheral via Actuator Set 5': '外设（执行器组 5）',
  'Peripheral via Actuator Set 6': '外设（执行器组 6）',
  // ---- 舵机输出功能（2026-12 pdef 补全官方 128 项枚举后的中文词典）----
  BoostThrottle: '油门增压',
  CameraAperture: '相机光圈',
  CameraFocus: '相机对焦',
  CameraISO: '相机 ISO',
  CameraShutterSpeed: '相机快门速度',
  CameraTrigger: '相机快门触发',
  EngineRunEnable: '发动机运行使能',
  HeliRSC: '直升机主旋翼转速',
  HeliTailRSC: '直升机尾旋翼转速',
  ProfiLEDClock: 'ProfiLED 时钟',
  RCPassThru: '遥控直通',
  RatePitch: '角速度俯仰',
  RateRoll: '角速度横滚',
  RateThrust: '角速度推力',
  RateYaw: '角速度偏航',
  SERVOn_MAX: '舵机最大值',
  SERVOn_MIN: '舵机最小值',
  SERVOn_TRIM: '舵机微调',
  SprayerPump: '喷洒泵',
  SprayerSpinner: '喷洒转盘',
  ThrottleLeft: '左油门',
  ThrottleRight: '右油门',
  TiltMotorFrontLeft: '前左倾转电机',
  TiltMotorFrontRight: '前右倾转电机',
  'Winch Clutch': '绞盘离合器',

  // ---- 方向组合（机体轴斜向） ----
  'Forward-Right': '右前',
  'Forward-Left': '左前',
  'Back-Right': '右后',
  'Back-Left': '左后',

  // ---- 方向（六面校准、机体轴） ----
  Forward: '前',
  Back: '后',
  Up: '上',
  Down: '下',
  Left: '左',
  Right: '右',

  // ---- 罗盘 / 朝向 ----
  'No rotation': '不旋转',
  'Yaw 45°': '偏航 45°',
  'Yaw 90°': '偏航 90°',
  'Yaw 135°': '偏航 135°',
  'Yaw 180°': '偏航 180°',
  'Yaw 225°': '偏航 225°',
  'Yaw 270°': '偏航 270°',
  'Yaw 315°': '偏航 315°',
  'Roll 90°': '横滚 90°',
  'Roll 180°': '横滚 180°',
  'Roll 270°': '横滚 270°',
  'Pitch 90°': '俯仰 90°',
  'Pitch 180°': '俯仰 180°',
  'Pitch 270°': '俯仰 270°',

  // ---- 电池监视器 ----
  Analog: '模拟',
  'Analog Voltage Only': '仅模拟电压',
  'Analog Voltage and Current': '模拟电压与电流',
  'Digital Voltage and Current': '数字电压与电流',
  SMBus: 'SMBus',
  Bebop: 'Bebop',
  ESC: 'ESC',
  Sum: '总和',
  Other: '其他',

  // ---- 状态 / 硬件 ----
  Min: '最小',
  Max: '最大',
  'Medium (Default)': '中（默认）',
  Uninitialized: '未初始化',
  Alarm: '告警',
  Warning: '警告',
  Critical: '严重',
  'Not Used': '未使用',
  NoChange: '不改变',
  NoChange_: '不改变',
  'Raw Voltage': '原始电压',
  'Sag Compensated Voltage': '压降补偿电压',
  'Camera Trigger': '相机触发',
  Camera: '相机',
  Internal: '内置',
  'Transmitter Tuning': '发射机调谐',
  Powersave: '省电',
  Ratiometric: '比例式',

  // ---- 传感器 / 高度源 ----
  Baro: '气压计',
  RangeFinder: '测距仪',
  Rangefinder: '测距仪',
  Vision: '视觉',
  ExternalNav: '外部导航',
  Beacon: '信标',
  GPS: 'GPS',
  'GPS Baro': 'GPS + 气压计',
  'Baro GPS': '气压计 + GPS',

  // ---- 串口 / 总线功能 ----
  'TELEM 1': '数传 1',
  'TELEM 2': '数传 2',
  'TELEM 3': '数传 3',
  'TELEM/SERIAL 4': '数传/串口 4',
  'Wifi Port': 'Wi-Fi 口',
  'GPS 1': 'GPS 1',
  'GPS 2': 'GPS 2',
  'GPS 3': 'GPS 3',
  'Radio Controller': '遥控接收机',
  'RC Input': '遥控输入',
  'ESC Telemetry': '电调遥测',
  DroneCAN: 'DroneCAN',
  Scripting: '脚本',
  BLHeli: 'BLHeli',
  MAVLink: 'MAVLink',
  Console: '控制台',
  Periph: '外设',

  // ---- PID / 控制 ----
  Rate: '角速率环',
  Angle: '角度环',
  Acceleration: '加速度环'
};

/** 编号型模板：一条规则覆盖几十条编号文本 */
const RULES: Array<[RegExp, (m: RegExpExecArray) => string]> = [
  [/^Motor ?(\d+)$/, (m) => '电机 ' + m[1]],
  [/^Servo ?(\d+)$/, (m) => '舵机 ' + m[1]],
  [/^Channel ?(\d+)$/, (m) => '通道 ' + m[1]],
  [/^AUX ?(\d+)$/, (m) => '辅助 ' + m[1]],
  [/^AUXOUT(\d+)$/, (m) => '辅助输出 ' + m[1]],
  [/^UART ?(\d+)$/, (m) => 'UART ' + m[1]],
  [/^Serial ?(\d+)$/, (m) => '串口 ' + m[1]],
  [/^PWM ?(\d+)$/, (m) => 'PWM ' + m[1]],
  [/^PPM ?(\d+)$/, (m) => 'PPM ' + m[1]],
  [/^relay ?(\d+)$/i, (m) => '继电器 ' + m[1]],
  [/^Relay ?(\d+)$/, (m) => '继电器 ' + m[1]],
  [/^MainOut ?(\d+)$/, (m) => '主输出 ' + m[1]],
  [/^Main ?(\d+)$/, (m) => '主输出 ' + m[1]],
  [/^IO ?(\d+)$/, (m) => 'IO 输出 ' + m[1]]
];

/** 专用缩写：即使没命中词典也保留原文（不译成中文） */
const KEEP_AS_IS =
  /^(GPS|RTL|EK[F0-9]|IMU|ESC|PWM|PPM|SBUS|CRSF|DSHOT|DShot|MAVLink|DroneCAN|CAN|I2C|SPI|UART|ADC|PDOP|HDOP|RTK|RTCM|NTRIP|GGA|PID|ACRO|LOITER|AUTO)$/i;

/** 枚举文字 → 中文。未命中返回原文（**不猜**）。 */
export function enumZh(en: string): string {
  const s = en.trim();
  if (s === '') return s;
  // 顺序：审校修正 → 手写词典 → 批量初稿 → 模板规则 → 原样/词级回退。
  // 「人工校准压机器初稿」是硬规则：批量翻译再全，也不能静默覆盖手写里核对过的词条；
  // 而审校修正（fixes.json）单独排最前，让 review 的结论能压住手写里的错译。
  const fixed = ZH_FIX_ENUMS[s];
  if (fixed !== undefined) return fixed;
  const hit = ENUM[s];
  if (hit !== undefined) return hit;
  const zh = ZH_ENUMS[s];
  if (zh !== undefined) return zh;
  for (const [re, fn] of RULES) {
    const m = re.exec(s);
    if (m !== null) return fn(m);
  }
  if (KEEP_AS_IS.test(s)) return s;
  // 组合枚举（"Roll 180°, Yaw 45°"、"Medium (Default)" 这类）走词级术语表：
  // 一条 "Roll/Pitch/Yaw + 角度" 的规则就能覆盖几十条组合，不必逐条登记。
  // nameZh 自带「中文比例不足就保留原文」的保护，不会产出半英半中的怪句子。
  return nameZh(s);
}

/**
 * 下拉列表用：中文 + 原文对照。
 *
 * 原文必须留着——用户要拿英文名去搜官方文档 / 论坛，也要拿它跟固件源码对。
 * 译文与原文相同（缩写、未命中）时只显示一次，不做无意义的「GPS（GPS）」。
 */
export function enumZhPair(en: string): string {
  const zh = enumZh(en);
  const s = en.trim();
  if (zh === s) return s;
  return zh + '（' + s + '）';
}

/** 词典里刻意保留原文的条目（硬件专名、协议名），不算「漏译」 */
const KEPT_VALUES: ReadonlySet<string> = new Set(
  Object.entries(ENUM)
    .filter(([k, v]) => k === v)
    .map(([k]) => k)
    .concat(['BB Blue GP0 pin 3', 'BB Blue GP0 pin 4', 'BB Blue GP0 pin 5', 'BB Blue GP0 pin 6'])
);

/**
 * 是否是「有意保留原文」——缩写、协议名、硬件引脚名。
 *
 * 覆盖率统计必须把它算作「已处理」，否则 RTL（出现 48 次）会被当成漏译，
 * 逼着人把它译成「返航模式」——那样反而更难认。
 */
export function isKept(en: string): boolean {
  const s = en.trim();
  // PX4 / BeagleBone 的硬件专名（PX4IO Relay2、BBB Blue GP0 pin 3 …）：
  // 译成中文反而对不上板子丝印与官方文档，一律保留
  return (
    KEPT_VALUES.has(s) ||
    KEEP_AS_IS.test(s) ||
    /^(EXT|AUX|UART|TELEM|GPS|PWM|SERIAL)[0-9 ]*$/i.test(s) ||
    /^(PX4|BBB|Pixhawk|Pixracer|Pixhawk2|APM2|SITL|MSP|UAVCAN|SBP)/i.test(s)
  );
}
/** 是否已本地化（给覆盖率统计与门禁用） */
export function isLocalized(en: string): boolean {
  return enumZh(en) !== en.trim();
}

/**
 * 参数名（human_name）的中文化：术语表 + 词级替换。
 *
 * ## 为什么是"术语表 + 词级"而不是整句翻译
 *
 * pdef 里的 human_name 是**固件开发者写的短句**（"Roll channel"、
 * "Compass offsets in milligauss on the X axis"、"RC trim PWM"），而且高度重复：
 * roll / pitch / yaw / min / max / channel / offset 这些词占了对半。
 *
 * 所以只要一份术语表 + 词级替换，绝大多数条目就能读懂，而且是**可预测的**——
 * 同一术语永远译成同一个词，不会这次是"横滚"下次是"翻滚"。
 * 整句机翻做不到这一点，还会把 trim 译成"修剪"。
 *
 * ## 保底：不猜
 *
 * 替换后如果中文比例太低（< 25%），说明这句话主要是术语表没覆盖的单词，
 * 硬拼出来的半英半中比原文更难读 —— 这时**原样返回英文**。
 *
 * 专用缩写（GPS / RTL / EKF / IMU / DShot / MAVLink …）永远保留原文，
 * 国内社区本来就这么叫。
 */

/** 整串短语优先（键用原文小写） */
const PHRASES: Readonly<Record<string, string>> = {
  'roll channel': '横滚通道',
  'pitch channel': '俯仰通道',
  'throttle channel': '油门通道',
  'yaw channel': '偏航通道',
  'rc min pwm': '遥控最小 PWM',
  'rc max pwm': '遥控最大 PWM',
  'rc trim pwm': '遥控中位 PWM',
  'rc dead-zone': '遥控死区',
  'use compass for yaw': '用罗盘定航向',
  'compass orientation': '罗盘朝向',
  'compass declination': '罗盘磁偏角',
  'optical flow': '光流',
  'distance from the range finder to the ground': '测距仪到地面的距离',
  'number of cells': '电芯数量',
  'number of satellites': '卫星数量',
  'number of poles': '极数',
  'number of attempts': '尝试次数',
  'landing gear': '起落架',
  'landing gear deploy': '起落架放下',
  'amps per volt': '每伏安培数',
  'bus address': '总线地址',
  'data ': '数据',
  'compass offsets in milligauss on the x axis': '罗盘 X 轴偏移（毫高斯）',
  'compass offsets in milligauss on the y axis': '罗盘 Y 轴偏移（毫高斯）',
  'compass offsets in milligauss on the z axis': '罗盘 Z 轴偏移（毫高斯）'
};

/** 词级术语表。长词要放在短词前面（先匹配 "throttle" 再匹配 "thr"） */
const TERMS: Readonly<Record<string, string>> = {
  // 姿态与运动
  roll: '横滚',
  pitch: '俯仰',
  yaw: '偏航',
  attitude: '姿态',
  heading: '航向',
  alt: '高度',
  altitude: '高度',
  absolute: '绝对',
  relative: '相对',
  vertical: '垂直',
  horizontal: '水平',
  climb: '爬升',
  descent: '下降',
  ascent: '上升',
  speed: '速度',
  velocity: '速度',
  acceleration: '加速度',
  position: '位置',
  waypoint: '航点',
  waypoints: '航点',
  nav: '导航',
  loiter: '悬停',
  circle: '绕圈',
  radius: '半径',
  fence: '围栏',
  margin: '余量',
  tilt: '倾角',
  lean: '倾斜',
  drift: '漂移',

  // 遥控与通道
  rc: '遥控',
  channel: '通道',
  channels: '通道',
  throttle: '油门',
  trim: '中位',
  reversed: '反向',
  reverse: '反向',
  deadzone: '死区',
  expo: '曲线',
  stick: '摇杆',
  aux: '辅助',
  flaps: '襟翼',
  mapping: '映射',
  map: '映射',

  // 参数与值
  min: '最小',
  minimum: '最小',
  max: '最大',
  maximum: '最大',
  limit: '限幅',
  limits: '限幅',
  range: '范围',
  default: '默认',
  value: '值',
  offset: '偏移',
  offsets: '偏移',
  scale: '比例',
  ratio: '比例',
  gain: '增益',
  gains: '增益',
  increment: '步进',
  timeout: '超时',
  interval: '间隔',
  rate: '速率',
  period: '周期',
  window: '窗口',
  threshold: '阈值',
  deadband: '死区',
  hysteresis: '回差',

  // 动力与执行器
  battery: '电池',
  voltage: '电压',
  current: '电流',
  capacity: '容量',
  cells: '电芯',
  cell: '电芯',
  motor: '电机',
  motors: '电机',
  servo: '舵机',
  servos: '舵机',
  output: '输出',
  outputs: '输出',
  input: '输入',
  function: '功能',
  esc: 'ESC',
  thrust: '推力',
  hover: '悬停',
  spool: '软启动',
  arm: '解锁',
  arming: '解锁',
  disarm: '上锁',
  safety: '安全',
  switch: '开关',

  // 传感器
  compass: '罗盘',
  compasses: '罗盘',
  gyro: '陀螺仪',
  accelerometer: '加速度计',
  accel: '加速度计',
  barometer: '气压计',
  baro: '气压计',
  airspeed: '空速',
  rangefinder: '测距仪',
  sonar: '声呐',
  optical: '光学',
  flow: '光流',
  gps: 'GPS',
  imu: 'IMU',
  temperature: '温度',
  pressure: '气压',
  noise: '噪声',
  filter: '滤波',
  cutoff: '截止',
  notch: '陷波',
  harmonic: '谐波',
  calibration: '校准',
  calibrated: '已校准',
  declination: '磁偏角',
  orientation: '朝向',

  // 飞行与任务
  mode: '模式',
  modes: '模式',
  flight: '飞行',
  takeoff: '起飞',
  landing: '降落',
  land: '降落',
  home: '返航点',
  mission: '任务',
  command: '命令',
  commands: '命令',
  failsafe: '失效保护',
  fs: '失效保护',
  action: '动作',
  behaviour: '行为',
  behavior: '行为',
  startup: '启动',
  boot: '启动',

  // 链路与日志
  telemetry: '数传',
  stream: '流',
  streams: '流',
  gcs: '地面站',
  heartbeat: '心跳',
  logging: '日志',
  log: '日志',
  backend: '后端',
  block: '块',
  sample: '采样',
  samples: '采样',
  baud: '波特率',
  serial: '串口',
  uart: 'UART',

  // 结构 / 机型
  frame: '机架',
  class: '类别',
  layout: '布局',
  type: '类型',
  kind: '种类',
  source: '来源',
  target: '目标',
  enabled: '启用',
  enable: '启用',
  disabled: '禁用',
  disable: '禁用',
  feature: '特性',
  option: '选项',
  options: '选项',
  bitmask: '位掩码',
  mask: '掩码',
  level: '级别',
  user: '用户',
  advanced: '高级',
  standard: '标准',
  basic: '基础',
  // 参数系统自身的术语（pdef 里 human_name 出现极多）
  parameter: '参数',
  parameters: '参数',
  group: '分组',
  groups: '分组',
  index: '索引',
  key: '键',
  keys: '键',
  required: '要求',
  remaining: '剩余',
  monitoring: '监测',
  monitor: '监测',
  extended: '扩展',
  raw: '原始',
  status: '状态',
  state: '状态',
  count: '数量',
  write: '写入',
  read: '读取',
  factor: '系数',
  port: '端口',
  pin: '引脚',
  axis: '轴',
  axes: '轴',
  angle: '角度',
  manual: '手动',
  autonomous: '自主',
  stabilization: '增稳',
  control: '控制',
  controller: '控制器',
  loop: '环',
  damping: '阻尼',
  feedforward: '前馈',
  integrator: '积分项',
  derivative: '微分项',
  proportional: '比例项',
  aircraft: '飞机',
  vehicle: '载具',
  payload: '载荷',
  gimbal: '云台',
  camera: '相机',
  trigger: '触发',
  distance: '距离',
  duration: '时长',
  delay: '延时',
  test: '测试',
  enabled2: '启用',

  // 单位 / 量纲（缩写保留原文，这里只补中文名）
  // 通用技术词（pdef 长尾里出现最多的一批）
  power: '功率',
  allowed: '允许',
  watts: '瓦',
  bus: '总线',
  address: '地址',
  sensor: '传感器',
  sensors: '传感器',
  invert: '反转',
  inverted: '反向',
  signal: '信号',
  powersave: '省电',
  node: '节点',
  number: '编号',
  remote: '远程',
  bitrate: '比特率',
  interface: '接口',
  debug: '调试',
  device: '设备',
  devices: '设备',
  virtual: '虚拟',
  driver: '驱动',
  physical: '物理',
  specific: '特定',
  protocol: '协议',
  use: '使用',
  used: '使用',
  ratiometric: '比例式',
  mainout: '主输出',
  internal: '内置',
  tuning: '调谐',
  transmitter: '发射机',
  receiver: '接收机',
  actuator: '执行器',
  actuators: '执行器',
  proximity: '接近',
  gear: '起落架',
  data: '数据',
  deploy: '放下',
  retract: '收起',
  simulated: '仿真',
  disturbance: '扰动',
  amps: '安',
  volt: '伏',
  volts: '伏',
  lidar: '激光雷达',
  hyperbola: '双曲线',
  linear: '线性',
  forward: '前',
  backward: '后',
  left: '左',
  right: '右',
  frequency: '频率',
  order: '阶',
  coefficient: '系数',
  gyroscope: '陀螺仪',
  ordercoef: '阶系数',
  ignore: '忽略',
  width: '宽度',
  height: '高度',
  milligauss: '毫高斯',
  error: '误差',
  check: '检查',
  mount: '挂载',
  neutral: '中立',
  retracted: '收起',
  screen: '屏幕',
  braking: '刹车',
  pilot: '飞手',
  gate: '门限',
  glitch: '跳变',
  bias: '偏置',
  constant: '常数',
  extra: '附加',
  scaling: '缩放',
  direction: '方向',
  size: '尺寸',
  compensation: '补偿',
  terrain: '地形',
  slew: '限速',
  moving: '运动',
  wind: '风',
  failure: '故障',
  configuring: '配置中',
  diagonal: '对角',
  rpm: '转速',
  hz: 'Hz',
  '1st': '第 1',
  '2nd': '第 2',
  '3rd': '第 3',
  above: '以上',
  after: '之后',
  before: '之前',
  than: '比',
  then: '然后',
  via: '经由',
  soft: '柔性',
  iron: '铁',
  deg: '度',
  degrees: '度',
  seconds: '秒',
  meters: '米',
  percent: '百分比'
};

import { ZH_FIX_NAMES, ZH_NAMES } from './zh.generated.ts';

/** 排序后的术语（长词优先，避免 "thr" 抢走 "throttle"） */
const ORDERED = Object.keys(TERMS).sort((a, b) => b.length - a.length);

/**
 * 可以留在中文句子里的英文（缩写、单位、协议名）。
 *
 * 判据用的是"**残留未译英文词**"而不是"中文占比"：短句里缩写占一半是正常的
 * （"最大 PWM" 中文占比才 33%，但它是正确且好读的），而"解锁 check"看起来
 * 中文占比 29% 却能判成合格——中文比例根本区分不了这两者。
 */
const KEEP_WORDS =
  /^(GPS\d?|RTK|RTCM|NTRIP|EKF\d?|IMU|ESC|PWM|PPM|SBUS|CRSF|DSHOT|DShot|MAVLink\d?|DroneCAN|CAN|I2C|SPI|UART|ADC|PDOP|HDOP|SBF|RTL|RC|PID|FF|Hz|kHz|V|mV|A|mA|mAh|Ah|W|m|cm|mm|km|us|µs|ms|s|dB|Pa|rpm|deg|ADSB|ADS-B|MSP|SITL|LIDAR|LiDAR|GPIO|AUX|TELEM|CH|IO|FMU|ACRO|LOITER|AUTO|ARMING|MASK|ACC|GYRO|MAG|BARO|FLOW|RANGEFINDER)$/i;

/** 译文里还剩几个"不在白名单里"的英文词 */
function leftoverEn(s: string): number {
  const words = s.match(/[A-Za-z][A-Za-z0-9_-]*/g) ?? [];
  return words.filter((w) => !KEEP_WORDS.test(w)).length;
}

/**
 * 参数说明文字 → 中文。
 *
 * 命中整串短语 → 直接给译文；否则按术语表做词级替换，
 * 结果中文比例低于 25% 就老老实实返回英文。
 */
export function nameZh(en: string): string {
  const s = en.trim();
  if (s === '') return s;
  // 顺序：审校修正 → 手写短语表 → 批量初稿 → 词级替换（同 enums.ts 的理由）
  const fixed = ZH_FIX_NAMES[s];
  if (fixed !== undefined) return fixed;
  const whole = PHRASES[s.toLowerCase()];
  if (whole !== undefined) return whole;
  const zhWhole = ZH_NAMES[s];
  if (zhWhole !== undefined) return zhWhole;

  let out = s;
  let changed = false;
  for (const key of ORDERED) {
    const re = new RegExp('\\b' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'gi');
    if (re.test(out)) {
      out = out.replace(re, TERMS[key] as string);
      changed = true;
    }
  }
  if (!changed) return s;
  // 虚词不该留在中文句子里（"Compass offsets in milligauss on the X axis"）
  out = out.replace(
    /\b(of|the|in|on|to|for|and|with|by|a|an|at|from|is|are|that|this|into|per|when|while|if|so|as|will|should)\b/gi,
    ' '
  );
  out = out
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([，。、：；）])/g, '$1')
    .trim();
  // 中文与中文之间的空格是术语表拼接的副产物（"电池 电压"），读起来像错字，删掉；
  // 「中 英」之间的空格保留，那是分隔符，去掉反而糊在一起。
  out = out.replace(/([\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, '$1');
  // 中英对照里术语没覆盖到的部分太多时，中文反而不如原文好读
  // 残留 ≥2 个未译英文词说明这句术语表没覆盖住，拼出来是半英半中，比英文原文更难读。
  // 只留 1 个还能接受（"偏航 PID"、"最大 PWM" 这类是正常的）。
  return leftoverEn(out) <= 1 ? out : s;
}

/** 是否已本地化（覆盖率统计用） */
export function isNameLocalized(en: string): boolean {
  return nameZh(en) !== en.trim();
}

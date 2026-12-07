/**
 * 面板注册表（docs/STUDIO.md §4.2）。
 *
 * highFrequency 是**契约字段**，不是元数据装饰（PITFALLS F2）：
 * 声明为 true 的面板必须在 requestAnimationFrame 里直接读 state/telemetry 的
 * Float32Array 绘制，**不许**把 20–50 Hz 的数据写进 Svelte 的 $state。
 * 面板外壳只负责挂载/尺寸/标题，数据通路完全绕过框架。
 */

import type { Component } from 'svelte';
import HudPanel from './panels/HudPanel.svelte';
import MapPanel from './panels/MapPanel.svelte';
import PlotPanel from './panels/PlotPanel.svelte';
import RawPanel from './panels/RawPanel.svelte';
import TablePanel from './panels/TablePanel.svelte';
import ParamsPanel from './panels/ParamsPanel.svelte';
import Scene3DPanel from './panels/Scene3DPanel.svelte';
import PanelEditor from './panels/dsl/PanelEditor.svelte';
import LogPanel from './panels/LogPanel.svelte';
import ParamBackupPanel from './panels/ParamBackupPanel.svelte';
import ActionsPanel from './panels/ActionsPanel.svelte';
import StatusPanel from './panels/StatusPanel.svelte';
import RcPanel from './panels/RcPanel.svelte';
import MotorTestPanel from './panels/MotorTestPanel.svelte';
import PidPanel from './panels/PidPanel.svelte';
import CalibPanel from './panels/CalibPanel.svelte';
import FencePanel from './panels/FencePanel.svelte';
import CameraPanel from './panels/CameraPanel.svelte';
import WizardPanel from './panels/WizardPanel.svelte';
import MessagesPanel from './panels/MessagesPanel.svelte';
import ActuatorsPanel from './panels/ActuatorsPanel.svelte';
import PreflightPanel from './panels/PreflightPanel.svelte';
import AccelCalibPanel from './panels/AccelCalibPanel.svelte';
import CompassCalibPanel from './panels/CompassCalibPanel.svelte';
import JoystickPanel from './panels/JoystickPanel.svelte';
import StreamRatesPanel from './panels/StreamRatesPanel.svelte';
import SpectrumPanel from './panels/SpectrumPanel.svelte';

/** 所有面板统一接收的 props（外壳不关心面板内部怎么画） */
export interface PanelProps {
  config: Record<string, unknown>;
  /**
   * 本面板在布局里的 type（如 `def-rtl` / `map`）。
   *
   * 用途：让面板知道自己**是谁**。DSL 渲染器需要它——
   * `def-*` 这类面板的定义由 type 决定，不该再给用户一个能改 `config.def` 的下拉。
   */
  panelType: string;
  editing: boolean;
  panelId: string;
  /**
   * 把配置补丁写回布局（会持久化）。不需要保存状态的面板可以忽略。
   * 注意：只有**低频**的用户设置该走这里（选了哪些曲线、窗口秒数），
   * 高频数据一律不进布局。
   */
  updateConfig?: (patch: Record<string, unknown>) => void;
}

export interface PanelSpec {
  /** 稳定 id，写进布局 JSON。**永不复用、永不改语义**（参考 proto/frames.md §5 的字段纪律） */
  type: string;
  title: string;
  defaultConfig: Record<string, unknown>;
  component: Component<PanelProps>;
  /** true = 高频绘制，走 rAF + Float32Array，不进响应式状态 */
  highFrequency: boolean;
  /** 还没实现的占位面板用这个标记，UI 上显示"未实现"而不是空白 */
  placeholder?: boolean;
  description?: string;
  /**
   * 面板栏分组（对应 MP 的功能区）。24 个面板平铺在一个 select 里没人找得到。
   * 分组名写死在这里而不是由 UI 猜前缀——面板与分区的对应关系是设计决定，不是推导。
   */
  group: PanelGroup;
}

/**
 * 分组。**按"什么时候用"排，不按"是什么类型"排**——
 * 用户找面板时想的是「我现在要干什么」，不是「这个面板属于哪个抽象类别」。
 *
 * 所以：
 *   - `曲线`/`3D`/`数值表` 从「飞行操作」挪到「数据与日志」——它们是看数据的工具，不是飞行操作
 *   - `PID 调参` 独占「调校」——它是一整块工作，不该和校准挤在一起
 *   - `声明式面板` 拆成「参数配置」与「机型配置」——19 个挤一个 optgroup 翻不动
 */
export type PanelGroup =
  '飞行操作' | '规划与导航' | '数据与日志' | '调校' | '传感器与执行器' | '参数与机型配置' | '声明式面板';

/** 分组的显示顺序（数组顺序 = 下拉里的顺序） */
export const PANEL_GROUPS: readonly PanelGroup[] = [
  '飞行操作',
  '规划与导航',
  '数据与日志',
  '调校',
  '传感器与执行器',
  '参数与机型配置',
  '声明式面板'
];

/**
 * 已废弃的面板类型 → 现在该用哪个。
 *
 * **为什么必须有**：用户的布局存在 localStorage 里，
 * 我们把 `def-tuning` 删掉之后，他们的存档里还是 `def-tuning`，
 * 打开就是「未知面板类型」——面板是空的，数据在但用不了。
 *
 * 别名让我们能在**不改用户存档**的前提下把旧类型接住。
 * 表里的每一项都应该有理由（不是"以防万一"），否则会越积越多。
 */
export const PANEL_ALIASES: Record<string, string> = {
  // 2026-12：`def-tuning` 与 `pid` 完全重复（都是 ATC_RAT_* 的 P/I/D），
  // 而且更弱（没有 FF/FLTD、没有分层、没有滑块、值带浮点噪声）。
  // 调参统一到 `pid`，旧存档里的 `def-tuning` 自动归并过去。
  'def-tuning': 'pid'
};

export const PANELS: readonly PanelSpec[] = [
  {
    type: 'hud',
    title: 'HUD',
    defaultConfig: {},
    component: HudPanel,
    highFrequency: true,
    group: '飞行操作',
    description: '地平仪 / 航向带 / 速度高度带，Canvas2D 自绘'
  },
  {
    type: 'camera',
    title: '相机 / 云台',
    defaultConfig: {},
    component: CameraPanel as unknown as Component<PanelProps>,
    highFrequency: false,
    group: '规划与导航',
    description: '触发拍照 + 云台指向（MAVLINK_TARGETING）；配置项只读'
  },
  {
    type: 'fence',
    title: '地理围栏',
    defaultConfig: {},
    component: FencePanel as unknown as Component<PanelProps>,
    highFrequency: false,
    group: '规划与导航',
    description: 'FENCE_ENABLE/TYPE/ACTION/RADIUS/ALT_MAX/MARGIN（圆形+高度，不含多边形）'
  },
  {
    type: 'accelcal',
    title: '加速度计校准',
    defaultConfig: {},
    component: AccelCalibPanel as unknown as Component<PanelProps>,
    highFrequency: true,
    group: '传感器与执行器',
    description: '六面引导 + 立方体姿态可视化；从 STATUSTEXT 解析飞控当前要求'
  },
  {
    type: 'compasscal',
    title: '罗盘校准',
    defaultConfig: {},
    component: CompassCalibPanel as unknown as Component<PanelProps>,
    highFrequency: true,
    group: '传感器与执行器',
    description: '半球轨迹图 + 8 卦限覆盖率；STATUSTEXT 解析飞控阶段'
  },
  {
    type: 'calib',
    title: '传感器校准',
    defaultConfig: {},
    component: CalibPanel as unknown as Component<PanelProps>,
    highFrequency: false,
    group: '传感器与执行器',
    description: '加速度计/罗盘/水平：显示是否已校准 + 触发；物理步骤必须人做'
  },
  {
    type: 'spectrum',
    title: '振动频谱',
    defaultConfig: {},
    component: SpectrumPanel as unknown as Component<PanelProps>,
    highFrequency: true,
    group: '调校',
    description: 'RAW_IMU 拉到 200 Hz 做 FFT；区分「P 太高」与「机架共振」'
  },
  {
    type: 'streamrates',
    title: '流速率（目标/实际）',
    defaultConfig: {},
    component: StreamRatesPanel as unknown as Component<PanelProps>,
    highFrequency: false,
    group: '调校',
    description: 'SRx_* 目标值与实际 RX 帧率并排；调高后能立刻看出链路有没有打满'
  },
  {
    type: 'pid',
    title: 'PID 调参',
    defaultConfig: {},
    component: PidPanel as unknown as Component<PanelProps>,
    highFrequency: false,
    group: '调校',
    description: 'Roll/Pitch/Yaw 的 P/I/D/FF/滤波，滑块范围取自 pdef，松手才写入'
  },
  {
    type: 'rc',
    title: '遥控通道',
    defaultConfig: {},
    component: RcPanel as unknown as Component<PanelProps>,
    highFrequency: false,
    group: '传感器与执行器',
    description: 'RC1..8 实时 PWM 与中位偏移（订阅 RC_CHANNELS，不占遥测契约）'
  },
  {
    type: 'joystick',
    title: '虚拟摇杆',
    defaultConfig: {},
    component: JoystickPanel as unknown as Component<PanelProps>,
    // 不是 highFrequency：面板不上报 fps，标 true 会让标题栏一直显示 —
    highFrequency: false,
    group: '飞行操作',
    description: '双摇杆（油门/偏航 + 俯仰/横滚）→ MANUAL_CONTROL；未解锁时禁用'
  },
  {
    type: 'actuators',
    title: '执行器',
    defaultConfig: {},
    component: ActuatorsPanel as unknown as Component<PanelProps>,
    highFrequency: false,
    group: '传感器与执行器',
    description: 'SERVO1..32 + Relay 一起测；DO_SET_SERVO / DO_SET_RELAY'
  },
  {
    type: 'motortest',
    title: '电机测试',
    defaultConfig: {},
    component: MotorTestPanel as unknown as Component<PanelProps>,
    highFrequency: false,
    group: '传感器与执行器',
    description: 'A/B/C/D 单电机与顺序测试（DO_MOTOR_TEST，需勾选"桨已拆除"）'
  },
  {
    type: 'status',
    title: '状态总览',
    defaultConfig: {},
    component: StatusPanel as unknown as Component<PanelProps>,
    // 5 Hz 轮询 + 阈值判定，低频
    highFrequency: false,
    group: '飞行操作',
    description: '链路/电池/GPS/EKF/振动/导航/环境 七组健康度，超阈值变黄变红'
  },
  {
    type: 'messages',
    title: '飞控消息',
    defaultConfig: {},
    component: MessagesPanel as unknown as Component<PanelProps>,
    highFrequency: false,
    group: '数据与日志',
    description: 'STATUSTEXT（解锁失败/EKF 异常/模式切换）；不需要订阅 raw 就能收到'
  },
  {
    type: 'preflight',
    title: '起飞前检查',
    defaultConfig: {},
    component: PreflightPanel as unknown as Component<PanelProps>,
    highFrequency: false,
    group: '飞行操作',
    description: '9 项自动检查 + 飞控自己报的 PreArm 原因（两张对照）'
  },
  {
    type: 'wizard',
    title: '装机检查',
    defaultConfig: {},
    component: WizardPanel as unknown as Component<PanelProps>,
    highFrequency: false,
    group: '参数与机型配置',
    description: '六项装机前检查（机架/加速度计/罗盘/失效保护/飞行模式/围栏），判断依据是真实参数'
  },
  {
    type: 'actions',
    title: '动作',
    defaultConfig: {},
    // ActionsPanel 不读 config（状态在 commandFeed + telemetry 单例里），同 TablePanel 一样断言
    component: ActionsPanel as unknown as Component<PanelProps>,
    // 按钮 + 5 Hz 状态，低频
    highFrequency: false,
    group: '飞行操作',
    description: '飞行模式切换 / 解锁上锁 / 起飞降落返航 / 开始任务（走服务端白名单）'
  },
  {
    type: 'map',
    title: '地图',
    defaultConfig: { provider: 'amap-road' },
    component: MapPanel,
    highFrequency: true,
    group: '规划与导航',
    description: '瓦片地图 + 飞机 + 轨迹 + 航点；坐标系按 provider 表处理'
  },
  {
    type: 'plot',
    title: '曲线',
    // 默认就是验收用的那四条：roll/pitch/yaw 走左轴，alt_msl 走右轴
    defaultConfig: {
      series: [
        { id: 1, axis: 'left', color: '#35d07f', visible: true },
        { id: 2, axis: 'left', color: '#4aa3ff', visible: true },
        { id: 3, axis: 'left', color: '#ffb020', visible: true },
        { id: 9, axis: 'right', color: '#ff6b6b', visible: true }
      ],
      window_s: 30
    },
    component: PlotPanel,
    highFrequency: true,
    group: '数据与日志',
    description: '时序曲线：双 Y 轴、抽稀不丢尖峰、光标读数'
  },
  {
    type: 'raw',
    title: '原始消息',
    defaultConfig: {},
    // RawPanel 不消费 props（订阅状态在 studio/rawFeed 单例里），同 TablePanel 一样断言
    component: RawPanel as unknown as Component<PanelProps>,
    // 低频（限流 ≤50 Hz，默认 20）：允许走 Svelte 响应式，但列表必须虚拟化
    highFrequency: false,
    group: '数据与日志',
    description: '原始 MAVLink 消息流：原始单位、可暂停、可过滤'
  },
  {
    type: 'backup',
    title: '参数备份',
    defaultConfig: {},
    component: ParamBackupPanel as unknown as Component<PanelProps>,
    highFrequency: false,
    group: '参数与机型配置',
    description: '导出/导入全量参数：先预览差异，再串行逐条写入'
  },
  {
    type: 'log',
    title: '日志分析',
    defaultConfig: {},
    component: LogPanel as unknown as Component<PanelProps>,
    // 打开一次 3.7 MB 日志只解析 38 ms，之后是静态数据，低频
    highFrequency: false,
    group: '数据与日志',
    description: 'DataFlash 日志：文件列表 / 消息类型 / 字段曲线（缩放平移）'
  },
  // ---- 声明式面板：每份 defs/*.json 提升成一个独立面板类型 ----
  // 好处是面板栏里能直接看到「失效保护」「电池监控」这类名字，
  // 而不是先加一个"面板"再在它的下拉里找 —— 后者没人找得到。
  // 全部共用一个渲染器（PanelEditor），差异只在 JSON。
  {
    type: 'def-battery',
    title: '电池监控',
    defaultConfig: { def: 'battery' },
    // 全部走同一个声明式渲染器：差异只在 defs/battery.json
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    description: '声明式面板：battery（defs/battery.json）'
  },
  {
    type: 'def-flight-modes',
    title: '飞行模式',
    defaultConfig: { def: 'flight-modes' },
    // 全部走同一个声明式渲染器：差异只在 defs/flight-modes.json
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    description: '声明式面板：flight-modes（defs/flight-modes.json）'
  },
  {
    type: 'def-failsafe',
    title: '失效保护',
    defaultConfig: { def: 'failsafe' },
    // 全部走同一个声明式渲染器：差异只在 defs/failsafe.json
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    description: '声明式面板：failsafe（defs/failsafe.json）'
  },
  {
    type: 'def-rc-input',
    title: '遥控输入',
    defaultConfig: { def: 'rc-input' },
    // 全部走同一个声明式渲染器：差异只在 defs/rc-input.json
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    description: '声明式面板：rc-input（defs/rc-input.json）'
  },
  {
    type: 'def-compass',
    title: '罗盘',
    defaultConfig: { def: 'compass' },
    // 全部走同一个声明式渲染器：差异只在 defs/compass.json
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    description: '声明式面板：compass（defs/compass.json）'
  },
  {
    type: 'def-fence',
    title: '围栏（参数）',
    defaultConfig: { def: 'fence' },
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    description: 'FENCE_* 参数 + 按位依赖校验（半径需要 bit0、高度需要 bit2）'
  },
  {
    type: 'def-airspeed',
    title: '空速计',
    defaultConfig: { def: 'airspeed' },
    // 全部走同一个声明式渲染器：差异只在 defs/airspeed.json
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    description: '声明式面板：airspeed（defs/airspeed.json）'
  },
  // `def-tuning` 已删除：它与 `pid` 面板完全重复（都是 ATC_RAT_* 的 P/I/D），
  // 而且更弱——没有 FF/FLTD、没有按控制环分层、没有滑块、值还带浮点噪声
  // （`0.10499999672`）。调参只留 `pid` 一个入口，避免「两个地方都能改同一批参数」。
  {
    type: 'def-motor-test',
    title: '电机测试(DSL)',
    defaultConfig: { def: 'motor-test' },
    // 全部走同一个声明式渲染器：差异只在 defs/motor-test.json
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    description: '声明式面板：motor-test（defs/motor-test.json）'
  },
  {
    type: 'def-serial',
    title: '串口与协议',
    defaultConfig: { def: 'serial' },
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    description: 'SERIAL0..6 的协议与波特率（改协议会断连，面板里有警告）'
  },
  {
    type: 'def-stream-rates',
    title: '消息流速率',
    defaultConfig: { def: 'stream-rates' },
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    description: 'SR0/SR1 的各类消息频率（Hz），调太高会堵链路'
  },
  {
    type: 'def-logging',
    title: '日志记录',
    defaultConfig: { def: 'logging' },
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    description: 'LOG_* 后端/位掩码/缓冲'
  },
  {
    type: 'def-ekf',
    title: 'EKF3 状态估计',
    defaultConfig: { def: 'ekf' },
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    description: 'EK3 核心开关 / 数据源 / GPS 置信 / 误差门限 / 航向（常用 23 项，完整 87 项去参数面板搜）'
  },
  {
    type: 'def-notify',
    title: '通知（LED/蜂鸣器）',
    defaultConfig: { def: 'notify' },
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    description: 'NTF_* LED 与蜂鸣器配置；多数机型没有这些硬件'
  },
  {
    type: 'def-attitude',
    title: '姿态控制',
    defaultConfig: { def: 'attitude' },
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    description: 'ATC_ANG_* 角度环增益；内环速率环在「PID 调参」面板'
  },
  {
    type: 'def-rtl',
    title: '返航行为',
    defaultConfig: { def: 'rtl' },
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    description: 'RTL_* 高度/路径/速度；单位是厘米不是米'
  },
  {
    type: 'def-motor',
    title: '电机与桨',
    defaultConfig: { def: 'motor' },
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    description: 'MOT_* PWM 行程/转速门限/推力曲线；改前必须拆桨'
  },
  {
    type: 'def-land',
    title: '降落',
    defaultConfig: { def: 'land' },
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    description: 'LAND_* 下降速度与低空切换高度（单位 cm / cm·s⁻¹）'
  },
  {
    type: 'panel',
    title: '面板（可选定义）',
    // 保留这个通用入口：放了所有定义的下拉，方便临时切换
    defaultConfig: { def: 'battery' },
    component: PanelEditor,
    highFrequency: false,
    group: '声明式面板',
    // TODO(阶段 3): 电机测试面板不在 DSL 里做——它需要 COMMAND_LONG 这类控制动作，
    // 现在做只会得到一个点了没反应的假按钮。等控制通道就绪再加。
    description: '声明式参数面板：电池/飞行模式/失效保护/遥控/罗盘/空速计/调参（阶段 2 可写）'
  },
  {
    type: 'scene3d',
    title: '3D 场景',
    defaultConfig: {},
    component: Scene3DPanel as unknown as Component<PanelProps>,
    highFrequency: true,
    group: '规划与导航',
    description: 'ENU 三维视图：飞机姿态/轨迹/航点/地面网格'
  },
  {
    type: 'params',
    title: '参数',
    defaultConfig: {},
    // ParamsPanel 不消费 props（数据在 studio/paramsFeed 单例里），同 TablePanel 一样断言
    component: ParamsPanel as unknown as Component<PanelProps>,
    // 5855 行虚拟滚动 + 10 Hz 轮询，低频面板
    highFrequency: false,
    group: '参数与机型配置',
    // 等于「全部参数」面板：不需要单独的配置面板，全量列表 + 搜索就是它
    description: '全部参数（等同于参数面板）：虚拟滚动、服务端搜索、分组'
  },
  {
    type: 'table',
    title: '数值表',
    defaultConfig: {},
    // TablePanel 不消费任何 props（它就是现成的 TelemetryPanel），
    // 所以它的组件类型是 Component<{}>，与 Component<PanelProps> 不兼容。
    // 这里断言一次：Svelte 运行时会忽略外壳多传的 config/panelId，
    // 比"为了通过类型检查硬加一个没用的 $props()"更诚实。
    component: TablePanel as unknown as Component<PanelProps>,
    // 5 Hz 的纯文本面板，允许走响应式（与 PITFALLS F2 不冲突：低频）
    highFrequency: false,
    group: '数据与日志',
    description: '字段表（5 Hz）'
  }
];

const BY_TYPE = new Map<string, PanelSpec>(PANELS.map((p) => [p.type, p]));

export function getPanel(type: string): PanelSpec | undefined {
  const direct = BY_TYPE.get(type);
  if (direct !== undefined) return direct;
  // 旧存档里的类型名：查别名再试一次
  const alias = PANEL_ALIASES[type];
  return alias === undefined ? undefined : BY_TYPE.get(alias);
}

/**
 * 这个类型是不是「已废弃但能自动接住」的。
 * 面板头部用它提示一句「已合并到 PID 调参」，
 * 让用户知道自己的布局被改过、为什么。
 */
export function aliasOf(type: string): string | undefined {
  return PANEL_ALIASES[type];
}

export function panelTitle(type: string): string {
  return BY_TYPE.get(type)?.title ?? BY_TYPE.get(PANEL_ALIASES[type] ?? '')?.title ?? type;
}

/** 未知类型降级成第一个面板，避免导入一个别人写的布局后整页白屏 */
export function fallbackType(type: string): string {
  return BY_TYPE.has(type) ? type : PANELS[0].type;
}

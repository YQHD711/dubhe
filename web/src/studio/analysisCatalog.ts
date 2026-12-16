/**
 * RGCS 原生「分析工具」目录：17 个 ArduPilot WebTools 对标工具 + 1 个 PX4 ULog 原生的「PX4 飞行回顾」= 18 个。
 *
 * 注意：这些工具全部是 RGCS 自己的 Rust 算法 + Svelte 视图，不内嵌 WebTools / logs.px4.io。
 * 工具 id 与 `crates/logtools` / `proto/analysis.md` 的 `tool` 对齐；分期见 docs/NATIVE-ANALYSIS.md。
 * DFULoader 在固件面板、OSD 在「OSD 屏幕」面板、TelemetryDashboard/SimpleGCS 是独立实时面板，
 * 不在此目录（18 + 3 = 21 个 WebTools 对标项）。
 */

export type AnalysisCategory = '日志复盘' | '调校与滤波' | '规划与检查';
export const ANALYSIS_CATEGORIES: readonly AnalysisCategory[] = ['日志复盘', '调校与滤波', '规划与检查'];

export type AnalysisPhase = 1 | 2 | 3;

export interface AnalysisToolDef {
  id: string;
  name: string;
  english: string;
  category: AnalysisCategory;
  summary: string;
  /** 1 = 一期主力；2 = 二期；3 = 三期（规划中，尚未实现） */
  phase: AnalysisPhase;
  /**
   * 每个工具的具体使用提示：先准备什么、看哪些结果、结果不能当什么。
   * 与 summary（一句话能力概述）分开：提示要能指导实际操作。
   */
  hint: string;
  tags?: readonly string[];
  /** 仅三期规划项：计划包含的能力（点击规划项时展示） */
  planned_features?: readonly string[];
  /** 仅三期规划项：额外前提/说明 */
  planned_note?: string;
  /** 仅三期规划项：可先用的已上线工具 id */
  alternatives?: readonly string[];
}

export const ANALYSIS_TOOLS: readonly AnalysisToolDef[] = [
  // ------------------------------------------------------------ 日志复盘
  {
    id: 'log_finder',
    name: '日志查找器',
    english: 'Log Finder',
    category: '日志复盘',
    phase: 1,
    summary: '按飞控唯一硬件 ID 分组排序日志目录，并追踪跨日志的参数变化。',
    hint: '无需打开日志：它扫描的是 gcsd 启动参数 --log-dir 指定的目录（不是本机任意目录）。勾「含参数」才会逐份解析 PARM 做跨日志对比；分组按硬件 ID，同组的 mtime 排序才能看出"哪次是最后一次"。结果只做索引，不删文件。'
  },
  {
    id: 'hardware_report',
    name: '硬件报告',
    english: 'Hardware Report',
    category: '日志复盘',
    phase: 1,
    summary: '从日志或参数文件生成硬件概览、固件/板卡识别、参数集提取（全量/变更/最小）与传感器偏移。',
    hint: '可直接用当前 .bin，也可另行选择一个 .param 文本（后者不依赖已打开日志）。三套参数集用途不同：全部=归档、仅变更=换机迁移、最小集=去掉校准项后的可复用基线；报告只识别与导出，不会把参数写回飞控。离线环境下固件版本核对会跳过，界面会明说。'
  },
  {
    id: 'px4_review',
    name: 'PX4 飞行回顾',
    english: 'PX4 Flight Review',
    category: '日志复盘',
    phase: 2,
    summary: 'PX4 ULog (.ulg) 原生飞行回顾：总览、自动检查与姿态/高度/速度/电池/执行器/振动/EKF/GPS 曲线。',
    hint: '仅支持 PX4 ULog（.ulg）：可直接用上方「PX4 日志」选择本机日志目录或 QGroundControl/Logs 里的 .ulg，或在文件页打开/导入（自动按内容识别）。先看总览与自动检查，再按警告定位姿态/电池/振动/执行器等曲线；检查阈值是 RGCS 启发式，不替代试飞。缺 topic 会明确说没有数据；时间区间只分析框选段；结果只读，可复制/下载 JSON。'
  },
  {
    id: 'stream_stats',
    name: '流统计',
    english: 'Stream Stats',
    category: '日志复盘',
    phase: 2,
    summary: '统计日志中 MAVLink 消息流的频率与带宽占用。',
    hint: '需要 .bin。上面框选的时间区间会作为统计窗口，也可以手填起止秒覆盖它。window_s 决定流量曲线的分箱宽度（太小会全是毛刺）；单位选 messages/s 看消息数、bits/s 看链路负载；min_hz 用来隐藏低频消息。无时间戳记录与 FMT 不计入统计，告警里会说明。'
  },
  {
    id: 'ai_log_analyzer',
    name: 'AI 日志分析',
    english: 'AI Log Analyzer',
    category: '日志复盘',
    phase: 3,
    summary: '用自然语言提问分析当前日志；复用 RGCS 站内 AI 与按需日志上下文。',
    hint: '尚未实现，此页不会发起任何分析。现在可先用站内通用 AI 抽屉，并把「硬件报告」的参数摘要或「PID 审查」的检查结果作为上下文贴过去。',
    tags: ['复用站内 AI'],
    planned_features: [
      '复用站内 AI 的模型/端点设置，不在浏览器保存 API Key',
      '按需挑选当前日志的概览、检查项、参数与消息片段作为上下文',
      '对话式提问并生成分析结论，可保存为报告或笔记'
    ],
    planned_note:
      '目前可先用站内通用 AI 抽屉提问；结构化日志摘要可先用「硬件报告」「日志查找器」「PID 审查」等已上线工具。',
    alternatives: ['hardware_report', 'log_finder', 'pid_review']
  },
  {
    id: 'video_overlay',
    name: '视频遥测回放',
    english: 'Video Overlay',
    category: '日志复盘',
    phase: 3,
    summary: '把当前日志的遥测叠加到本地视频上，播放与导出。',
    hint: '尚未实现，此页不会读取视频也不会导出。现在可先用「PID 审查」「流统计」的时间轴定位片段，再按导出的 CSV/JSON 在外部工具对齐视频。',
    tags: ['本地视频'],
    planned_features: [
      '选择本地视频文件，并与当前日志按时间对齐',
      '把姿态、速度、高度、模式等遥测叠加到画面上',
      '播放 / 逐帧查看，并导出叠加后的视频'
    ],
    planned_note: '这是独立的三期能力，目前还没有可替代的视频叠加入口；可先用已上线工具导出 CSV/JSON 或查看曲线。',
    alternatives: ['log_finder', 'pid_review']
  },

  // ------------------------------------------------------------ 调校与滤波
  {
    id: 'magfit',
    name: '磁力计拟合 MAGFit',
    english: 'MAGFit',
    category: '调校与滤波',
    phase: 1,
    summary: '用飞行日志拟合罗盘：offsets、scale、iron 校正与安装方向检查，输出 COMPASS_* 参数。',
    hint: '需要 ArduPilot .bin，且日志里要有 MAG/ATT/GPS。建议在上面框选一段姿态变化充分、油门平稳的飞行（原地不打杆的数据拟合不出 scale/iron）；offsets / scale / iron 至少勾一项。拟合结果看每个罗盘的残差与方向检查 best/second 的可信度，比值接近 1 时方向判断不可信。参数导出可复制，"送入参数"仍要你逐项确认。'
  },
  {
    id: 'filter_review',
    name: '滤波器审查',
    english: 'Filter Review',
    category: '调校与滤波',
    phase: 1,
    summary: '查看陀螺噪声与滤波配置，对比滤波前后噪声并预估改动滤波参数的效果。',
    hint: '需要 .bin 中的 IMU/RATE 记录；默认取正油门区间，框选时间窗会覆盖这个默认值。FFT 的 window_size 越大频率分辨率越高、但时间局部性越差。看的是滤波前/记录的后滤波/当前滤波估计三条谱线，以及候选陷波参数相对当前配置的 dB 差；推荐值只是候选，不会自动改飞控。'
  },
  {
    id: 'pid_review',
    name: 'PID 审查',
    english: 'PID Review',
    category: '调校与滤波',
    phase: 1,
    summary: '在时域/频域审查 PID 调参：阶跃响应估计、频谱与按参数变更分段。',
    hint: '需要 .bin 的 RATE/PID 记录；时间窗决定用哪一段做阶跃与频谱，"按参数变化分段"会用日志里的参数变更点切开。看阶跃的超调/上升/延迟与频域峰值、穿越频率；分段后各段的参数与指标并排对比，才能判断是哪次改参带来的变化。结论是估计值，不替代真机试飞。'
  },
  {
    id: 'filter_tool',
    name: '滤波器工具',
    english: 'Filter Tool',
    category: '调校与滤波',
    phase: 1,
    summary: '波特图工具：逐个查看低通/陷波滤波器的衰减与相位，以及速率 PID 的估计响应。',
    hint: '这是纯计算工具：不打开日志也能跑，手填滤波器参数即可；勾"用日志参数"才需要当前 .bin，且只读取参数值。看每个滤波器在目标频率的衰减（dB）与相位滞后，多个陷波叠加时重点看总相位代价；导出的 .param 只是文本，本工具不写飞控。'
  },
  {
    id: 'analytic_tune',
    name: '解析调参',
    english: 'Analytic Tune',
    category: '调校与滤波',
    phase: 2,
    summary: '用系统辨识数据预测速率/姿态环闭环响应，评估增益与滤波器改动。',
    hint: '需要含 SIDD/SIDP 激励的 ArduPilot .bin（本机样本日志没有，必须先做扫频）；没有激励时相干性/coherence 很低，预测曲线不可信。用时间窗限定激励段，axis 选要分析的轴；结果里先看拟合误差与相干性，再看开环裕度、带宽和候选增益预测。候选参数只生成文本，不自动下发。'
  },
  {
    id: 'sys_id',
    name: '系统辨识',
    english: 'SysID',
    category: '调校与滤波',
    phase: 3,
    summary: '从扫频/激励日志做系统辨识，拟合载具模型与频率响应。',
    hint: '尚未实现，此页不会做辨识。已有 SIDD/SIDP 日志时，可先用「解析调参」看频率响应与相干性，或用「PID 审查」看时域阶跃；本机样本日志不含 SysID 激励记录。',
    planned_features: [
      '从扫频/激励日志（SIDD/SIDP）辨识载具模型与频率响应',
      '估计增益、相位、延迟，并给出模型拟合质量',
      '与「解析调参」衔接，预测改参后的闭环响应'
    ],
    planned_note:
      '需要含 SIDD/SIDP 激励记录的日志；当前 data/logs 的样本不含 SysID 记录。已有 SID 数据的日志可先用「解析调参」或「PID 审查」。',
    alternatives: ['analytic_tune', 'pid_review', 'filter_review']
  },
  {
    id: 'thrust_expo',
    name: '推力曲线',
    english: 'Thrust Expo',
    category: '调校与滤波',
    phase: 2,
    summary: '推力指数计算器：拟合电机推力/油门曲线，辅助设置 MOT_THST_EXPO。',
    hint: '留空台架表会用内置 Example 数据，算出来的 expo 只适用于那组电机/桨。用真机数据时填 pwm–thrust 表，并核对 AUW（起飞重量）与电机数；勾"用日志参数"会从当前日志的 MOT_* 读基线，"参数覆盖"里的值优先级更高。看 suggested expo 与 hover throttle 是否落在实测区间内，导出的 .param 需确认后才会用到飞控。'
  },
  {
    id: 'airspeed_fit',
    name: '空速拟合',
    english: 'AirspeedFit',
    category: '调校与滤波',
    phase: 2,
    summary: '利用飞行日志做空速计在飞行中的校准拟合。',
    hint: '需要同时含 ARSP 空速与 GPS/EKF 地速的 .bin；时间窗请框一段匀速直线飞行（转弯和加减速会污染拟合）。温度源可选气压计或手填地面温度，速度源决定用 GPS 还是 EKF 地速做参照。看建议的 ARSPD_RATIO、相对当前值的变化百分比、1σ 与拟合前后 RMS；风估计大时结果要谨慎。'
  },

  // ------------------------------------------------------------ 规划与检查
  {
    id: 'geofence_generator',
    name: '地理围栏生成器',
    english: 'Geofence Generator',
    category: '规划与检查',
    phase: 2,
    summary: '在地图上绘制地理围栏，生成可送入 RGCS 围栏配置的定义。',
    hint: '可以手填多边形/带洞/圆，也可以用当前日志的 GPS 凸包起点；顶点自交、洞嵌套不合法时会明确报错，不会悄悄生成坏围栏。简化（Visvalingam–Whyatt）只改顶点数，先看面积/质心/bbox 是否还能接受。导出有三种：QGC .waypoints、RGCS fence.polygon.set JSON、伴随 .param；生成和预览都不会自动上传。'
  },
  {
    id: 'kinematic_tool',
    name: '运动学工具',
    english: 'Kinematic Tool',
    category: '规划与检查',
    phase: 2,
    summary: '基于 ArduPilot 控制模型的航点/路径运动学分析，查看跟踪与减速过程。',
    hint: '按轴与运动模式（rate/pos）填目标角/角速率、初值和限幅；勾"用日志参数"才会读当前日志的 ATC_* 作为基线，手填值优先。三条曲线分别是 sqrt 减速、S 曲线与 Ruckig，对比它们的轨迹时长与超调；时间常数决定输入整形的柔和程度。结果是运动学仿真，不含飞控实际跟踪误差。'
  },
  {
    id: 'scurve_tool',
    name: 'S 曲线规划器',
    english: 'SCurve Tool',
    category: '规划与检查',
    phase: 2,
    summary: 'S 曲线速度规划的轨迹与曲线绘图工具。',
    hint: '纯参数工具，不需要日志：填 4 个航点与 WP_NAV/ATC_* 参数即可生成 1D S 曲线（pos/vel/accel/jerk/snap）和 3D 轨迹。重点看每个航段是否能在限定的 accel/jerk 内停下、以及到达步数；实现刻意保留了 ArduPilot 的 f32 累加行为，所以微小尾差是正常的。'
  },
  {
    id: 'rotation_check',
    name: '旋转检查',
    english: 'Rotation Check',
    category: '规划与检查',
    phase: 2,
    summary: '姿态/旋转辅助检查：核对板卡与传感器安装方向是否与参数一致。',
    hint: '既可挑 44 种标准旋转，也可填自定义 roll/pitch/yaw；选"日志 AHRS"才会从当前日志读 AHRS_ORIENTATION / COMPASS_ORIENT* 做一致性检查。看旋转矩阵、欧拉角与轴映射三者的对应关系；标准匹配与日志方向不一致时，以实物安装方向为准再决定改哪个参数。本工具只显示检查结果，不写参数。'
  }
];

export const ANALYSIS_BY_ID: Readonly<Record<string, AnalysisToolDef>> = Object.fromEntries(
  ANALYSIS_TOOLS.map((t) => [t.id, t])
);

export const PHASE_LABEL: Record<AnalysisPhase, string> = { 1: '一期', 2: '二期', 3: '三期' };

/** 对外展示的状态：一期/二期已上线；三期是规划中（尚未实现）。 */
export type AnalysisStatus = 'ready' | 'planned';
export const STATUS_LABEL: Record<AnalysisStatus, string> = { ready: '已上线', planned: '规划中' };
export function analysisStatus(phase: AnalysisPhase): AnalysisStatus {
  return phase >= 3 ? 'planned' : 'ready';
}
export const ANALYSIS_READY_COUNT = ANALYSIS_TOOLS.filter((t) => analysisStatus(t.phase) === 'ready').length;
export const ANALYSIS_PLANNED_COUNT = ANALYSIS_TOOLS.filter((t) => analysisStatus(t.phase) === 'planned').length;

/**
 * 后端真正接受 `time_start_s` / `time_end_s` 的工具（crates/logtools 各模块头注释）。
 * 其它工具即使展开时间轴，也不会收到这两个参数，避免 `bad_params` 或假装的"已应用"。
 */
export const TIME_WINDOW_TOOLS: ReadonlySet<string> = new Set([
  'magfit',
  'filter_review',
  'pid_review',
  'stream_stats',
  'airspeed_fit',
  'analytic_tune',
  'px4_review'
]);

/** 这些工具只支持 PX4 ULog (.ulg)；需要 PX4 日志（QGroundControl/Logs）或 .ulg 文件。 */
export const ULOG_REQUIRED: ReadonlySet<string> = new Set(['px4_review']);

/** 这些工具必须先在「文件」页打开一份 ArduPilot DataFlash .bin 日志。 */
export const DATAFLASH_REQUIRED: ReadonlySet<string> = new Set([
  'magfit',
  'filter_review',
  'pid_review',
  'stream_stats',
  'airspeed_fit',
  'analytic_tune'
]);

/** 已上线工具在日志不可用时的统一提示；不需要日志/可选日志的工具返回空串。 */
export function analysisLogHint(tool: string, logPath: string, logKind: string): string {
  if (ULOG_REQUIRED.has(tool)) {
    if (logPath === '')
      return '该工具需要 PX4 ULog 日志：可在上方「PX4 日志」里选一份 .ulg，或先在「文件」页打开/导入 .ulg。';
    if (logKind !== 'ulog')
      return 'PX4 飞行回顾仅支持 PX4 ULog (.ulg)；当前日志不是 .ulg。请换一份 PX4 日志，或用上方「PX4 日志」下拉选择。';
    return '';
  }
  if (!DATAFLASH_REQUIRED.has(tool)) return '';
  if (logPath === '') return '该工具需要日志：请先在「文件」页打开一份 ArduPilot DataFlash .bin 日志。';
  if (logKind !== 'dataflash') {
    if (logKind === 'ulog')
      return '该工具仅支持 ArduPilot DataFlash .bin；当前是 PX4 ULog，请改用「PX4 飞行回顾」，或在「文件」页换一份 .bin 日志。';
    return '该工具仅支持 ArduPilot DataFlash .bin；当前日志不是 .bin，请在「文件」页换一份日志。';
  }
  return '';
}

/**
 * 按当前日志类型自动匹配工具（2026-12-15，用户要求）：
 * - PX4 ULog (`ulog`)：只列「PX4 飞行回顾」（AP WebTools 工具只支持 .bin / 参数，不在此日志类型下干扰）；
 * - ArduPilot DataFlash (`dataflash`)：列 17 个 AP/WebTools 工具（隐藏只支持 .ulg 的 PX4 飞行回顾）；
 * - tlog / 未打开日志 / 其它：返回全部（不按类型裁剪；各工具自己提示需要什么日志）。
 */
export function toolsForLogKind(tools: readonly AnalysisToolDef[], logKind: string): readonly AnalysisToolDef[] {
  if (logKind === 'ulog') return tools.filter((t) => t.id === 'px4_review');
  if (logKind === 'dataflash') return tools.filter((t) => t.id !== 'px4_review');
  return tools;
}

/** 日志类型短标签（工具页自动匹配提示用）。 */
export function logKindLabel(kind: string): string {
  switch (kind) {
    case 'dataflash':
      return 'ArduPilot DataFlash';
    case 'ulog':
      return 'PX4 ULog';
    case 'tlog':
      return 'MAVLink tlog';
    default:
      return kind !== '' ? kind : '未打开日志';
  }
}

export function buildAnalysisGroups(tools: readonly AnalysisToolDef[], query: string) {
  const q = query.trim().toLowerCase();
  const matched = q
    ? tools.filter((t) => [t.name, t.english, t.id, t.summary].join(' ').toLowerCase().includes(q))
    : tools;
  return ANALYSIS_CATEGORIES.map((name) => ({ name, tools: matched.filter((t) => t.category === name) })).filter(
    (g) => g.tools.length > 0
  );
}

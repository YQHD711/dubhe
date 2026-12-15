/**
 * RGCS 原生「分析工具」目录（对标 ArduPilot WebTools 的 17 个日志/参数上下文工具）。
 *
 * 注意：这些工具全部是 RGCS 自己的 Rust 算法 + Svelte 视图，不内嵌 WebTools。
 * 工具 id 与 `crates/logtools` / `proto/analysis.md` 的 `tool` 对齐；分期见 docs/NATIVE-ANALYSIS.md。
 * DFULoader 在固件面板、OSD 在「OSD 屏幕」面板、TelemetryDashboard/SimpleGCS 是独立实时面板，
 * 不在此目录（17 + 4 = 21）。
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
    summary: '按飞控唯一硬件 ID 分组排序日志目录，并追踪跨日志的参数变化。'
  },
  {
    id: 'hardware_report',
    name: '硬件报告',
    english: 'Hardware Report',
    category: '日志复盘',
    phase: 1,
    summary: '从日志或参数文件生成硬件概览、固件/板卡识别、参数集提取（全量/变更/最小）与传感器偏移。'
  },
  {
    id: 'stream_stats',
    name: '流统计',
    english: 'Stream Stats',
    category: '日志复盘',
    phase: 2,
    summary: '统计日志中 MAVLink 消息流的频率与带宽占用。'
  },
  {
    id: 'ai_log_analyzer',
    name: 'AI 日志分析',
    english: 'AI Log Analyzer',
    category: '日志复盘',
    phase: 3,
    summary: '用自然语言提问分析当前日志；复用 RGCS 站内 AI 与按需日志上下文。',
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
    summary: '用飞行日志拟合罗盘：offsets、scale、iron 校正与安装方向检查，输出 COMPASS_* 参数。'
  },
  {
    id: 'filter_review',
    name: '滤波器审查',
    english: 'Filter Review',
    category: '调校与滤波',
    phase: 1,
    summary: '查看陀螺噪声与滤波配置，对比滤波前后噪声并预估改动滤波参数的效果。'
  },
  {
    id: 'pid_review',
    name: 'PID 审查',
    english: 'PID Review',
    category: '调校与滤波',
    phase: 1,
    summary: '在时域/频域审查 PID 调参：阶跃响应估计、频谱与按参数变化分段。'
  },
  {
    id: 'filter_tool',
    name: '滤波器工具',
    english: 'Filter Tool',
    category: '调校与滤波',
    phase: 1,
    summary: '波特图工具：逐个查看低通/陷波滤波器的衰减与相位，以及速率 PID 的估计响应。'
  },
  {
    id: 'analytic_tune',
    name: '解析调参',
    english: 'Analytic Tune',
    category: '调校与滤波',
    phase: 2,
    summary: '用系统辨识数据预测速率/姿态环闭环响应，评估增益与滤波器改动。'
  },
  {
    id: 'sys_id',
    name: '系统辨识',
    english: 'SysID',
    category: '调校与滤波',
    phase: 3,
    summary: '从扫频/激励日志做系统辨识，拟合载具模型与频率响应。',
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
    summary: '推力指数计算器：拟合电机推力/油门曲线，辅助设置 MOT_THST_EXPO。'
  },
  {
    id: 'airspeed_fit',
    name: '空速拟合',
    english: 'AirspeedFit',
    category: '调校与滤波',
    phase: 2,
    summary: '利用飞行日志做空速计在飞行中的校准拟合。'
  },

  // ------------------------------------------------------------ 规划与检查
  {
    id: 'geofence_generator',
    name: '地理围栏生成器',
    english: 'Geofence Generator',
    category: '规划与检查',
    phase: 2,
    summary: '在地图上绘制地理围栏，生成可送入 RGCS 围栏配置的定义。'
  },
  {
    id: 'kinematic_tool',
    name: '运动学工具',
    english: 'Kinematic Tool',
    category: '规划与检查',
    phase: 2,
    summary: '基于 ArduPilot 控制模型的航点/路径运动学分析，查看跟踪与减速过程。'
  },
  {
    id: 'scurve_tool',
    name: 'S 曲线规划器',
    english: 'SCurve Tool',
    category: '规划与检查',
    phase: 2,
    summary: 'S 曲线速度规划的轨迹与曲线绘图工具。'
  },
  {
    id: 'rotation_check',
    name: '旋转检查',
    english: 'Rotation Check',
    category: '规划与检查',
    phase: 2,
    summary: '姿态/旋转辅助检查：核对板卡与传感器安装方向是否与参数一致。'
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
  if (!DATAFLASH_REQUIRED.has(tool)) return '';
  if (logPath === '') return '该工具需要日志：请先在「文件」页打开一份 ArduPilot DataFlash .bin 日志。';
  if (logKind !== 'dataflash')
    return '该工具仅支持 ArduPilot DataFlash .bin；当前日志不是 .bin，请在「文件」页换一份日志。';
  return '';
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

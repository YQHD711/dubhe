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
  /** 1 = 一期主力；2 = 二期；3 = 三期 */
  phase: AnalysisPhase;
  tags?: readonly string[];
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
    summary: '统计日志中 MAVLink 消息流的频率与带宽占用。',
    tags: ['WIP']
  },
  {
    id: 'ai_log_analyzer',
    name: 'AI 日志分析',
    english: 'AI Log Analyzer',
    category: '日志复盘',
    phase: 3,
    summary: '用自然语言提问分析当前日志；复用 RGCS 站内 AI 与按需日志上下文。',
    tags: ['复用站内 AI']
  },
  {
    id: 'video_overlay',
    name: '视频遥测回放',
    english: 'Video Overlay',
    category: '日志复盘',
    phase: 3,
    summary: '把当前日志的遥测叠加到本地视频上，播放与导出。',
    tags: ['本地视频']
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
    summary: '用系统辨识数据预测速率/姿态环闭环响应，评估增益与滤波器改动。',
    tags: ['WIP']
  },
  {
    id: 'sys_id',
    name: '系统辨识',
    english: 'SysID',
    category: '调校与滤波',
    phase: 3,
    summary: '从扫频/激励日志做系统辨识，拟合载具模型与频率响应。',
    tags: ['WIP']
  },
  {
    id: 'thrust_expo',
    name: '推力曲线',
    english: 'Thrust Expo',
    category: '调校与滤波',
    phase: 2,
    summary: '推力指数计算器：拟合电机推力/油门曲线，辅助设置 MOT_THST_EXPO。',
    tags: ['WIP']
  },
  {
    id: 'airspeed_fit',
    name: '空速拟合',
    english: 'AirspeedFit',
    category: '调校与滤波',
    phase: 2,
    summary: '利用飞行日志做空速计在飞行中的校准拟合。',
    tags: ['WIP']
  },

  // ------------------------------------------------------------ 规划与检查
  {
    id: 'geofence_generator',
    name: '地理围栏生成器',
    english: 'Geofence Generator',
    category: '规划与检查',
    phase: 2,
    summary: '在地图上绘制地理围栏，生成可送入 RGCS 围栏配置的定义。',
    tags: ['WIP']
  },
  {
    id: 'kinematic_tool',
    name: '运动学工具',
    english: 'Kinematic Tool',
    category: '规划与检查',
    phase: 2,
    summary: '基于 ArduPilot 控制模型的航点/路径运动学分析，查看跟踪与减速过程。',
    tags: ['WIP']
  },
  {
    id: 'scurve_tool',
    name: 'S 曲线规划器',
    english: 'SCurve Tool',
    category: '规划与检查',
    phase: 2,
    summary: 'S 曲线速度规划的轨迹与曲线绘图工具。',
    tags: ['WIP']
  },
  {
    id: 'rotation_check',
    name: '旋转检查',
    english: 'Rotation Check',
    category: '规划与检查',
    phase: 2,
    summary: '姿态/旋转辅助检查：核对板卡与传感器安装方向是否与参数一致。',
    tags: ['WIP']
  }
];

export const ANALYSIS_BY_ID: Readonly<Record<string, AnalysisToolDef>> = Object.fromEntries(
  ANALYSIS_TOOLS.map((t) => [t.id, t])
);

export const PHASE_LABEL: Record<AnalysisPhase, string> = { 1: '一期', 2: '二期', 3: '三期' };

export function buildAnalysisGroups(tools: readonly AnalysisToolDef[], query: string) {
  const q = query.trim().toLowerCase();
  const matched = q
    ? tools.filter((t) => [t.name, t.english, t.id, t.summary].join(' ').toLowerCase().includes(q))
    : tools;
  return ANALYSIS_CATEGORIES.map((name) => ({ name, tools: matched.filter((t) => t.category === name) })).filter(
    (g) => g.tools.length > 0
  );
}

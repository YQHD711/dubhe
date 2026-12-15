//! MCP 工具层 + 站内 AI 的**数据与策略**外壳。
//!
//! ## 三条设计约束
//!
//! 1. **模型不算数**。所有数字来自 logparse / tuning / 遥测快照，
//!    模型只负责把它们讲成人话。工具返回里的每个结论都带推导 id。
//! 2. **不绑死传输**。本 crate 只认 [Backend] 这个 trait，不知道 axum、
//!    也不知道 WebSocket。stdio 与 HTTP 是 [mcp] 里两个薄适配器。
//! 3. **白名单在服务端**。这里不复制一份命令白名单，直接问 Backend，
//!    避免出现 command_cmd::ALLOWED 与 command_link 那种两份名单漂移。
//!
//! ## 为什么自己写 MCP 协议层
//!
//! MCP 的 stdio 传输就是「一行一个 JSON-RPC 2.0 消息」，核心只有
//! initialize / tools/list / tools/call 三个方法。为它引一个会拉进
//! hyper + TLS + tokio 全套的依赖，对一个 4.56 MB 的 sidecar 不划算。
//! 协议层在 [mcp] 里约 250 行，可读、可测、可替换成官方 SDK 的适配器。

pub mod analysis;
pub mod audit;
pub mod llm;
pub mod mcp;
pub mod policy;
pub mod tools;

use serde_json::Value;
use std::sync::Arc;

/// 地面站数据源。实现放在 gcsd（它有 Hub），测试用 Mock。
///
/// 之所以不用泛型参数而是 trait object：工具分发是运行期按名字查的，
/// 编译期多态在这里只会让签名爆炸。
pub trait Backend: Send + Sync {
    /// 当前状态快照（遥测字段 + 链路 + 计数器）
    fn snapshot(&self) -> Value;

    /// 全部参数（名字 -> 值）。用于 tuning 与参数查询。
    fn params(&self) -> Vec<(String, f64)>;

    /// 飞控家族，决定读哪组参数名。
    fn firmware(&self) -> tuning::Firmware;

    /// 链路状态。
    fn link_status(&self) -> Value;

    /// 提交一条 MAV_CMD。**白名单校验发生在实现里**，这里只转发。
    fn submit_command(&self, command: u16, params: [f32; 7]) -> Result<u64, String>;

    /// 是否已解锁（危险动作的判据之一）。
    fn armed(&self) -> bool;

    /// 日志目录（供 log.list 使用）。
    fn log_dir(&self) -> std::path::PathBuf;

    // ---- 以下有默认实现：后端不支持时返回结构化错误，而不是装作成功 ----

    /// 写一个参数。**串行队列在 Hub 里**，这里只转发。
    fn set_param(&self, _name: &str, _value: f32) -> Result<u64, String> {
        Err("本后端不支持写参数".into())
    }

    /// 单个参数的元数据（单位/范围/说明）。
    fn param_meta(&self, _name: &str) -> Option<Value> {
        None
    }

    /// 按关键字搜参数元数据。
    fn param_search_meta(&self, _q: &str, _limit: usize) -> Vec<Value> {
        Vec::new()
    }

    /// 切换链路（tcp:/udp:/serial:/ble:）。
    fn connect_link(&self, _source: &str) -> Result<(), String> {
        Err("本后端不支持切换链路".into())
    }

    fn disconnect_link(&self) -> Result<(), String> {
        Err("本后端不支持断开链路".into())
    }

    /// 引导飞行到某点（需要 GUIDED 模式）。
    fn guided_goto(&self, _lat: f64, _lon: f64, _alt_m: f32) -> Result<u64, String> {
        Err("本后端不支持引导飞行".into())
    }

    /// 执行器测试（会真的让电机转）。
    fn actuator(&self, _function: f32, _value: f32, _timeout_s: f32) -> Result<(), String> {
        Err("本后端不支持执行器测试".into())
    }
}

/// 工具权限级。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    /// 无副作用
    Read,
    /// 可恢复、有 ACK
    Write,
    /// 会动执行器 / 擦写固件 / 起飞降落
    Dangerous,
}

impl Level {
    pub fn name(self) -> &'static str {
        match self {
            Level::Read => "read",
            Level::Write => "write",
            Level::Dangerous => "dangerous",
        }
    }
}

/// 一次工具调用的结果。
#[derive(Debug, Clone)]
pub struct ToolResult {
    pub text: String,
    pub is_error: bool,
}

impl ToolResult {
    pub fn ok(v: &Value) -> Self {
        Self {
            text: serde_json::to_string(v).unwrap_or_else(|_| "{}".into()),
            is_error: false,
        }
    }

    pub fn text(s: impl Into<String>) -> Self {
        Self {
            text: s.into(),
            is_error: false,
        }
    }

    pub fn err(s: impl Into<String>) -> Self {
        Self {
            text: s.into(),
            is_error: true,
        }
    }
}

/// 运行上下文：数据源 + 策略 + 审计。
#[derive(Clone)]
pub struct Ctx {
    pub backend: Arc<dyn Backend>,
    pub policy: Arc<policy::Policy>,
    pub audit: Arc<audit::Audit>,
}

// Arc<dyn Backend> 没有 Debug，所以手写一个只标类型的实现：
// server::ServerConfig 有 #[derive(Debug)]，缺了它整条配置就编不过。
impl std::fmt::Debug for Ctx {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Ctx").finish_non_exhaustive()
    }
}

/// 工具表。名字与 inputSchema 从这里出，模型看到的就是这个。
pub fn tool_defs() -> Value {
    serde_json::json!([
        {
            "name": "state.snapshot",
            "description": "读取当前飞行状态快照：遥测字段（带单位与有效性）、链路状态、计数器。纯读无副作用。不要用它轮询，需要持续观测请让用户看面板。",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "link.status",
            "description": "读取链路状态：阶段、端点、心跳年龄、sysid、丢帧计数。排查「连不上 / 数据不动」先看这个。",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "log.list",
            "description": "列出本机飞行日志目录里的文件（名、大小、修改时间）。",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "log.brief",
            "description": "把一份飞行日志压成给模型看的摘要：检查结论、模式时间轴、所有字段的全文件统计、核心通道的分窗口统计。返回里的每个数字都可回溯到时间区间。**不要**自己从原始日志算数。",
            "inputSchema": {
                "type": "object",
                "properties": { "path": { "type": "string", "description": "日志绝对路径或相对项目根的路径" } },
                "required": ["path"],
                "additionalProperties": false
            }
        },
        {
            "name": "tuning.analyze",
            "description": "四环带宽诊断：从飞控参数算姿态/速度/位置环带宽，从日志反推开环相位裕度与灵敏度峰值，产出带推导 id 的调参建议。角速度环带宽**算不出来**，工具会明确说明原因。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "log": { "type": "string", "description": "可选：日志路径。不提供则只做参数层面的阶梯检查" },
                    "firmware": { "type": "string", "enum": ["ardupilot", "px4"], "description": "可选：覆盖自动识别" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "vehicle.info",
            "description": "读飞控身份：机型、固件版本、能力位。判断「这份参数表是不是这一版固件的」先看它。",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "param.search",
            "description": "按关键字搜参数：名字或说明里含这个词的前 N 个，带当前值与单位/范围/说明。用于「有哪些振动相关参数」这类问题。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "关键字，例如 vibe / rll / batt_low" },
                    "limit": { "type": "integer", "description": "最多返回几条，默认 20，上限 100" }
                },
                "required": ["query"],
                "additionalProperties": false
            }
        },
        {
            "name": "param.get",
            "description": "读一个或多个参数的当前值与元数据（单位、范围、说明、位掩码含义）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "names": { "type": "array", "items": { "type": "string" }, "description": "参数名列表" }
                },
                "required": ["names"],
                "additionalProperties": false
            }
        },
        {
            "name": "param.set",
            "description": "写一个参数。服务端串行队列，一次只能有一条在途；返回写入请求号，结果要再读 param.get 确认（飞控回读才是真的）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string" },
                    "value": { "type": "number" }
                },
                "required": ["name", "value"],
                "additionalProperties": false
            }
        },
        {
            "name": "link.connect",
            "description": "切换/建立数据源链路。source 形如 tcp:127.0.0.1:5760、udp:0.0.0.0:14550、serial:COM7:57600。会先断开当前链路。",
            "inputSchema": {
                "type": "object",
                "properties": { "source": { "type": "string" } },
                "required": ["source"],
                "additionalProperties": false
            }
        },
        {
            "name": "link.disconnect",
            "description": "断开当前链路（不影响 gcsd 进程）。",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "guided.goto",
            "description": "引导飞行到指定坐标（SET_POSITION_TARGET_GLOBAL_INT）。**必须先处在接受位置目标的模式**（GUIDED / PX4 的 OFFBOARD 类），否则飞控会静默忽略。需要 confirm_token。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "lat": { "type": "number", "description": "WGS84 纬度（度）" },
                    "lon": { "type": "number", "description": "WGS84 经度（度）" },
                    "alt_m": { "type": "number", "description": "相对 home 的高度（米）" },
                    "confirm_token": { "type": "string" }
                },
                "required": ["lat", "lon", "alt_m"],
                "additionalProperties": false
            }
        },
        {
            "name": "actuator.test",
            "description": "执行器测试：**会真的转电机**。function 是 1000 + 输出功能号（不是通道号）。必须先拆桨，且飞控必须处于未解锁。需要 confirm_token。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "function": { "type": "number", "description": "1000 + 输出功能号，范围 1000..1200" },
                    "value": { "type": "number", "description": "归一化值或 PWM" },
                    "timeout_s": { "type": "number", "description": "超时秒数，必须有限" },
                    "confirm_token": { "type": "string" }
                },
                "required": ["function", "value", "timeout_s"],
                "additionalProperties": false
            }
        },
        {
            "name": "log.series",
            "description": "取一条日志里某通道的时间序列（降采样到最多 500 点）。给曲线看形状用；要结论请用 log.brief。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "日志路径" },
                    "msg": { "type": "string", "description": "消息名，例如 ATT / VIBE / BAT" },
                    "field": { "type": "string", "description": "字段名，例如 Roll / VibeY / Volt" },
                    "t0": { "type": "number", "description": "起始秒，可选" },
                    "t1": { "type": "number", "description": "结束秒，可选" }
                },
                "required": ["path", "msg", "field"],
                "additionalProperties": false
            }
        },
        {
            "name": "analysis.magfit",
            "description": "磁力计拟合：从 ArduPilot .bin 的 MAG/ATT/GPS 拟合罗盘 offsets/scale/iron 与安装方向，输出 COMPASS_* 参数。需要日志（传 path）；用 params.time_start_s/time_end_s 选一段姿态变化充分、油门平稳的飞行，fits 至少勾一项。看每个罗盘残差与方向检查的 best/second 可信度，比值接近 1 时方向判断不可信。只读，不会写飞控。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "ArduPilot DataFlash .bin 路径" },
                    "params": { "type": "object", "description": "工具专属参数：time_start_s、time_end_s、lat、lon、fits（offsets/scale/iron）、motor（auto/none/current/throttle）、attitude（auto/dcm/ekf2/ekf3）、orientation_fix（check/fix90/fix45）。均可省略，取工具默认值。" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "analysis.filter_review",
            "description": "滤波器审查：看陀螺噪声与滤波配置，对比滤波前/记录的后滤波/当前滤波估计三条谱线，给候选陷波参数相对当前配置的 dB 差。需要 .bin（传 path）；默认取正油门区间，传 time_start_s/time_end_s 覆盖。FFT window_size 越大频率分辨率越高但时间局部性越差。推荐值只是候选，不会自动改飞控。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "ArduPilot DataFlash .bin 路径" },
                    "params": { "type": "object", "description": "工具专属参数：time_start_s、time_end_s、sample_source（auto/raw/batch）、window_size（2 的幂，16..65536）、windows_per_batch、filter_version、sensor、bode、band_start_hz、band_end_hz、candidates。缺省取默认值。" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "analysis.pid_review",
            "description": "PID 审查：在时域/频域审查 PID 调参，做阶跃响应估计、频谱与按参数变更分段。需要 .bin 的 RATE/PID 记录（传 path）；time_start_s/time_end_s 决定用哪段做阶跃与频谱。看阶跃超调/上升/延迟与频域峰值/穿越频率；按参数变化分段后各段并排对比，判断是哪次改参带来的变化。结论是估计值，不替代真机试飞。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "ArduPilot DataFlash .bin 路径" },
                    "params": { "type": "object", "description": "工具专属参数：time_start_s、time_end_s、axis、include_step 等，缺省取默认值。" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "analysis.filter_tool",
            "description": "滤波器工具：纯计算，逐个查看低通/陷波滤波器的衰减(dB)与相位滞后及速率 PID 的估计响应。不打开日志也能跑，手填滤波器参数即可；只有 params.use_log_params=true 才需要 path（.bin），且只读参数值。多个陷波叠加时重点看总相位代价。导出的 .param 只是文本，本工具不写飞控。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "可选：仅 use_log_params=true 时需要，ArduPilot .bin 路径" },
                    "params": { "type": "object", "description": "工具专属参数：手填滤波器参数对象，或 param_text（.param 文本）、query、use_log_params，缺省取默认值。" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "analysis.hardware_report",
            "description": "硬件报告：从 .bin 或 .param 文本生成硬件概览、固件/板卡识别、参数集提取与传感器偏移清单（对标 WebTools HardwareReport）。传 path 读当前 .bin；或在 params.param_text 里传 .param 文本离线跑。params.minimal_base/minimal_groups 控制参数集精简口径。只读，不写飞控。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "可选：ArduPilot .bin 路径；提供 param_text 时可省略" },
                    "params": { "type": "object", "description": "工具专属参数：param_text（.param 文本）、minimal_base、minimal_groups 等，缺省取默认值。" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "analysis.log_finder",
            "description": "日志查找器：扫描 RGCS 日志目录，按飞控硬件 ID 分组并追踪日志间的参数变化（added/missing/changed）。不需要 path，也不接受客户端路径——扫的是后端 --log-dir 白名单目录；目录由服务端给出。只读。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "params": { "type": "object", "description": "工具专属参数（可选）：排序/分组选项，缺省取默认值。" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "analysis.stream_stats",
            "description": "流统计：统计日志中 MAVLink 数据流的频率与带宽占用，含窗口统计、组成、速率。需要 .bin（传 path）；time_start_s/time_end_s 限定窗口，window_s 定统计窗口，unit 选单位，min_hz 过滤低频。只读。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "ArduPilot DataFlash .bin 路径" },
                    "params": { "type": "object", "description": "工具专属参数：time_start_s、time_end_s、window_s、unit、min_hz 等，缺省取默认值。" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "analysis.rotation_check",
            "description": "旋转检查：核对板卡与传感器安装方向是否与参数一致。既可挑 44 种标准旋转，也可填自定义 roll/pitch/yaw；params.rotation 选标准旋转，选日志 AHRS 时读 path 里的 AHRS_ORIENTATION/COMPASS_ORIENT* 做一致性检查。看旋转矩阵、欧拉角与轴映射的对应关系；标准匹配与日志方向不一致时以实物安装为准。只读，不写参数。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "可选：需要从日志读 AHRS 方向时提供 .bin 路径" },
                    "params": { "type": "object", "description": "工具专属参数：rotation（标准旋转名）或自定义 roll/pitch/yaw、是否用日志 AHRS，缺省取默认值。" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "analysis.scurve_tool",
            "description": "S 曲线规划器：纯参数工具，不需要日志。填航点与 WP_NAV/ATC_* 参数生成 1D S 曲线（pos/vel/accel/jerk/snap）与 3D 轨迹。重点看每个航段能否在限定 accel/jerk 内停下、到达步数；实现保留 ArduPilot 的 f32 累加行为，微小尾差正常。只读。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "params": { "type": "object", "description": "工具专属参数：4 个航点及 WP_NAV_*/ATC_* 限幅参数，缺省取默认值。" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "analysis.kinematic_tool",
            "description": "运动学工具：基于 ArduPilot 控制模型的航点/路径运动学分析。按 axis 与 mode（rate/pos）填目标角/角速率、初值与限幅；params.use_log_params=true 才读 path 里 ATC_* 作基线，手填优先。三条曲线对比 sqrt/S 曲线/Ruckig 的轨迹时长与超调。结果是运动学仿真，不含飞控实际跟踪误差。只读。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "可选：仅 use_log_params=true 时需要，ArduPilot .bin 路径" },
                    "params": { "type": "object", "description": "工具专属参数：axis、mode、目标角/角速率、rate_max、accel_max、input_tc、rate_tc、use_log_params、param_text、params，缺省取默认值。" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "analysis.airspeed_fit",
            "description": "空速拟合：用飞行日志做空速计在飞行中的校准拟合。需要同时含 ARSP 空速与 GPS/EKF 地速的 .bin（传 path）；time_start_s/time_end_s 请框一段匀速直线飞行（转弯/加减速会污染拟合）。velocity_source 选 GPS 或 EKF 地速做参照，温度源可选气压计或手填。看建议的 ARSPD_RATIO、相对当前值变化百分比、1σ 与拟合前后 RMS；风估计大时结果要谨慎。只读，不写飞控。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "ArduPilot DataFlash .bin 路径（含 ARSP 与 GPS/EKF）" },
                    "params": { "type": "object", "description": "工具专属参数：time_start_s、time_end_s、velocity_source、temperature 等，缺省取默认值。" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "analysis.geofence_generator",
            "description": "地理围栏生成器：手填多边形/带洞/圆，或用当前日志的 GPS 凸包起点，生成可送 RGCS 围栏配置的定义。顶点自交、洞嵌套不合法会明确报错，不悄悄生成坏围栏。简化只改顶点数，先看面积/质心/bbox 是否可接受。导出三种：QGC .waypoints、RGCS fence.polygon.set JSON、伴随 .param；生成和预览都不会自动上传。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "可选：需要用日志 GPS 凸包作起点时提供 .bin 路径" },
                    "params": { "type": "object", "description": "工具专属参数：return_point、多边形顶点/带洞、圆（center/radius_m）、inclusion、log_track 等，缺省取默认值。" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "analysis.thrust_expo",
            "description": "推力曲线：拟合电机推力/油门曲线，辅助设置 MOT_THST_EXPO。留空台架表用内置 Example 数据（只适用那组电机/桨）；真机数据填 pwm–thrust 表并核对 auw（起飞重量）与 motor_count。params.use_log_params=true 从 path 读 MOT_* 基线，params 里的覆盖值优先级更高。看 suggested expo 与 hover throttle 是否落在实测区间；导出的 .param 需确认才用到飞控。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "可选：仅 use_log_params=true 时需要，ArduPilot .bin 路径" },
                    "params": { "type": "object", "description": "工具专属参数：use_log_params、param_text、params（覆盖）、auw、motor_count、expo、optimize、max_points、table/table_text，缺省取默认值。" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "analysis.analytic_tune",
            "description": "解析调参：用系统辨识数据（SIDD/SIDP 激励）预测速率/姿态环闭环响应，评估增益与滤波器改动。需要含扫频激励的 .bin（传 path）；没有激励时相干性低、预测不可信。time_start_s/time_end_s 限定激励段，axis 选轴；先看拟合误差与相干性，再看开环裕度、带宽和候选增益预测。候选参数只生成文本，不自动下发。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "含 SIDD/SIDP 激励的 ArduPilot .bin 路径" },
                    "params": { "type": "object", "description": "工具专属参数：axis、time_start_s、time_end_s、use_attitude、use_ang、auto_candidates、candidates、params（覆盖）等，缺省取默认值。" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "analysis.px4_review",
            "description": "PX4 飞行回顾：原生分析 PX4 ULog (.ulg) 飞行日志——总览、12 项自动检查（姿态跟踪/电池/振动/执行器/EKF/GPS/CPU/事件/failsafe/模式等）与姿态、高度/速度、电池、执行器、振动、EKF、GPS、RC、CPU 曲线。需要 .ulg（传 path）；time_start_s/time_end_s 限定分析窗口（原始秒），max_points 控制每序列抽稀上限。检查阈值是 RGCS 启发式，不替代试飞；只读，不上传、不写飞控。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "PX4 ULog (.ulg) 路径" },
                    "params": { "type": "object", "description": "工具专属参数：time_start_s、time_end_s（原始日志秒）、max_points（200..=2000），缺省取默认值。" }
                },
                "required": ["path"],
                "additionalProperties": false
            }
        },
        {
            "name": "command.send",
            "description": "发送一条 MAV_CMD。只接受服务端白名单内的命令，白名单外一律 forbidden。危险命令（解锁/起飞/降落/重启）需要先申请确认令牌。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "command": { "type": "integer", "description": "MAV_CMD 编号" },
                    "param1": { "type": "number" },
                    "param2": { "type": "number" },
                    "param3": { "type": "number" },
                    "param4": { "type": "number" },
                    "param5": { "type": "number" },
                    "param6": { "type": "number" },
                    "param7": { "type": "number" },
                    "confirm_token": { "type": "string", "description": "危险命令的确认令牌" }
                },
                "required": ["command"],
                "additionalProperties": false
            }
        }
    ])
}

/// 按名字分发。**唯一的执行入口**。
pub fn call(ctx: &Ctx, name: &str, args: &Value) -> ToolResult {
    let started = std::time::Instant::now();
    let out = tools::dispatch(ctx, name, args);
    ctx.audit.record(name, args, &out, started.elapsed());
    out
}

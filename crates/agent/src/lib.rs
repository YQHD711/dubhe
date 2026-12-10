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

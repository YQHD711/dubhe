//! mav-core —— MAVLink 编解码与会话层。
//!
//! 设计约束（见 docs/PITFALLS.md）：
//!
//! * **A1** v1 与 v2 必须同时能收：读取侧走 `VersionFilter::Any`，由首字节
//!   （`0xFE` / `0xFD`）自动识别；发送侧跟随链路最近一次观察到的版本，
//!   默认 v2。
//! * **A2** 心跳必须 1 Hz，不能因为"数据没变"就省掉。
//! * **A5** v2 的 payload 尾部零截断由 `mavlink` crate 在 `read_any_message`
//!   内部按 msgid 补齐，本 crate 不做任何手写 payload 解析。

pub mod counters;
pub mod heartbeat;
pub mod session;
pub mod signing;
pub mod streams;

pub use counters::Counters;
pub use session::{Incoming, MavSession, SessionConfig};
pub use signing::{SigningCounters, SigningOptions, SigningStats};

/// GCS 自身使用的 MAVLink 标识。
///
/// 255 / 190 是 Mission Planner 与 QGC 共同使用的约定（`MAV_COMP_ID_MISSIONPLANNER`），
/// 飞控端不会因为我们用这个组合而产生歧义。
pub const GCS_SYSID: u8 = 255;
pub const GCS_COMPID: u8 = 190;
/// `MAV_TYPE_GCS`
pub const GCS_MAV_TYPE: u8 = 6;

/// 重新导出底层 crate，方便上层只依赖 `mav-core` 就能拿到方言类型
/// （`mavlink::ardupilotmega::*`），避免版本漂移。
pub use mavlink;
pub use mavlink::MavlinkVersion;
pub use mavlink::dialects::all::MavMessage;

/// 一条收到的消息（带来源头与协议版本）。
#[derive(Debug, Clone)]
pub struct Frame {
    pub header: mavlink::MavHeader,
    pub msg: MavMessage,
    pub version: MavlinkVersion,
}

/// 版本 ↔ u8 便于放进 AtomicU8。
pub(crate) fn version_to_u8(v: MavlinkVersion) -> u8 {
    match v {
        MavlinkVersion::V1 => 1,
        MavlinkVersion::V2 => 2,
    }
}

pub(crate) fn version_from_u8(v: u8) -> MavlinkVersion {
    if v == 1 {
        MavlinkVersion::V1
    } else {
        MavlinkVersion::V2
    }
}

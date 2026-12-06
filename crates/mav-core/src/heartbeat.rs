//! 心跳任务（PITFALLS A2：必须是 1 Hz，不能"优化"掉）。
//!
//! 飞控靠 HEARTBEAT 判断地面站是否在线；低于 1 Hz 会触发 GCS 失联告警，
//! 部分机型还会据此触发失控保护逻辑。因此这个任务只做一件事：
//! 每秒无条件发一个 HEARTBEAT，不检查数据是否变化。

use std::time::Duration;

use tokio::sync::mpsc;
use tracing::trace;

use crate::MavMessage;
use crate::mavlink::dialects::ardupilotmega::*;

pub fn heartbeat_message(custom_mode: u32) -> MavMessage {
    MavMessage::HEARTBEAT(HEARTBEAT_DATA {
        custom_mode,
        // MAV_TYPE_GCS = 6：我们是地面站，不是自驾仪。
        mavtype: MavType::MAV_TYPE_GCS,
        // MAV_AUTOPILOT_INVALID = 8
        autopilot: MavAutopilot::MAV_AUTOPILOT_INVALID,
        // 未 armed，无自定义模式位
        base_mode: MavModeFlag::empty(),
        system_status: MavState::MAV_STATE_ACTIVE,
        // MAVLink 协议版本号字段，GCS 固定填 3（v2.0 协议里的历史遗留值）
        mavlink_version: 3,
    })
}

pub async fn run(tx: mpsc::Sender<MavMessage>, period: Duration) {
    let mut ticker = tokio::time::interval(period);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        ticker.tick().await;
        trace!("heartbeat");
        if tx.send(heartbeat_message(0)).await.is_err() {
            return;
        }
    }
}

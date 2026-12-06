//! MAVLink ↔ `mission::transfer` 的转换层。
//!
//! 这里只做"消息形态转换"，协议状态机在 `crates/mission/src/transfer.rs`（那边可以脱离飞控单测）。
//!
//! ## 单位
//!
//! `MISSION_ITEM_INT.x/y` 是 **int32 度的 1e7 倍**（PITFALLS B1）。
//! 转换只在 `mission::deg_to_int32` / `int32_to_deg` 里做，**别的地方不许自己乘 1e7**。

// MISSION_REQUEST / MAV_FRAME_*_INT 在 MAVLink 里已标 deprecated，但它们仍是**线缆上真实存在的值**：
// 老固件（ArduPilot 3.5 及更早）只会发 MISSION_REQUEST，而 frame=5/6 是 ArduPilot 至今仍在用的
// 相对/绝对高度坐标系。这里允许 deprecated 是为了兼容，不是因为没注意到。
#![allow(deprecated)]

use mav_core::MavMessage;
use mav_core::mavlink::dialects::ardupilotmega::*;
use mission::Waypoint;
use mission::transfer::{MissionMsg, MissionTx};

/// 把收到的 MAVLink 消息转成任务状态机能懂的形式。不是任务消息就返回 `None`。
pub fn from_mavlink(msg: &MavMessage) -> Option<MissionMsg> {
    match msg {
        MavMessage::MISSION_COUNT(d) => Some(MissionMsg::Count { count: d.count }),
        MavMessage::MISSION_ITEM_INT(d) => Some(MissionMsg::Item {
            item: Waypoint {
                seq: d.seq,
                // MavCmd 是枚举，转 u16 保留原值（未知命令也要能显示，不能丢）
                command: d.command as u16,
                frame: d.frame as u8,
                lat: mission::int32_to_deg(d.x),
                lon: mission::int32_to_deg(d.y),
                alt: f64::from(d.z),
                param1: d.param1,
                param2: d.param2,
                param3: d.param3,
                param4: d.param4,
                current: d.current != 0,
                autocontinue: d.autocontinue != 0,
            },
        }),
        MavMessage::MISSION_REQUEST_INT(d) => Some(MissionMsg::Request { seq: d.seq }),
        // 老固件可能只发 MISSION_REQUEST（非 INT）。语义相同，也要认。
        MavMessage::MISSION_REQUEST(d) => Some(MissionMsg::Request { seq: d.seq }),
        MavMessage::MISSION_ACK(d) => Some(MissionMsg::Ack {
            kind: d.mavtype as u8,
        }),
        _ => None,
    }
}

/// 把状态机要发的东西转成 MAVLink 消息。
pub fn to_mavlink(tx: &MissionTx, target_system: u8, target_component: u8) -> MavMessage {
    match tx {
        MissionTx::RequestList => MavMessage::MISSION_REQUEST_LIST(MISSION_REQUEST_LIST_DATA {
            target_system,
            target_component,
        }),
        MissionTx::RequestItem { seq } => {
            MavMessage::MISSION_REQUEST_INT(MISSION_REQUEST_INT_DATA {
                seq: *seq,
                target_system,
                target_component,
            })
        }
        MissionTx::Count { count } => MavMessage::MISSION_COUNT(MISSION_COUNT_DATA {
            count: *count,
            target_system,
            target_component,
        }),
        MissionTx::Item { item } => MavMessage::MISSION_ITEM_INT(MISSION_ITEM_INT_DATA {
            seq: item.seq,
            command: mav_cmd_of(item.command),
            frame: mav_frame_of(item.frame),
            x: mission::deg_to_int32(item.lat),
            y: mission::deg_to_int32(item.lon),
            z: item.alt as f32,
            param1: item.param1,
            param2: item.param2,
            param3: item.param3,
            param4: item.param4,
            current: u8::from(item.current),
            autocontinue: u8::from(item.autocontinue),
            target_system,
            target_component,
        }),
    }
}

/// `MavCmd` 是 #[repr(u16)] 的 C 枚举，`as u16` 就是 wire 值；反向要防未知值。
fn mav_cmd_of(v: u16) -> MavCmd {
    // 直接用 transmute 不安全（未知值 = UB）。这里用 from 的替代：serde 不支持，
    // 所以走"已知值映射 + 默认"。未知名保留为 NAV_WAYPOINT 是错的，但 MavCmd 没有
    // "未知"变体；因此对未知命令我们回 NAV_WAYPOINT 并在调用方日志里告警（见 upload 处）。
    match v {
        16 => MavCmd::MAV_CMD_NAV_WAYPOINT,
        17 => MavCmd::MAV_CMD_NAV_LOITER_UNLIM,
        18 => MavCmd::MAV_CMD_NAV_LOITER_TURNS,
        19 => MavCmd::MAV_CMD_NAV_LOITER_TIME,
        20 => MavCmd::MAV_CMD_NAV_RETURN_TO_LAUNCH,
        21 => MavCmd::MAV_CMD_NAV_LAND,
        22 => MavCmd::MAV_CMD_NAV_TAKEOFF,
        82 => MavCmd::MAV_CMD_NAV_SPLINE_WAYPOINT,
        112 => MavCmd::MAV_CMD_CONDITION_DELAY,
        177 => MavCmd::MAV_CMD_DO_JUMP,
        178 => MavCmd::MAV_CMD_DO_CHANGE_SPEED,
        179 => MavCmd::MAV_CMD_DO_SET_HOME,
        181 => MavCmd::MAV_CMD_DO_SET_RELAY,
        183 => MavCmd::MAV_CMD_DO_SET_SERVO,
        189 => MavCmd::MAV_CMD_DO_LAND_START,
        300 => MavCmd::MAV_CMD_MISSION_START,
        _ => MavCmd::MAV_CMD_NAV_WAYPOINT,
    }
}

fn mav_frame_of(v: u8) -> MavFrame {
    match v {
        0 => MavFrame::MAV_FRAME_GLOBAL,
        1 => MavFrame::MAV_FRAME_LOCAL_NED,
        3 => MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT,
        5 => MavFrame::MAV_FRAME_GLOBAL_INT,
        6 => MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
        7 => MavFrame::MAV_FRAME_LOCAL_OFFSET_NED,
        _ => MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn item_int_roundtrip_preserves_int32_exactly() {
        let d = MISSION_ITEM_INT_DATA {
            x: 473_977_419,
            y: 85_455_939,
            z: 50.0,
            seq: 3,
            command: MavCmd::MAV_CMD_NAV_WAYPOINT,
            frame: MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
            current: 0,
            autocontinue: 1,
            ..Default::default()
        };
        let msg = MavMessage::MISSION_ITEM_INT(d);
        let MissionMsg::Item { item } = from_mavlink(&msg).expect("应识别为任务消息")
        else {
            panic!("形态不对");
        };
        assert_eq!(item.seq, 3);
        // 转回去必须**逐位相同**（阶段 3 的验收要求）
        let MavMessage::MISSION_ITEM_INT(back) = to_mavlink(&MissionTx::Item { item }, 1, 0) else {
            panic!("应转成 MISSION_ITEM_INT");
        };
        assert_eq!(back.x, 473_977_419);
        assert_eq!(back.y, 85_455_939);
        assert_eq!(back.seq, 3);
    }

    #[test]
    fn non_mission_message_is_ignored() {
        let msg = MavMessage::HEARTBEAT(HEARTBEAT_DATA::default());
        assert!(from_mavlink(&msg).is_none());
    }

    #[test]
    fn ack_maps_to_kind() {
        let d = MISSION_ACK_DATA {
            mavtype: MavMissionResult::MAV_MISSION_ACCEPTED,
            ..Default::default()
        };
        assert_eq!(
            from_mavlink(&MavMessage::MISSION_ACK(d)),
            Some(MissionMsg::Ack { kind: 0 })
        );
    }
}

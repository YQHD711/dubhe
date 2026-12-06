//! 请求飞控的数据流频率。
//!
//! ArduPilot 4.x 起推荐 `SET_MESSAGE_INTERVAL`（按 msgid 逐个设频率），
//! `REQUEST_DATA_STREAM` 是给老固件的兼容路径。
//!
//! **频率不是随意定的**：ATTITUDE 50 Hz 是姿态环需要的最小值，再高对地面站
//! 没有新增信息，只会打满数传带宽。改这里之前先算带宽。
//!
//! 注意：rust-mavlink 把 `SET_MESSAGE_INTERVAL` 这条消息生成成了
//! `MavMessage::MESSAGE_INTERVAL`（因为同名 MAV_CMD 常量占了名字），
//! 数据体是 `MESSAGE_INTERVAL_DATA { interval_us, message_id }`。

use crate::MavMessage;
use crate::mavlink::dialects::ardupilotmega::*;

/// `(msgid, 期望频率 Hz)`；msgid 是 MAVLink common 方言的编号。
pub const STREAM_RATES: &[(u32, f32)] = &[
    (30, 50.0), // ATTITUDE
    (74, 10.0), // VFR_HUD
    (24, 5.0),  // GPS_RAW_INT
    (1, 2.0),   // SYS_STATUS
    (33, 10.0), // GLOBAL_POSITION_INT
    (0, 1.0),   // HEARTBEAT（飞控自己的心跳，不需要高频）
];

pub fn stream_requests() -> Vec<MavMessage> {
    STREAM_RATES
        .iter()
        .map(|&(msgid, hz)| {
            let interval_us = if hz <= 0.0 {
                -1
            } else {
                (1_000_000.0 / hz) as i32
            };
            MavMessage::MESSAGE_INTERVAL(MESSAGE_INTERVAL_DATA {
                interval_us,
                message_id: msgid as u16,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_count_matches_table() {
        assert_eq!(stream_requests().len(), STREAM_RATES.len());
    }

    #[test]
    fn intervals_are_microseconds() {
        // 50 Hz -> 20000 us
        let first = stream_requests().into_iter().next().unwrap();
        match first {
            MavMessage::MESSAGE_INTERVAL(d) => {
                assert_eq!(d.message_id, 30);
                assert_eq!(d.interval_us, 20_000);
            }
            other => panic!("unexpected {other:?}"),
        }
    }
}

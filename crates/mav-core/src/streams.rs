//! 请求飞控的数据流频率。
//!
//! ## 为什么是 COMMAND_LONG 而不是 MESSAGE_INTERVAL 消息
//!
//! MAVLink 有两条名字很像的东西：
//!
//! | | id | 形态 | ArduPilot 是否处理 |
//! |---|---|---|---|
//! | `SET_MESSAGE_INTERVAL` 消息 | 244 | 一条独立消息 | **不处理**（源码里没有 `MAVLINK_MSG_ID_SET_MESSAGE_INTERVAL` 分支） |
//! | `MAV_CMD_SET_MESSAGE_INTERVAL` 命令 | 511 | `COMMAND_LONG`/`COMMAND_INT` 的 `command` 字段 | 处理，见 `GCS_Common.cpp: handle_command_set_message_interval` |
//!
//! 实测：只发消息 244 时，ArduPilot SITL 只回它自己的 1 Hz 心跳，ATTITUDE 一条都不发。
//! 改成命令 511 后流率立即生效。这是"按源码发现规格"而不是"按文档猜"的一次具体收获。
//!
//! 另外 ArduPilot 的 `cap_message_interval()` 会限制最高频率，超过上限会被夹紧，
//! 所以这里请求 50 Hz 实际可能拿到 40 Hz 左右，属正常。

use crate::MavMessage;
use crate::mavlink::dialects::ardupilotmega::*;

/// `(msgid, 期望频率 Hz)`；msgid 是 MAVLink common 方言的编号。
///
/// 频率不是随意定的：ATTITUDE 50 Hz 是姿态环需要的最小值，再高对地面站没有
/// 新增信息，只会打满数传带宽。
pub const STREAM_RATES: &[(u32, f32)] = &[
    (30, 50.0), // ATTITUDE
    (74, 10.0), // VFR_HUD
    (24, 5.0),  // GPS_RAW_INT
    (1, 2.0),   // SYS_STATUS
    (33, 10.0), // GLOBAL_POSITION_INT
    (0, 1.0),   // HEARTBEAT（飞控自己的心跳，不需要高频）
    //
    // ---- 以下七条是「状态总览」要显示的、原来**从来没请求过**的 ----
    //
    // 症状：EKF 那列全 `—`、振动 X/Y/Z 全 `—`、电池电流/温度/单节全 `—`、
    // 导航的离 home / 离航点 / 航点序号、环境的 RSSI / 温度 / 气压全 `—`。
    // 而 `telemetry` crate 其实**早就写好了这些消息的解码**（VIBRATION /
    // SCALED_PRESSURE / BATTERY_STATUS / EKF_STATUS_REPORT 都有），
    // 只是流表里没请求 —— 飞控根本不知道我们要这些，一条都不发。
    //
    // 频率按「面板一眼看得出变化」给，不是按「能有多高频」：这些量都是秒级的。
    (193, 2.0), // EKF_STATUS_REPORT  估计器收敛状态（EKF 那列）
    (241, 2.0), // VIBRATION          三轴振动（振动那列）
    (147, 1.0), // BATTERY_STATUS     电流/温度/单节电压/已耗容量
    (29, 1.0),  // SCALED_PRESSURE    气压 + 温度（环境那列）
    (65, 2.0),  // RC_CHANNELS        遥控 RSSI
    (42, 1.0),  // MISSION_CURRENT    航点序号
    (62, 2.0),  // NAV_CONTROLLER_OUTPUT 离下一个航点还有多远
    (242, 1.0), // HOME_POSITION      home 坐标（离 home 距离要它）
];

///
/// 消息编号 → MAVLink 消息名。
///
/// **为什么要这张表**：`STREAM_RATES` 只存 msgid，而界面要显示「ATTITUDE 50 Hz」
/// 而不是「30 50 Hz」。前端拿不到 mavlink crate 的编号表，只能后端给。
///
/// 只列 `STREAM_RATES` 里那几个——多列会变成一份需要维护的重复数据，
/// 而这张表唯一的用途就是翻译我们自己请求的那几条。
pub fn msg_name(id: u32) -> &'static str {
    match id {
        0 => "HEARTBEAT",
        1 => "SYS_STATUS",
        24 => "GPS_RAW_INT",
        30 => "ATTITUDE",
        33 => "GLOBAL_POSITION_INT",
        74 => "VFR_HUD",
        193 => "EKF_STATUS_REPORT",
        241 => "VIBRATION",
        147 => "BATTERY_STATUS",
        29 => "SCALED_PRESSURE",
        65 => "RC_CHANNELS",
        42 => "MISSION_CURRENT",
        62 => "NAV_CONTROLLER_OUTPUT",
        242 => "HOME_POSITION",
        _ => "MSG",
    }
}

///
/// 一行「请求的数据流」：编号 + 名字 + 期望频率。
///
/// 供 frontend 显示「目标 vs 实际」（`proto/streams.md`）。
pub fn stream_table() -> Vec<(u32, &'static str, f32)> {
    STREAM_RATES
        .iter()
        .map(|&(id, hz)| (id, msg_name(id), hz))
        .collect()
}

/// 生成"请求数据流"的命令列表。
///
/// `target_system` 必须是飞控的 sysid（从它的 HEARTBEAT 里读到的），
/// `target_component` 用 0 表示"所有组件"。
pub fn stream_request_commands(target_system: u8, target_component: u8) -> Vec<MavMessage> {
    STREAM_RATES
        .iter()
        .map(|&(msgid, hz)| {
            let interval_us = if hz <= 0.0 { -1.0 } else { 1_000_000.0 / hz };
            MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                param1: msgid as f32,
                param2: interval_us,
                param3: 0.0,
                param4: 0.0,
                param5: 0.0,
                param6: 0.0,
                param7: 0.0,
                command: MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL,
                target_system,
                target_component,
                confirmation: 0,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_count_matches_table() {
        assert_eq!(stream_request_commands(1, 0).len(), STREAM_RATES.len());
    }

    #[test]
    fn interval_is_microseconds_in_param2() {
        let first = stream_request_commands(1, 0).into_iter().next().unwrap();
        match first {
            MavMessage::COMMAND_LONG(d) => {
                assert_eq!(d.command, MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL);
                assert!((d.param1 - 30.0).abs() < 1e-6, "param1 是 msgid");
                assert!(
                    (d.param2 - 20_000.0).abs() < 1e-3,
                    "param2 是 interval_us（50Hz→20000us）"
                );
                assert_eq!(d.target_system, 1);
                assert_eq!(d.target_component, 0);
            }
            other => panic!("unexpected {other:?}"),
        }
    }
}

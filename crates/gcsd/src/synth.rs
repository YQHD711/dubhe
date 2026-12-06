//! 合成遥测源 —— **测试夹具，不是 SITL**。
//!
//! 存在的理由（docs/REVIEW.md 1.4 / 新任务 T0-013）：团队里不是每台机器都装了
//! SITL，前端与协议调试不能因此停摆。这里只造几条最常见的消息，**不模拟任何
//! 飞控行为**（不响应参数、不做失效保护、不接受命令），所以它永远不能拿来
//! 验证飞控逻辑，只能验证"链路 → 帧 → 渲染"这一段。
//!
//! 数据全部由时间决定，因此同一时刻两次运行结果一致（可复现）。

use std::f32::consts::PI;
use std::sync::Arc;
use std::time::Duration;

use mav_core::MavMessage;
use mav_core::mavlink::dialects::ardupilotmega::*;
use server::hub::Hub;
use tracing::info;

pub async fn run(hub: Arc<Hub>) {
    info!("使用合成源（测试夹具）：姿态/位置/电池为生成值，非真实数据");
    let start = std::time::Instant::now();
    let mut tick = tokio::time::interval(Duration::from_millis(20)); // 50 Hz
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut n: u64 = 0;
    loop {
        tick.tick().await;
        n += 1;
        let t = start.elapsed().as_secs_f32();
        let boot_ms = (t * 1000.0) as u32;

        // 姿态：横滚 ±25°、俯仰 ±10°、航向匀速旋转
        let roll = (t * 0.8).sin() * 25.0_f32.to_radians();
        let pitch = (t * 0.45).sin() * 10.0_f32.to_radians();
        let yaw = (t * 0.15) % (2.0 * PI);

        hub.update(&MavMessage::ATTITUDE(ATTITUDE_DATA {
            time_boot_ms: boot_ms,
            roll,
            pitch,
            yaw,
            rollspeed: (t * 0.8).cos() * 0.35,
            pitchspeed: (t * 0.45).cos() * 0.08,
            yawspeed: 0.15,
        }))
        .await;

        // 20 Hz：位置/速度（相对高度缓慢升降）
        if n % 5 == 0 {
            let alt_rel = 30.0 + (t * 0.2).sin() * 10.0;
            hub.update(&MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
                time_boot_ms: boot_ms,
                // 47.3977419°, 8.5455939° —— ArduPilot SITL 默认位置附近
                lat: 473_977_419,
                lon: 85_455_939,
                alt: 488_000, // 488 m MSL (mm)
                relative_alt: (alt_rel * 1000.0) as i32,
                vx: ((t * 0.3).cos() * 300.0) as i16,
                vy: ((t * 0.3).sin() * 300.0) as i16,
                vz: ((t * 0.2).cos() * 100.0) as i16,
                hdg: ((yaw.to_degrees().rem_euclid(360.0)) * 100.0) as u16,
            }))
            .await;

            hub.update(&MavMessage::VFR_HUD(VFR_HUD_DATA {
                airspeed: 15.0 + (t * 0.4).sin() * 3.0,
                groundspeed: 14.0 + (t * 0.4).sin() * 3.0,
                alt: 488.0 + (t * 0.2).sin() * 10.0,
                climb: (t * 0.2).cos() * 2.0,
                heading: yaw.to_degrees().rem_euclid(360.0) as i16,
                throttle: (50.0 + (t * 0.5).sin() * 20.0) as u16,
            }))
            .await;
        }

        // 1 Hz：心跳 + 电池 + GPS + 本地计算字段
        if n % 50 == 0 {
            hub.update(&MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                custom_mode: 0, // STABILIZE
                mavtype: MavType::MAV_TYPE_QUADROTOR,
                autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
                base_mode: MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED,
                system_status: MavState::MAV_STATE_STANDBY,
                mavlink_version: 3,
            }))
            .await;

            // 电池电压缓慢下降，模拟放电曲线（4S 锂电 16.8V → 14.4V）
            let v = 16.8 - (t / 600.0).min(1.0) * 2.4;
            hub.update(&MavMessage::SYS_STATUS(SYS_STATUS_DATA {
                voltage_battery: (v * 1000.0) as u16,
                current_battery: (1230.0 + (t * 0.3).sin() * 200.0) as i16, // 12.3 A
                battery_remaining: (100.0 - (t / 6.0).min(100.0)).max(0.0) as i8,
                load: 210,
                ..Default::default()
            }))
            .await;

            // 本地计算字段：合成源也是"刚刚收到心跳/姿态"，所以年龄是 0.02s 量级
            hub.set_fields(|st| {
                st.set(40, 0.02); // heartbeat_age
                st.set(42, 0.02); // attitude_age
                st.set(41, 100.0); // link_quality（合成源永远满格）
            })
            .await;

            hub.update(&MavMessage::GPS_RAW_INT(GPS_RAW_INT_DATA {
                time_usec: (t * 1e6) as u64,
                lat: 473_977_419,
                lon: 85_455_939,
                alt: 488_000,
                eph: 90,  // 0.9 m
                epv: 150, // 1.5 m
                vel: 1400,
                cog: 18000,
                fix_type: GpsFixType::GPS_FIX_TYPE_3D_FIX,
                satellites_visible: 14,
            }))
            .await;
        }
    }
}

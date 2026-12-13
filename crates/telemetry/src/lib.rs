//! telemetry —— 把 MAVLink 消息聚合成一个定长数值快照。
//!
//! 设计要点：
//!
//! * 快照是 `[f32; 64]` 定长数组：渲染层直接按下标读，不产生对象（PITFALLS F2）。
//! * 每个字段有一个 `valid` 位与一个 `dirty` 位；只有 dirty 的字段会进数据帧。
//! * 所有单位转换集中在这里，且**每条都写明来源消息的原始单位**（PITFALLS B2）。

pub mod fields;

pub use fields::{FIELDS, FieldDef, MAX_FIELD_ID};

use mav_core::MavMessage;
use mav_core::mavlink::dialects::ardupilotmega::*;

pub const SLOTS: usize = MAX_FIELD_ID + 1;

/// 两点间的水平距离（米）。
///
/// 用 haversine 而不是等距圆柱投影：参数范围就是几百米到几公里，
/// 但真机上偶尔会有「飞出去 20 km」的场面，投影误差在那里会变成几百米的偏差。
fn haversine_m(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    const R: f64 = 6_371_000.0;
    let (p1, p2) = (lat1.to_radians(), lat2.to_radians());
    let dp = (lat2 - lat1).to_radians();
    let dl = (lon2 - lon1).to_radians();
    let a = (dp * 0.5).sin().powi(2) + p1.cos() * p2.cos() * (dl * 0.5).sin().powi(2);
    2.0 * R * a.sqrt().asin()
}

#[derive(Debug, Clone)]
pub struct Aggregator {
    values: [f32; SLOTS],
    // **必须是 u128**：字段编号已经到 71，u64 只到 63，`1u64 << 71` 会直接 panic。
    valid: u128,
    dirty: u128,
    ///
    /// `HOME_POSITION` 给的家坐标（度）。
    ///
    /// **不在 64 个字段里**：它是「算离 home 多远」的中间量，界面要的是距离（字段 53/54）
    /// 而不是家的经纬度。存下来是因为 GLOBAL_POSITION_INT 与 HOME_POSITION 是两条
    /// 不同频率的消息，算术只能在两者都到过之后做。
    home: Option<(f64, f64, f32)>,
}

impl Default for Aggregator {
    fn default() -> Self {
        Self::new()
    }
}

impl Aggregator {
    pub fn new() -> Self {
        Self {
            values: [0.0; SLOTS],
            valid: 0,
            dirty: 0,
            home: None,
        }
    }

    #[inline]
    pub fn value(&self, id: u16) -> f32 {
        self.values[id as usize]
    }

    #[inline]
    pub fn is_valid(&self, id: u16) -> bool {
        self.valid & (1u128 << id) != 0
    }

    /// 写入一个字段；值未变化时不置 dirty（这是"只推变化字段"的基石）。
    #[inline]
    pub fn set(&mut self, id: u16, v: f32) {
        let i = id as usize;
        if i >= SLOTS {
            return;
        }
        let bit = 1u128 << id;
        if self.valid & bit == 0 || self.values[i] != v {
            self.values[i] = v;
            self.dirty |= bit;
            self.valid |= bit;
        }
    }

    /// 把所有**曾经有效**的字段标脏，让下一次推送变成一帧全量。
    ///
    /// 什么时候需要：**时间轴 seek 之后**。正常推送只发变化的字段，因为前端手里有旧值；
    /// 但跳到另一个时刻时，前端手里的"旧值"来自完全不同的时间点，
    /// 未变化的字段不会被重新确认，画面就停在原地（实测：seek 后只推 11 个字段）。
    pub fn mark_all_dirty(&mut self) {
        self.dirty |= self.valid;
    }

    pub fn take_dirty(&mut self) -> u128 {
        let d = self.dirty;
        self.dirty = 0;
        d
    }

    pub fn dirty(&self) -> u128 {
        self.dirty
    }

    /// 全部有效字段（用于给新客户端发快照）。
    pub fn all_valid(&self) -> u128 {
        self.valid
    }

    /// 消费一条消息，更新所有相关字段。返回是否有字段变化。
    pub fn on_message(&mut self, msg: &MavMessage) -> bool {
        match msg {
            // ATTITUDE：roll/pitch/yaw 已是弧度，直接存（PITFALLS B4）
            MavMessage::ATTITUDE(d) => {
                self.set(1, d.roll);
                self.set(2, d.pitch);
                self.set(3, d.yaw);
                self.set(4, d.rollspeed);
                self.set(5, d.pitchspeed);
                self.set(6, d.yawspeed);
            }
            // GLOBAL_POSITION_INT：lat/lon 是 deg×1e7；alt/relative_alt 是毫米；v 是 cm/s；hdg 是 cdeg
            MavMessage::GLOBAL_POSITION_INT(d) => {
                self.set(7, d.lat as f32 * 1e-7);
                self.set(8, d.lon as f32 * 1e-7);
                self.set(9, d.alt as f32 * 1e-3);
                self.set(10, d.relative_alt as f32 * 1e-3);
                self.set(11, f32::from(d.vx) * 0.01);
                self.set(12, f32::from(d.vy) * 0.01);
                self.set(13, f32::from(d.vz) * 0.01);
                // hdg = UINT16_MAX 表示未知，别当成 655.35°
                if d.hdg != u16::MAX {
                    self.set(14, f32::from(d.hdg) * 0.01);
                }
                // 离 home 的水平距离与高度差：两条消息频率不同（GLOBAL_POSITION_INT 10 Hz、
                // HOME_POSITION 1 Hz），家坐标没到之前不写 —— 写 0 会让人以为「就在 home 上」。
                if let Some((hlat, hlon, halt)) = self.home {
                    let lat = f64::from(d.lat) * 1e-7;
                    let lon = f64::from(d.lon) * 1e-7;
                    self.set(53, haversine_m(lat, lon, hlat, hlon) as f32);
                    self.set(54, d.alt as f32 * 1e-3 - halt);
                }
            }
            // VFR_HUD：airspeed/groundspeed/alt/climb 是 m/s 与 m；heading 是度；throttle 是 0..100
            MavMessage::VFR_HUD(d) => {
                self.set(15, d.groundspeed);
                self.set(16, d.airspeed);
                self.set(17, f32::from(d.throttle));
                self.set(18, d.climb);
                self.set(19, f32::from(d.heading));
                self.set(20, d.alt);
            }
            // SYS_STATUS：voltage_battery 是 mV，current_battery 是 cA（-1 = 未知），
            // load 是 d%（千分比），battery_remaining 是 %（-1 = 未知）
            MavMessage::SYS_STATUS(d) => {
                if d.voltage_battery != u16::MAX {
                    self.set(21, f32::from(d.voltage_battery) * 1e-3);
                }
                if d.current_battery != -1 {
                    self.set(22, f32::from(d.current_battery) * 0.01);
                }
                if d.battery_remaining != -1 {
                    self.set(23, f32::from(d.battery_remaining));
                }
                // load 是 CPU 占用（千分比）：0.1 → %
                self.set(24, f32::from(d.load) * 0.1);
                // 传感器健康位：按「有多少个必需传感器报健康」折算成百分比更直观，
                // 但保留原始位掩码更有诊断价值（哪一位对应什么在界面上解释）。
                let present = d.onboard_control_sensors_present.bits();
                let health = d.onboard_control_sensors_health.bits();
                self.set(65, health as f32);
                self.set(71, present as f32);
                self.set(72, d.onboard_control_sensors_enabled.bits() as f32);
                // 丢包率：drop_rate_comm 是 c%（0.01% 为单位）
                self.set(66, f32::from(d.drop_rate_comm) * 0.01);
                self.set(67, f32::from(d.errors_count1));
                self.set(68, f32::from(d.errors_count2));
                self.set(69, f32::from(d.errors_count3));
                self.set(70, f32::from(d.errors_count4));
                // 供电轨电压（5V 等）：有的飞控不上报，-1/0 时忽略
                if d.voltage_battery == u16::MAX {
                    // 交给 BATTERY_STATUS 补
                }
            }
            // GPS_RAW_INT：lat/lon deg×1e7；alt 毫米；eph/epv 是 cm；vel 是 cm/s；cog 是 cdeg
            MavMessage::GPS_RAW_INT(d) => {
                // fix_type 是枚举：0=NO_GPS 1=NO_FIX 2=2D 3=3D 4=DGPS 5=RTK_FLOAT 6=RTK_FIXED
                self.set(27, f32::from(d.fix_type as u8));
                self.set(28, f32::from(d.satellites_visible));
                let unknown = u16::MAX;
                if d.eph != unknown {
                    self.set(29, f32::from(d.eph) * 0.01);
                }
                if d.epv != unknown {
                    self.set(30, f32::from(d.epv) * 0.01);
                }
                self.set(31, d.lat as f32 * 1e-7);
                self.set(32, d.lon as f32 * 1e-7);
                self.set(33, d.alt as f32 * 1e-3);
                if d.vel != unknown {
                    self.set(34, f32::from(d.vel) * 0.01);
                }
                if d.cog != unknown {
                    self.set(35, f32::from(d.cog) * 0.01);
                }
            }
            // HEARTBEAT：base_mode 的 bit7 是 SAFETY_ARMED；custom_mode 是飞行模式编号
            MavMessage::HEARTBEAT(d) => {
                let armed = d
                    .base_mode
                    .contains(MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED);
                self.set(36, if armed { 1.0 } else { 0.0 });
                self.set(37, d.custom_mode as f32);
                self.set(38, d.system_status as u8 as f32);
                self.set(39, d.autopilot as u8 as f32);
            }
            // ---- 飞控内部状态 ----
            //
            // 下面这几条以前**只定义了字段、从来没写过值**（字段表里 45~60 全空），
            // 所以面板上振动/温度/EKF/RSSI 永远是「—」。这不是显示问题，是没解析。

            // VIBRATION(241)：三轴振动（m/s²）。ArduPilot 建议 >30 就要减振。
            MavMessage::VIBRATION(d) => {
                self.set(49, d.vibration_x);
                self.set(50, d.vibration_y);
                self.set(51, d.vibration_z);
            }
            // SCALED_PRESSURE(29)：气压（hPa）+ 温度（cdegC）
            MavMessage::SCALED_PRESSURE(d) => {
                // 40/41 是 heartbeat_age / link_quality —— 一开始写错成这两个，
                // 结果界面上「心跳 965.99 s、链路质量 401%」（那其实是气压和气压高度）。
                self.set(44, d.press_abs);
                // 气压高度用国际标准大气估算：44330 * (1 - (p/p0)^(1/5.255))
                // p0 = 1013.25 hPa。这不是飞控的 EKF 高度，只是「气压计读到多少」的换算。
                if d.press_abs > 0.0 {
                    let ratio = (d.press_abs / 1013.25).clamp(0.01, 1.2);
                    self.set(45, 44330.0 * (1.0 - ratio.powf(1.0 / 5.255)));
                }
                self.set(46, f32::from(d.temperature) * 0.01);
            }
            // BATTERY_STATUS(147)：PX4 的电池细节主要走这条（SYS_STATUS 只给个总电压）
            // temperature 是 cdegC，-1 = 未知；cell 电压是 mV，u16::MAX = 空槽
            MavMessage::BATTERY_STATUS(d) => {
                // 三个哨兵都要排：-1（老 MAVLink 约定）、i16::MIN、i16::MAX。
                // PX4 实测用的是 **INT16_MAX**，只排 -1 的话界面上会出现「327.67 °C」。
                if d.temperature != i16::MIN && d.temperature != -1 && d.temperature != i16::MAX {
                    self.set(61, f32::from(d.temperature) * 0.01);
                }
                let cells: Vec<f32> = d
                    .voltages
                    .iter()
                    .filter(|v| **v != u16::MAX && **v != 0)
                    .map(|v| f32::from(*v) * 1e-3)
                    .collect();
                if let Some(max) = cells.iter().cloned().reduce(f32::max) {
                    self.set(62, max);
                }
                if let Some(min) = cells.iter().cloned().reduce(f32::min) {
                    self.set(63, min);
                }
                if d.current_consumed != -1 {
                    self.set(64, d.current_consumed as f32);
                }
                // 电池总电压也从这里补一份：SYS_STATUS 在 PX4 上常常是 0xFFFF
                if !cells.is_empty() {
                    let sum: f32 = cells.iter().sum();
                    self.set(21, sum);
                }
            }
            // EKF_STATUS_REPORT(193)：估计器收敛状态。
            //
            // 比 SYS_STATUS 的健康位有用得多：PX4 的健康位是另一套语义（实测与 present
            // 完全不相交），而 EKF 的 flags 直接回答「姿态/速度/位置现在能不能信」。
            // MAV_EKF_STATUS_FLAG：ATTITUDE=1 VELOCITY_HORIZ=2 VELOCITY_VERT=4
            //   POS_HORIZ_REL=8 POS_HORIZ_ABS=16 POS_VERT_ABS=32 POS_VERT_AGL=64
            //   CONST_POS_MODE=128 PRED_POS_HORIZ_REL=256 PRED_POS_HORIZ_ABS=512
            //   GPS_GLITCH=1024 ACCEL_ERROR=2048
            MavMessage::EKF_STATUS_REPORT(d) => {
                self.set(58, f32::from(d.flags.bits()));
                self.set(47, d.velocity_variance);
                self.set(48, d.pos_horiz_variance);
            }
            // RC_CHANNELS(65)：rssi 是 0..=100 的百分比；**255 = 飞控不知道**。
            // 当成 255% 显示过——那比不显示更糟。
            MavMessage::RC_CHANNELS(d) => {
                if d.rssi != u8::MAX {
                    self.set(52, f32::from(d.rssi));
                }
            }
            // NAV_CONTROLLER_OUTPUT(62)：wp_dist 是「到下一个航点的距离」（米）
            MavMessage::NAV_CONTROLLER_OUTPUT(d) => {
                self.set(55, f32::from(d.wp_dist));
            }
            // MISSION_CURRENT(42)：当前航点序号（1 基，0 = 没有任务）
            MavMessage::MISSION_CURRENT(d) => {
                self.set(56, f32::from(d.seq));
            }
            // HOME_POSITION(242)：家坐标。lat/lon 是 deg×1e7，alt 是毫米（MSL）。
            // 自己算「离 home 多远」：ArduPilot 没有直接给这个量的消息，
            // Mission Planner 也是拿两次坐标算的（见下面的 haversine）。
            MavMessage::HOME_POSITION(d) => {
                if d.latitude != 0 || d.longitude != 0 {
                    self.home = Some((
                        f64::from(d.latitude) * 1e-7,
                        f64::from(d.longitude) * 1e-7,
                        d.altitude as f32 * 1e-3,
                    ));
                }
            }
            // SYS_STATUS 的其余部分：传感器健康、通信丢包、错误计数
            // （on_message 里已经处理了电压/电流/剩余/load，这里补内部状态）
            _ => return self.dirty != 0,
        }
        self.dirty != 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn attitude(roll: f32) -> MavMessage {
        MavMessage::ATTITUDE(ATTITUDE_DATA {
            time_boot_ms: 1,
            roll,
            pitch: 0.1,
            yaw: 0.2,
            rollspeed: 0.0,
            pitchspeed: 0.0,
            yawspeed: 0.0,
        })
    }

    #[test]
    fn attitude_keeps_radians() {
        let mut a = Aggregator::new();
        // 30° = π/6 rad
        let thirty_deg = std::f32::consts::FRAC_PI_6;
        a.on_message(&attitude(thirty_deg));
        assert!((a.value(1) - thirty_deg).abs() < 1e-6);
        assert!(a.is_valid(1));
        assert!(a.is_valid(6));
    }

    #[test]
    fn dirty_only_on_change() {
        let mut a = Aggregator::new();
        a.on_message(&attitude(0.5));
        let d1 = a.take_dirty();
        assert!(d1 & (1 << 1) != 0);
        // 同值重复：不 dirty
        a.on_message(&attitude(0.5));
        assert_eq!(a.take_dirty(), 0);
        // 变值：dirty
        a.on_message(&attitude(0.6));
        assert!(a.take_dirty() & (1 << 1) != 0);
    }

    #[test]
    fn global_position_int_unit_conversion() {
        let mut a = Aggregator::new();
        a.on_message(&MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
            time_boot_ms: 0,
            lat: 473_977_419, // 47.3977419°
            lon: 85_539_000,  // 8.5539°
            alt: 500_000,     // 500 m in mm
            relative_alt: 120_000,
            vx: 100, // 1 m/s
            vy: -50,
            vz: 0,
            hdg: 9000, // 90°
        }));
        assert!((a.value(7) - 47.397_743).abs() < 1e-5);
        assert!((a.value(9) - 500.0).abs() < 1e-3);
        assert!((a.value(11) - 1.0).abs() < 1e-6);
        assert!((a.value(14) - 90.0).abs() < 1e-3);
    }

    #[test]
    fn sys_status_sentinels_not_written() {
        let mut a = Aggregator::new();
        a.on_message(&MavMessage::SYS_STATUS(SYS_STATUS_DATA {
            voltage_battery: 12_340, // 12.34 V
            current_battery: -1,     // 未知
            battery_remaining: -1,   // 未知
            load: 250,               // 25.0 %
            ..Default::default()
        }));
        assert!((a.value(21) - 12.34).abs() < 1e-3);
        assert!(!a.is_valid(22), "current=-1 是未知，不该写入");
        assert!(!a.is_valid(23));
        assert!((a.value(24) - 25.0).abs() < 1e-3);
    }

    #[test]
    fn heartbeat_armed_bit() {
        let mut a = Aggregator::new();
        a.on_message(&MavMessage::HEARTBEAT(HEARTBEAT_DATA {
            custom_mode: 3,
            mavtype: MavType::MAV_TYPE_QUADROTOR,
            autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
            base_mode: MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED,
            system_status: MavState::MAV_STATE_ACTIVE,
            mavlink_version: 3,
        }));
        assert_eq!(a.value(36), 1.0);
        assert_eq!(a.value(37), 3.0);
    }
}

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

#[derive(Debug, Clone)]
pub struct Aggregator {
    values: [f32; SLOTS],
    valid: u64,
    dirty: u64,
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
        }
    }

    #[inline]
    pub fn value(&self, id: u16) -> f32 {
        self.values[id as usize]
    }

    #[inline]
    pub fn is_valid(&self, id: u16) -> bool {
        self.valid & (1u64 << id) != 0
    }

    /// 写入一个字段；值未变化时不置 dirty（这是"只推变化字段"的基石）。
    #[inline]
    pub fn set(&mut self, id: u16, v: f32) {
        let i = id as usize;
        if i >= SLOTS {
            return;
        }
        let bit = 1u64 << id;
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

    pub fn take_dirty(&mut self) -> u64 {
        let d = self.dirty;
        self.dirty = 0;
        d
    }

    pub fn dirty(&self) -> u64 {
        self.dirty
    }

    /// 全部有效字段（用于给新客户端发快照）。
    pub fn all_valid(&self) -> u64 {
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
                self.set(24, f32::from(d.load) * 0.1);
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

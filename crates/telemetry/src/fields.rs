//! 字段字典。
//!
//! **铁律**（PITFALLS B2）：内部一律 SI 单位；原始消息的单位写在注释里，
//! 转换只在本 crate 内发生一次。
//!
//! 字段 id 是**外部契约**（proto/frames.md §3）：永不改语义、永不复用。

#[derive(Debug, Clone, Copy)]
pub struct FieldDef {
    pub id: u16,
    pub name: &'static str,
    /// 内部单位（不是原始消息单位）
    pub unit: &'static str,
}

pub const FIELDS: &[FieldDef] = &[
    FieldDef {
        id: 1,
        name: "roll",
        unit: "rad",
    },
    FieldDef {
        id: 2,
        name: "pitch",
        unit: "rad",
    },
    FieldDef {
        id: 3,
        name: "yaw",
        unit: "rad",
    },
    FieldDef {
        id: 4,
        name: "rollspeed",
        unit: "rad/s",
    },
    FieldDef {
        id: 5,
        name: "pitchspeed",
        unit: "rad/s",
    },
    FieldDef {
        id: 6,
        name: "yawspeed",
        unit: "rad/s",
    },
    FieldDef {
        id: 7,
        name: "lat",
        unit: "deg",
    },
    FieldDef {
        id: 8,
        name: "lon",
        unit: "deg",
    },
    FieldDef {
        id: 9,
        name: "alt_msl",
        unit: "m",
    },
    FieldDef {
        id: 10,
        name: "alt_rel",
        unit: "m",
    },
    FieldDef {
        id: 11,
        name: "vx",
        unit: "m/s",
    },
    FieldDef {
        id: 12,
        name: "vy",
        unit: "m/s",
    },
    FieldDef {
        id: 13,
        name: "vz",
        unit: "m/s",
    },
    FieldDef {
        id: 14,
        name: "hdg",
        unit: "deg",
    },
    FieldDef {
        id: 15,
        name: "groundspeed",
        unit: "m/s",
    },
    FieldDef {
        id: 16,
        name: "airspeed",
        unit: "m/s",
    },
    FieldDef {
        id: 17,
        name: "throttle",
        unit: "%",
    },
    FieldDef {
        id: 18,
        name: "climb",
        unit: "m/s",
    },
    FieldDef {
        id: 19,
        name: "heading",
        unit: "deg",
    },
    FieldDef {
        id: 20,
        name: "alt_vfr",
        unit: "m",
    },
    FieldDef {
        id: 21,
        name: "battery_voltage",
        unit: "V",
    },
    FieldDef {
        id: 22,
        name: "battery_current",
        unit: "A",
    },
    FieldDef {
        id: 23,
        name: "battery_remaining",
        unit: "%",
    },
    FieldDef {
        id: 24,
        name: "load",
        unit: "%",
    },
    FieldDef {
        id: 25,
        name: "voltage_2",
        unit: "V",
    },
    FieldDef {
        id: 26,
        name: "current_2",
        unit: "A",
    },
    FieldDef {
        id: 27,
        name: "gps_fix",
        unit: "-",
    },
    FieldDef {
        id: 28,
        name: "gps_sats",
        unit: "-",
    },
    FieldDef {
        id: 29,
        name: "gps_eph",
        unit: "m",
    },
    FieldDef {
        id: 30,
        name: "gps_epv",
        unit: "m",
    },
    FieldDef {
        id: 31,
        name: "gps_lat",
        unit: "deg",
    },
    FieldDef {
        id: 32,
        name: "gps_lon",
        unit: "deg",
    },
    FieldDef {
        id: 33,
        name: "gps_alt",
        unit: "m",
    },
    FieldDef {
        id: 34,
        name: "gps_vel",
        unit: "m/s",
    },
    FieldDef {
        id: 35,
        name: "gps_cog",
        unit: "deg",
    },
    FieldDef {
        id: 36,
        name: "armed",
        unit: "0/1",
    },
    FieldDef {
        id: 37,
        name: "custom_mode",
        unit: "-",
    },
    FieldDef {
        id: 38,
        name: "system_status",
        unit: "-",
    },
    FieldDef {
        id: 39,
        name: "autopilot",
        unit: "-",
    },
    FieldDef {
        id: 40,
        name: "heartbeat_age",
        unit: "s",
    },
    FieldDef {
        id: 41,
        name: "link_quality",
        unit: "%",
    },
    FieldDef {
        id: 42,
        name: "attitude_age",
        unit: "s",
    },
    FieldDef {
        id: 43,
        name: "mode_name",
        unit: "-",
    },
    FieldDef {
        id: 44,
        name: "press_abs",
        unit: "hPa",
    },
    FieldDef {
        id: 45,
        name: "press_alt",
        unit: "m",
    },
    FieldDef {
        id: 46,
        name: "temp",
        unit: "degC",
    },
    FieldDef {
        id: 47,
        name: "ekf_vel_ratio",
        unit: "-",
    },
    FieldDef {
        id: 48,
        name: "ekf_pos_horiz",
        unit: "m",
    },
    FieldDef {
        id: 49,
        name: "vibe_x",
        unit: "m/s2",
    },
    FieldDef {
        id: 50,
        name: "vibe_y",
        unit: "m/s2",
    },
    FieldDef {
        id: 51,
        name: "vibe_z",
        unit: "m/s2",
    },
    FieldDef {
        id: 52,
        name: "rc_rssi",
        unit: "%",
    },
    FieldDef {
        id: 53,
        name: "home_dist",
        unit: "m",
    },
    FieldDef {
        id: 54,
        name: "home_alt",
        unit: "m",
    },
    FieldDef {
        id: 55,
        name: "wp_dist",
        unit: "m",
    },
    FieldDef {
        id: 56,
        name: "wp_index",
        unit: "-",
    },
    FieldDef {
        id: 57,
        name: "sats_visible",
        unit: "-",
    },
    FieldDef {
        id: 58,
        name: "ekf_flags",
        unit: "bitmask",
    },
    FieldDef {
        id: 59,
        name: "power_status",
        unit: "bitmask",
    },
    FieldDef {
        id: 60,
        name: "clocksync_offset",
        unit: "s",
    },
    FieldDef {
        id: 61,
        name: "batt_temp",
        unit: "degC",
    },
    FieldDef {
        id: 62,
        name: "batt_cell_max",
        unit: "V",
    },
    FieldDef {
        id: 63,
        name: "batt_cell_min",
        unit: "V",
    },
    FieldDef {
        id: 64,
        name: "batt_mah",
        unit: "mAh",
    },
    FieldDef {
        id: 65,
        name: "sens_health",
        unit: "bitmask",
    },
    FieldDef {
        id: 66,
        name: "drop_rate",
        unit: "%",
    },
    FieldDef {
        id: 67,
        name: "err1",
        unit: "-",
    },
    FieldDef {
        id: 68,
        name: "err2",
        unit: "-",
    },
    FieldDef {
        id: 69,
        name: "err3",
        unit: "-",
    },
    FieldDef {
        id: 70,
        name: "err4",
        unit: "-",
    },
    FieldDef {
        id: 71,
        name: "sens_present",
        unit: "bitmask",
    },
    FieldDef {
        id: 72,
        name: "sens_enabled",
        unit: "bitmask",
    },
];

/// id 上限（含）。字段 0 不使用。
pub const MAX_FIELD_ID: usize = 72;

pub fn def(id: u16) -> Option<FieldDef> {
    FIELDS.iter().copied().find(|f| f.id == id)
}

/// 名字 → 字段 id。MCAP 回放要把 JSON 里的字段名映射回定长帧的下标。
///
/// 60 条线性扫描在这个调用频率（回放 10 Hz × 60 字段 = 600 次/秒）下完全够，
/// 不值得为它引入 HashMap 与一次性的静态初始化。
pub fn id_by_name(name: &str) -> Option<u16> {
    FIELDS.iter().find(|f| f.name == name).map(|f| f.id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_contiguous_and_unique() {
        let mut ids: Vec<u16> = FIELDS.iter().map(|f| f.id).collect();
        let n = ids.len();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), n, "字段 id 有重复");
        assert_eq!(*ids.first().unwrap(), 1);
        assert_eq!(*ids.last().unwrap() as usize, MAX_FIELD_ID);
        assert_eq!(n, MAX_FIELD_ID);
    }

    #[test]
    fn id_by_name_roundtrip() {
        for f in FIELDS {
            assert_eq!(id_by_name(f.name), Some(f.id), "{}", f.name);
        }
        assert_eq!(id_by_name("not_a_field"), None);
    }

    #[test]
    fn lookup_works() {
        assert_eq!(def(1).unwrap().name, "roll");
        assert_eq!(def(60).unwrap().name, "clocksync_offset");
        assert!(def(0).is_none());
    }
}

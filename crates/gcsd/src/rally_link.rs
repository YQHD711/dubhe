//! Rally 协议的 MAVLink 适配层：`mission::rally` 的纯结构 ↔ ardupilotmega 方言。

use mav_core::MavMessage;
use mav_core::mavlink::dialects::ardupilotmega as apm;

use apm::{PARAM_REQUEST_READ_DATA, PARAM_SET_DATA, PARAM_VALUE_DATA, RallyFlags};

use mission::rally::{RallyMsg, RallyPoint, RallyTx};

const TARGET_COMPONENT: u8 = 1;

/// `RallyFlags` 是普通枚举不是位掩码：只映射合法单值，其余回落 FAVORABLE_WIND。
fn flags_to_dialect(flags: u8) -> RallyFlags {
    match flags {
        mission::rally::FLAG_LAND_IMMEDIATELY => RallyFlags::LAND_IMMEDIATELY,
        mission::rally::FLAG_ALT_FRAME_VALID => RallyFlags::ALT_FRAME_VALID,
        _ => RallyFlags::FAVORABLE_WIND,
    }
}

fn flags_from_dialect(f: RallyFlags) -> u8 {
    match f {
        RallyFlags::FAVORABLE_WIND => mission::rally::FLAG_FAVORABLE_WIND,
        RallyFlags::LAND_IMMEDIATELY => mission::rally::FLAG_LAND_IMMEDIATELY,
        RallyFlags::ALT_FRAME_VALID => mission::rally::FLAG_ALT_FRAME_VALID,
        // ALT_FRAME(24) 我们不上传，收到时按「高度框有效」近似，避免造出非法 flag
        _ => mission::rally::FLAG_ALT_FRAME_VALID,
    }
}

/// 本站要发的协议消息（SetTotal 是参数操作，不在这里转）。
pub fn tx_to_mavlink(tx: &RallyTx, sysid: u8, compid: u8) -> Option<MavMessage> {
    match tx {
        RallyTx::SetTotal(_) => None,
        RallyTx::Fetch { idx } => {
            Some(MavMessage::RALLY_FETCH_POINT(apm::RALLY_FETCH_POINT_DATA {
                target_system: sysid,
                target_component: compid,
                idx: *idx,
            }))
        }
        RallyTx::Point { idx, count, point } => {
            Some(MavMessage::RALLY_POINT(apm::RALLY_POINT_DATA {
                lat: mission::deg_to_int32(point.lat),
                lng: mission::deg_to_int32(point.lng),
                alt: point.alt,
                break_alt: point.break_alt,
                land_dir: point.land_dir,
                target_system: sysid,
                target_component: compid,
                idx: *idx,
                count: *count,
                flags: flags_to_dialect(point.flags),
            }))
        }
    }
}

/// 入站 MAVLink → 协议语义。
pub fn from_mavlink(msg: &MavMessage) -> Option<RallyMsg> {
    match msg {
        MavMessage::RALLY_POINT(d) => {
            let point = RallyPoint {
                lat: mission::int32_to_deg(d.lat),
                lng: mission::int32_to_deg(d.lng),
                alt: d.alt,
                break_alt: d.break_alt,
                land_dir: d.land_dir,
                flags: flags_from_dialect(d.flags),
            };
            Some(RallyMsg::Point {
                idx: d.idx,
                count: d.count,
                point,
            })
        }
        MavMessage::STATUSTEXT(d) => {
            let text = d
                .text
                .to_str()
                .unwrap_or("")
                .trim_end_matches('\0')
                .to_string();
            if text.to_ascii_lowercase().contains("rally") {
                Some(RallyMsg::Text(text))
            } else {
                None
            }
        }
        _ => None,
    }
}

/// 构造 `PARAM_SET`（写 RALLY_TOTAL / FENCE_TOTAL 用）。
pub fn param_set_msg(name: &str, value: f32, sysid: u8) -> MavMessage {
    let mut data = PARAM_SET_DATA::default();
    for (i, b) in name.bytes().take(15).enumerate() {
        data.param_id[i] = b;
    }
    data.param_value = value;
    data.param_type = apm::MavParamType::MAV_PARAM_TYPE_REAL32;
    data.target_system = sysid;
    data.target_component = 0;
    MavMessage::PARAM_SET(data)
}

/// 构造 `PARAM_REQUEST_READ`（读 RALLY_TOTAL / FENCE_TOTAL 用）。
pub fn param_read_msg(name: &str, sysid: u8) -> MavMessage {
    MavMessage::PARAM_REQUEST_READ(PARAM_REQUEST_READ_DATA {
        target_system: sysid,
        target_component: TARGET_COMPONENT,
        param_id: name.into(),
        param_index: -1,
    })
}

/// 从 `PARAM_VALUE` 取 (名字, 整数值)。非整数参数四舍五入后返回。
pub fn param_value_int(d: &PARAM_VALUE_DATA) -> (String, u32) {
    let name = d
        .param_id
        .to_str()
        .unwrap_or("")
        .trim_end_matches('\0')
        .to_string();
    let v = if d.param_value.is_finite() && d.param_value >= 0.0 {
        d.param_value.round() as u32
    } else {
        0
    };
    (name, v)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mission::rally::{FLAG_FAVORABLE_WIND, FLAG_LAND_IMMEDIATELY};

    fn pt(flags: u8) -> RallyPoint {
        RallyPoint::new(47.3977419, 8.5455939, 120, 60, 9000, flags).unwrap()
    }

    #[test]
    fn point_roundtrips_coordinates_exactly_for_positive() {
        let p = pt(FLAG_FAVORABLE_WIND);
        let Some(MavMessage::RALLY_POINT(d)) = tx_to_mavlink(
            &RallyTx::Point {
                idx: 0,
                count: 1,
                point: p,
            },
            1,
            1,
        ) else {
            panic!("应编码为 RALLY_POINT");
        };
        assert_eq!(d.lat, 473_977_419);
        assert_eq!(d.lng, 85_455_939);
        assert_eq!(d.idx, 0);
        assert_eq!(d.count, 1);
        assert_eq!(flags_from_dialect(d.flags), FLAG_FAVORABLE_WIND);
    }

    #[test]
    fn negative_coordinates_roundtrip() {
        let p = RallyPoint::new(-33.8688, -70.6693, 10, 5, 0, FLAG_FAVORABLE_WIND).unwrap();
        let Some(MavMessage::RALLY_POINT(d)) = tx_to_mavlink(
            &RallyTx::Point {
                idx: 1,
                count: 2,
                point: p,
            },
            1,
            1,
        ) else {
            panic!();
        };
        let back_lat = mission::int32_to_deg(d.lat);
        let back_lng = mission::int32_to_deg(d.lng);
        assert!((back_lat - p.lat).abs() < 1e-7);
        assert!((back_lng - p.lng).abs() < 1e-7);
    }

    #[test]
    fn fetch_encodes_id_and_targets() {
        let Some(MavMessage::RALLY_FETCH_POINT(d)) =
            tx_to_mavlink(&RallyTx::Fetch { idx: 3 }, 7, 1)
        else {
            panic!();
        };
        assert_eq!((d.target_system, d.target_component, d.idx), (7, 1, 3));
    }

    #[test]
    fn flags_map_to_valid_enum_values() {
        assert_eq!(
            flags_from_dialect(flags_to_dialect(FLAG_LAND_IMMEDIATELY)),
            FLAG_LAND_IMMEDIATELY
        );
        // 非法组合被回落成默认值而不是造出解码不了的枚举
        assert_eq!(flags_from_dialect(flags_to_dialect(0)), FLAG_FAVORABLE_WIND);
    }

    #[test]
    fn statustext_only_matches_rally_errors() {
        let mk = |t: &str| {
            MavMessage::STATUSTEXT(apm::STATUSTEXT_DATA {
                severity: apm::MavSeverity::MAV_SEVERITY_WARNING,
                text: t.into(),
            })
        };
        assert!(matches!(
            from_mavlink(&mk("Bad rally point count")),
            Some(RallyMsg::Text(_))
        ));
        assert!(from_mavlink(&mk("Invalid FENCE_TOTAL")).is_none());
    }

    #[test]
    fn param_value_int_parses_name_and_rounds() {
        let d = PARAM_VALUE_DATA {
            param_id: "RALLY_TOTAL".into(),
            param_value: 4.0,
            ..Default::default()
        };
        assert_eq!(param_value_int(&d), ("RALLY_TOTAL".to_string(), 4));
    }
}

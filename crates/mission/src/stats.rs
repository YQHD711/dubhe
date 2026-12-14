//! 任务统计与几何变换（纯计算，无 IO）。
//!
//! 为什么在 Rust 侧做，而不是前端 JS：
//!   - 这些是**确定性数值计算**，结果与平台无关，放一处即可；
//!   - 前端只负责把航点发过来、把结果画出来（与 `log.analysis` 同型）；
//!   - 旋转/缩放要用大圆计算，和地图投影是两回事，放这里不会和 GCJ-02 管线纠缠。
//!
//! 常数与前端 `lib/geo.ts` 保持一致：地球半径 6371008.8 m，1° 纬度 110574 m，
//! 1° 经度（赤道）111320 m。改这里必须同时改单测里的对拍值。

use crate::Waypoint;

/// IUGG 平均地球半径（米）—— 与前端 `geo.ts::distanceMeters` 相同。
const EARTH_R: f64 = 6_371_008.8;
const M_PER_DEG_LAT: f64 = 110_574.0;
const M_PER_DEG_LON_EQ: f64 = 111_320.0;

/// 一个动作是否带**可导航的经纬度**。
///
/// 与前端 `missionFeed.ts::coordsUsed(command).lat` 必须一致：
/// RTL(20)/LAND(21)/JUMP(177) 和 DO_ 系（93/112/178/181/183/200/206）都不读坐标，
/// TAKEOFF(22) 用当前位置。把这些点算进距离会得到"飞到大西洋"的荒谬结果。
pub fn has_position(command: u16) -> bool {
    !matches!(
        command,
        20 | 21 | 177 | 93 | 112 | 178 | 181 | 183 | 200 | 206 | 22
    )
}

pub(crate) fn haversine_m(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    let d_lat = (lat2 - lat1).to_radians();
    let d_lon = (lon2 - lon1).to_radians();
    let la1 = lat1.to_radians();
    let la2 = lat2.to_radians();
    let h = (d_lat / 2.0).sin().powi(2) + la1.cos() * la2.cos() * (d_lon / 2.0).sin().powi(2);
    2.0 * EARTH_R * h.sqrt().min(1.0).asin()
}

/// 方位角（度，正北 0 顺时针）—— 与前端 `geo.ts::bearingDeg` 同式。
fn bearing_deg(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    let la1 = lat1.to_radians();
    let la2 = lat2.to_radians();
    let d_lon = (lon2 - lon1).to_radians();
    let y = d_lon.sin() * la2.cos();
    let x = la1.cos() * la2.sin() - la1.sin() * la2.cos() * d_lon.cos();
    (y.atan2(x).to_degrees() + 360.0) % 360.0
}

/// 大圆目标点：从 (lat,lon) 沿 bearing 走 distance 米。旋转/缩放都靠它。
pub(crate) fn destination(lat: f64, lon: f64, bearing: f64, distance_m: f64) -> (f64, f64) {
    let la1 = lat.to_radians();
    let lo1 = lon.to_radians();
    let br = bearing.to_radians();
    let d = distance_m / EARTH_R;
    let la2 = (la1.sin() * d.cos() + la1.cos() * d.sin() * br.cos()).asin();
    let lo2 = lo1 + (br.sin() * d.sin() * la1.cos()).atan2(d.cos() - la1.sin() * la2.sin());
    (la2.to_degrees(), (lo2.to_degrees() + 540.0) % 360.0 - 180.0)
}

/// 局部平面平移（米 → 度）。任务尺度（几公里）下误差远小于接受半径，够用。
pub(crate) fn offset_m(lat: f64, lon: f64, north_m: f64, east_m: f64) -> (f64, f64) {
    let d_lat = north_m / M_PER_DEG_LAT;
    let cos_lat = (lat.to_radians()).cos().max(1e-6);
    let d_lon = east_m / (M_PER_DEG_LON_EQ * cos_lat);
    (lat + d_lat, lon + d_lon)
}

// ---------------------------------------------------------------------------
// 统计
// ---------------------------------------------------------------------------

/// 统计请求参数。速度/电量由调用方（前端从飞控参数读）给出，缺省 0 表示"未知"。
#[derive(Debug, Clone, Copy)]
pub struct StatsInput {
    /// 巡航速度 m/s。0 = 未知 → 时间用默认 12 m/s 并在 note 里说明
    pub cruise_mps: f64,
    /// 爬升速度 m/s，0 → 默认 5
    pub climb_mps: f64,
    /// 下降速度 m/s，0 → 默认 3
    pub descend_mps: f64,
    /// 电池容量 mAh，0 = 未知
    pub capacity_mah: f64,
    /// 平均巡航电流 A，0 = 未知
    pub cruise_a: f64,
}

impl Default for StatsInput {
    fn default() -> Self {
        Self {
            cruise_mps: 0.0,
            climb_mps: 0.0,
            descend_mps: 0.0,
            capacity_mah: 0.0,
            cruise_a: 0.0,
        }
    }
}

/// 任务统计结果。所有"未知"用 `Option::None`，前端据此显示"—"并给出原因，
/// 不拿默认值冒充飞控真值（项目纪律：不知道的不写）。
#[derive(Debug, Clone, PartialEq)]
pub struct MissionStats {
    pub waypoints: usize,
    /// 水平总距离（米），从 home（若有）依次连到最后一个带坐标的航点
    pub distance_m: f64,
    /// 各航点离 home 的最远距离（米）—— 遥测链路的最坏情况
    pub max_home_m: Option<f64>,
    /// 累计爬升 / 下降（米）
    pub climb_m: f64,
    pub descend_m: f64,
    /// 预计飞行时间（秒），含盘旋停留与爬升下降
    pub time_s: Option<f64>,
    /// 估算耗电（mAh）与需要几块电池；缺容量/电流时为 None
    pub energy_mah: Option<f64>,
    pub batteries: Option<f64>,
    /// 说明用了什么假设（默认速度、缺电量参数…），前端原样展示
    pub note: String,
}

/// 停留秒数：只有明确"按时间"的动作才计入。
/// 16/82 的 param1 是停留秒数，19 的 param1 是盘旋秒数，93/112 是延时。
fn hold_seconds(w: &Waypoint) -> f64 {
    match w.command {
        16 | 19 | 82 | 93 | 112 => w.param1.max(0.0) as f64,
        _ => 0.0,
    }
}

pub fn mission_stats(
    items: &[Waypoint],
    home: Option<(f64, f64)>,
    input: StatsInput,
) -> MissionStats {
    let pos: Vec<&Waypoint> = items.iter().filter(|w| has_position(w.command)).collect();
    let mut out = MissionStats {
        waypoints: pos.len(),
        distance_m: 0.0,
        max_home_m: None,
        climb_m: 0.0,
        descend_m: 0.0,
        time_s: None,
        energy_mah: None,
        batteries: None,
        note: String::new(),
    };
    if pos.is_empty() {
        out.note = "没有带坐标的航点，无法估算".to_string();
        return out;
    }

    // 起点：有 home 就从 home 算第一段（这符合 QGC：距离从起飞点算起）。
    // 高度基准取第一个航点的高度（home 在任务里没有独立高度字段：契约 home 就是 items[0]）。
    let (start_lat, start_lon) = home.unwrap_or((pos[0].lat, pos[0].lon));
    let mut prev_lat = start_lat;
    let mut prev_lon = start_lon;
    let mut prev_alt = pos[0].alt;
    for w in &pos {
        out.distance_m += haversine_m(prev_lat, prev_lon, w.lat, w.lon);
        let dh = w.alt - prev_alt;
        if dh > 0.0 {
            out.climb_m += dh;
        } else {
            out.descend_m -= dh;
        }
        prev_lat = w.lat;
        prev_lon = w.lon;
        prev_alt = w.alt;
    }

    if let Some((hlat, hlon)) = home {
        let mut m: f64 = 0.0;
        for w in &pos {
            m = m.max(haversine_m(hlat, hlon, w.lat, w.lon));
        }
        out.max_home_m = Some(m);
    }

    let mut notes: Vec<String> = Vec::new();
    let cruise = if input.cruise_mps > 0.0 {
        input.cruise_mps
    } else {
        notes.push("巡航速度未知，按 12 m/s 估算".to_string());
        12.0
    };
    let climb = if input.climb_mps > 0.0 {
        input.climb_mps
    } else {
        5.0
    };
    let descend = if input.descend_mps > 0.0 {
        input.descend_mps
    } else {
        3.0
    };
    let hold: f64 = items.iter().map(hold_seconds).sum();
    let t = out.distance_m / cruise + out.climb_m / climb + out.descend_m / descend + hold;
    out.time_s = Some(t);

    if input.capacity_mah > 0.0 && input.cruise_a > 0.0 {
        let mah = t / 3600.0 * input.cruise_a * 1000.0;
        out.energy_mah = Some(mah);
        out.batteries = Some(mah / input.capacity_mah);
    } else {
        notes.push("缺电池容量或巡航电流，不估算耗电".to_string());
    }
    out.note = notes.join("；");
    out
}

// ---------------------------------------------------------------------------
// 变换
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum AltMode {
    Set,
    Offset,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum TransformOp {
    Translate { north_m: f64, east_m: f64 },
    Rotate { deg: f64 },
    Scale { factor: f64 },
    Altitude { mode: AltMode, value: f64 },
}

/// 变换中心：显式给出，否则用 home，再否则用带坐标航点的质心。
fn center_of(
    items: &[Waypoint],
    explicit: Option<(f64, f64)>,
    home: Option<(f64, f64)>,
) -> Option<(f64, f64)> {
    if let Some(c) = explicit {
        return Some(c);
    }
    if let Some(h) = home {
        return Some(h);
    }
    let pos: Vec<&Waypoint> = items.iter().filter(|w| has_position(w.command)).collect();
    if pos.is_empty() {
        return None;
    }
    let n = pos.len() as f64;
    Some((
        pos.iter().map(|w| w.lat).sum::<f64>() / n,
        pos.iter().map(|w| w.lon).sum::<f64>() / n,
    ))
}

/// 对整条任务做几何变换。返回新 Vec，不修改入参。
/// 无坐标的动作（DO_ 系/RTL/LAND/JUMP）坐标保持原样（它们在飞控里本来就是 0）。
pub fn transform(
    items: &[Waypoint],
    op: TransformOp,
    center: Option<(f64, f64)>,
    home: Option<(f64, f64)>,
) -> Vec<Waypoint> {
    let c = center_of(items, center, home);
    items
        .iter()
        .map(|w| {
            let mut n = w.clone();
            match op {
                TransformOp::Translate { north_m, east_m } => {
                    if has_position(w.command) {
                        let (la, lo) = offset_m(w.lat, w.lon, north_m, east_m);
                        n.lat = la;
                        n.lon = lo;
                    }
                }
                TransformOp::Rotate { deg } => {
                    if let (Some((clat, clon)), true) = (c, has_position(w.command)) {
                        let b = bearing_deg(clat, clon, w.lat, w.lon);
                        let d = haversine_m(clat, clon, w.lat, w.lon);
                        let (la, lo) = destination(clat, clon, b + deg, d);
                        n.lat = la;
                        n.lon = lo;
                    }
                }
                TransformOp::Scale { factor } => {
                    if let (Some((clat, clon)), true) = (c, has_position(w.command)) {
                        let b = bearing_deg(clat, clon, w.lat, w.lon);
                        let d = haversine_m(clat, clon, w.lat, w.lon);
                        let (la, lo) = destination(clat, clon, b, d * factor);
                        n.lat = la;
                        n.lon = lo;
                    }
                }
                TransformOp::Altitude { mode, value } => {
                    n.alt = match mode {
                        AltMode::Set => value,
                        AltMode::Offset => w.alt + value,
                    };
                }
            }
            n
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Waypoint;

    fn wp(seq: u16, command: u16, lat: f64, lon: f64, alt: f64) -> Waypoint {
        Waypoint {
            seq,
            command,
            frame: 6,
            lat,
            lon,
            alt,
            param1: 0.0,
            param2: 0.0,
            param3: 0.0,
            param4: 0.0,
            current: false,
            autocontinue: true,
        }
    }

    #[test]
    fn haversine_matches_known_beijing_offset() {
        // 前端 geo.test.mjs 的实测点：北京到武汉约 1050 km
        let d = haversine_m(39.9087, 116.3975, 30.5928, 114.3055);
        assert!((d - 1_052_000.0).abs() < 6_000.0, "北京→武汉 {d} m");
    }

    #[test]
    fn distance_skips_non_position_commands() {
        let items = vec![
            wp(0, 16, 47.0, 8.0, 50.0),
            wp(1, 93, 0.0, 0.0, 0.0), // 延时，不读坐标 —— 不能把它算进距离
            wp(2, 16, 47.001, 8.0, 60.0),
        ];
        let st = mission_stats(&items, None, StatsInput::default());
        assert_eq!(st.waypoints, 2, "延时动作不算导航航点");
        // 47.0→47.001 约 111 m
        assert!(
            (st.distance_m - 110.6).abs() < 1.0,
            "距离 {} m",
            st.distance_m
        );
    }

    #[test]
    fn distance_starts_from_home_when_given() {
        let items = vec![wp(0, 16, 47.0, 8.0, 50.0)];
        let st = mission_stats(&items, Some((47.0, 8.001)), StatsInput::default());
        assert!(st.max_home_m.is_some(), "有 home 就报最远距离");
        // 8.001° 在 47° 纬度约 75.9 m
        assert!((st.max_home_m.unwrap() - 75.9).abs() < 1.5);
    }

    #[test]
    fn time_includes_hold_and_climb() {
        let mut a = wp(0, 16, 47.0, 8.0, 50.0);
        a.param1 = 10.0; // 停留 10 秒
        let items = vec![a, wp(1, 16, 47.0, 8.0, 100.0)];
        let input = StatsInput {
            cruise_mps: 10.0,
            climb_mps: 5.0,
            descend_mps: 3.0,
            capacity_mah: 0.0,
            cruise_a: 0.0,
        };
        let st = mission_stats(&items, None, input);
        assert!((st.climb_m - 50.0).abs() < 1e-6);
        // 0 水平距离 + 50/5 爬升 + 10 秒停留 = 20 秒
        assert!(
            (st.time_s.unwrap() - 20.0).abs() < 1e-6,
            "time {}",
            st.time_s.unwrap()
        );
        assert!(st.energy_mah.is_none(), "没给电量参数就不估算");
    }

    #[test]
    fn energy_needs_capacity_and_current() {
        let items = vec![wp(0, 16, 47.0, 8.0, 50.0)];
        let input = StatsInput {
            cruise_mps: 10.0,
            climb_mps: 5.0,
            descend_mps: 3.0,
            capacity_mah: 5000.0,
            cruise_a: 10.0,
        };
        let st = mission_stats(&items, None, input);
        assert!(st.batteries.is_some() && st.energy_mah.is_some());
    }

    #[test]
    fn translate_moves_all_position_waypoints() {
        let items = vec![wp(0, 16, 47.0, 8.0, 50.0), wp(1, 93, 0.0, 0.0, 0.0)];
        let out = transform(
            &items,
            TransformOp::Translate {
                north_m: 110.574,
                east_m: 0.0,
            },
            None,
            None,
        );
        assert!((out[0].lat - 47.001).abs() < 1e-9, "lat {}", out[0].lat);
        assert!((out[1].lat - 0.0).abs() < 1e-9, "无坐标动作不动");
    }

    #[test]
    fn rotate_keeps_distance_to_center() {
        let items = vec![wp(0, 16, 47.01, 8.0, 50.0)];
        let center = (47.0, 8.0);
        let before = haversine_m(center.0, center.1, items[0].lat, items[0].lon);
        let out = transform(
            &items,
            TransformOp::Rotate { deg: 90.0 },
            Some(center),
            None,
        );
        let after = haversine_m(center.0, center.1, out[0].lat, out[0].lon);
        assert!(
            (before - after).abs() < 0.01,
            "旋转不改距离 {before} vs {after}"
        );
        // 正北的点顺时针转 90° → 正东：经度增加、纬度回到中心附近
        assert!(out[0].lon > center.1, "lon {} > {}", out[0].lon, center.1);
        assert!((out[0].lat - center.0).abs() < 1e-6, "lat {}", out[0].lat);
    }

    #[test]
    fn scale_multiplies_distance_to_center() {
        let items = vec![wp(0, 16, 47.01, 8.0, 50.0)];
        let center = (47.0, 8.0);
        let before = haversine_m(center.0, center.1, items[0].lat, items[0].lon);
        let out = transform(
            &items,
            TransformOp::Scale { factor: 2.0 },
            Some(center),
            None,
        );
        let after = haversine_m(center.0, center.1, out[0].lat, out[0].lon);
        assert!(
            (after - before * 2.0).abs() < 0.01,
            "缩放 2x: {before} → {after}"
        );
    }

    #[test]
    fn altitude_set_and_offset() {
        let items = vec![wp(0, 16, 47.0, 8.0, 50.0), wp(1, 21, 47.0, 8.0, 0.0)];
        let set = transform(
            &items,
            TransformOp::Altitude {
                mode: AltMode::Set,
                value: 80.0,
            },
            None,
            None,
        );
        assert_eq!(set[0].alt, 80.0);
        assert_eq!(set[1].alt, 80.0, "统一改高度也作用于降落点");
        let off = transform(
            &items,
            TransformOp::Altitude {
                mode: AltMode::Offset,
                value: -10.0,
            },
            None,
            None,
        );
        assert_eq!(off[0].alt, 40.0);
    }
}

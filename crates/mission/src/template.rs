//! 任务模板（GAP 3.7）：按机型筛选的航线模板 + 参数化生成。
//!
//! ## 为什么放在 Rust 而不是前端
//!
//! 生成航点要算大圆目标点、按行距排蛇形、按机型决定「要不要起飞/返航」——
//! 这些与 `mission::stats` 的变换用的是**同一套几何**（`destination` / `offset_m`），
//! 放一份在这里就不会出现「前端算的坐标和后端统计算的距离对不上」。
//! 前端只负责：列出模板、收参数、把生成结果塞进本地草稿。
//!
//! ## 约定
//!
//! * `center` 是模板的参考点（通常取 home 或地图中心），单位度；
//! * 高度一律是**相对 home 的高度（米）**，`frame = 6`（`GLOBAL_RELATIVE_ALT_INT`）——
//!   与前端新建航点、上传任务用的是同一个坐标系，换 frame 会让飞控飞错高度；
//! * 输出条目 `seq` 从 0 连续编号（与 `mission.transform` / `mission.import` 一致，
//!   前端落地时 +1 变成本地草稿的 1..N）；
//! * 多旋翼/固定翼模板以 `TAKEOFF(22)` 开头、`RTL(20)` 收尾；地面车只给航点。
//!
//! ## 参数校验
//!
//! **越界与未知参数一律报错，不静默夹紧**：用户填了 `radius_m = 5` 却悄悄飞成 10 米，
//! 比直接说「半径至少 10 米」危险得多。

use std::collections::BTreeMap;

use serde::Serialize;

use crate::Waypoint;
use crate::stats::{destination, offset_m};

/// 单次生成的最大条目数。与前端列表/上传的体量匹配，防止 `count=100000` 把内存打满。
pub const MAX_ITEMS: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum VehicleKind {
    Copter,
    Plane,
    Rover,
    Sub,
}

impl VehicleKind {
    pub fn parse(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "copter" | "multirotor" | "quadrotor" => Ok(Self::Copter),
            "plane" | "fixedwing" | "fixed_wing" | "vtol" => Ok(Self::Plane),
            "rover" | "ground" | "boat" => Ok(Self::Rover),
            "sub" | "submarine" => Ok(Self::Sub),
            other => Err(format!(
                "未知机型：{other}（只支持 copter / plane / rover / sub）"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Copter => "copter",
            Self::Plane => "plane",
            Self::Rover => "rover",
            Self::Sub => "sub",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Copter => "多旋翼",
            Self::Plane => "固定翼",
            Self::Rover => "地面车",
            Self::Sub => "水下",
        }
    }
}

/// 一个模板参数。`label`/`unit` 是给人看的（直接上界面），`key` 是契约字段。
#[derive(Debug, Clone, Serialize)]
pub struct TemplateParam {
    pub key: &'static str,
    pub label: &'static str,
    pub unit: &'static str,
    pub default: f64,
    pub min: f64,
    pub max: f64,
    /// 必须是整数（个数 / 行数 / 角度等）
    pub integer: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct TemplateDef {
    pub id: &'static str,
    pub name: &'static str,
    pub summary: &'static str,
    pub vehicles: &'static [VehicleKind],
    pub params: &'static [TemplateParam],
}

const ALT: TemplateParam = TemplateParam {
    key: "alt_m",
    label: "高度",
    unit: "m",
    default: 30.0,
    min: 5.0,
    max: 500.0,
    integer: false,
};

const RADIUS: TemplateParam = TemplateParam {
    key: "radius_m",
    label: "半径",
    unit: "m",
    default: 80.0,
    min: 10.0,
    max: 2000.0,
    integer: false,
};

const COUNT: TemplateParam = TemplateParam {
    key: "count",
    label: "航点数",
    unit: "个",
    default: 6.0,
    min: 3.0,
    max: 36.0,
    integer: true,
};

const COPTER_LOOP_PARAMS: &[TemplateParam] = &[ALT, RADIUS, COUNT];

const GRID_PARAMS: &[TemplateParam] = &[
    TemplateParam {
        key: "alt_m",
        label: "高度",
        unit: "m",
        default: 40.0,
        min: 5.0,
        max: 500.0,
        integer: false,
    },
    TemplateParam {
        key: "length_m",
        label: "航线长度",
        unit: "m",
        default: 80.0,
        min: 10.0,
        max: 5000.0,
        integer: false,
    },
    TemplateParam {
        key: "spacing_m",
        label: "行距",
        unit: "m",
        default: 20.0,
        min: 2.0,
        max: 1000.0,
        integer: false,
    },
    TemplateParam {
        key: "lines",
        label: "行数",
        unit: "行",
        default: 5.0,
        min: 2.0,
        max: 50.0,
        integer: true,
    },
];

const PLANE_RECT_PARAMS: &[TemplateParam] = &[
    TemplateParam {
        key: "alt_m",
        label: "高度",
        unit: "m",
        default: 80.0,
        min: 10.0,
        max: 3000.0,
        integer: false,
    },
    TemplateParam {
        key: "length_m",
        label: "长（东西）",
        unit: "m",
        default: 300.0,
        min: 50.0,
        max: 20000.0,
        integer: false,
    },
    TemplateParam {
        key: "width_m",
        label: "宽（南北）",
        unit: "m",
        default: 200.0,
        min: 50.0,
        max: 20000.0,
        integer: false,
    },
];

const PLANE_LEG_PARAMS: &[TemplateParam] = &[
    TemplateParam {
        key: "alt_m",
        label: "高度",
        unit: "m",
        default: 120.0,
        min: 10.0,
        max: 3000.0,
        integer: false,
    },
    TemplateParam {
        key: "bearing_deg",
        label: "航向",
        unit: "°",
        default: 90.0,
        min: 0.0,
        max: 360.0,
        integer: false,
    },
    TemplateParam {
        key: "distance_m",
        label: "单程距离",
        unit: "m",
        default: 1000.0,
        min: 100.0,
        max: 50000.0,
        integer: false,
    },
];

const ROVER_PARAMS: &[TemplateParam] = &[
    TemplateParam {
        key: "bearing_deg",
        label: "航向",
        unit: "°",
        default: 0.0,
        min: 0.0,
        max: 360.0,
        integer: false,
    },
    TemplateParam {
        key: "distance_m",
        label: "单程距离",
        unit: "m",
        default: 100.0,
        min: 5.0,
        max: 5000.0,
        integer: false,
    },
];

/// 内置模板目录。新增模板只改这里（加上 `instantiate` 里的一条分支 + 单测）。
pub static CATALOG: &[TemplateDef] = &[
    TemplateDef {
        id: "copter_loop",
        name: "环绕巡检",
        summary: "以参考点为圆心飞一圈：起飞 → 均分圆周航点 → 返航",
        vehicles: &[VehicleKind::Copter],
        params: COPTER_LOOP_PARAMS,
    },
    TemplateDef {
        id: "copter_grid",
        name: "区域测绘航线",
        summary: "南北向往返蛇形航线：起飞 → 逐行扫描 → 返航",
        vehicles: &[VehicleKind::Copter],
        params: GRID_PARAMS,
    },
    TemplateDef {
        id: "plane_rect",
        name: "固定翼矩形航线",
        summary: "绕参考点飞一个矩形：起飞 → 四角 → 返航",
        vehicles: &[VehicleKind::Plane],
        params: PLANE_RECT_PARAMS,
    },
    TemplateDef {
        id: "plane_leg",
        name: "固定翼转场往返",
        summary: "沿指定航向飞出去再飞回来：起飞 → 远端 → 参考点 → 返航",
        vehicles: &[VehicleKind::Plane],
        params: PLANE_LEG_PARAMS,
    },
    TemplateDef {
        id: "rover_loop",
        name: "地面往返巡逻",
        summary: "沿指定航向开到远端再回到起点（两个航点）",
        vehicles: &[VehicleKind::Rover],
        params: ROVER_PARAMS,
    },
];

/// 按模板 id 取定义。
pub fn get(id: &str) -> Option<&'static TemplateDef> {
    CATALOG.iter().find(|t| t.id == id)
}

/// 列出模板；给了 `vehicle` 就只留适用于该机型的（QGC 的「按机型筛选」）。
pub fn list(vehicle: Option<VehicleKind>) -> Vec<&'static TemplateDef> {
    CATALOG
        .iter()
        .filter(|t| vehicle.is_none_or(|v| t.vehicles.contains(&v)))
        .collect()
}

fn param_of(def: &TemplateDef, values: &BTreeMap<String, f64>, key: &str) -> Result<f64, String> {
    let Some(p) = def.params.iter().find(|p| p.key == key) else {
        return Err(format!("模板「{}」缺参数定义：{key}", def.id));
    };
    let v = values.get(key).copied().unwrap_or(p.default);
    if !v.is_finite() {
        return Err(format!("参数「{}」不是有效数字", p.label));
    }
    if p.integer && v.fract() != 0.0 {
        return Err(format!("参数「{}」必须是整数（当前 {v}）", p.label));
    }
    if v < p.min || v > p.max {
        return Err(format!(
            "参数「{}」超出范围：{}–{} {}（当前 {v}）",
            p.label, p.min, p.max, p.unit
        ));
    }
    Ok(v)
}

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

/// 按模板生成一条任务。
///
/// `center` 是参考点（度）；`values` 是界面上填的参数（缺省用模板默认值）。
pub fn instantiate(
    id: &str,
    vehicle: VehicleKind,
    center: (f64, f64),
    values: &BTreeMap<String, f64>,
) -> Result<Vec<Waypoint>, String> {
    let Some(def) = get(id) else {
        return Err(format!("没有这个模板：{id}"));
    };
    let (clat, clon) = center;
    if !clat.is_finite()
        || !clon.is_finite()
        || !(-90.0..=90.0).contains(&clat)
        || !(-180.0..=180.0).contains(&clon)
    {
        return Err(format!("参考点经纬度越界：{clat},{clon}"));
    }
    if !def.vehicles.contains(&vehicle) {
        let ok: Vec<&str> = def.vehicles.iter().map(|v| v.label()).collect();
        return Err(format!(
            "模板「{}」不适用于{}（适用：{}）",
            def.name,
            vehicle.label(),
            ok.join("、")
        ));
    }
    for k in values.keys() {
        if !def.params.iter().any(|p| p.key == k) {
            return Err(format!("模板「{}」没有参数：{k}", def.name));
        }
    }

    let mut items: Vec<Waypoint> = Vec::new();
    match id {
        "copter_loop" => {
            let alt = param_of(def, values, "alt_m")?;
            let radius = param_of(def, values, "radius_m")?;
            let count = param_of(def, values, "count")? as usize;
            items.push(wp(0, 22, clat, clon, alt));
            for i in 0..count {
                // 正北为 0°、顺时针均分（与地图方位角同一套）
                let brg = 360.0 * i as f64 / count as f64;
                let (la, lo) = destination(clat, clon, brg, radius);
                items.push(wp(0, 16, la, lo, alt));
            }
            items.push(wp(0, 20, clat, clon, alt));
        }
        "copter_grid" => {
            let alt = param_of(def, values, "alt_m")?;
            let length = param_of(def, values, "length_m")?;
            let spacing = param_of(def, values, "spacing_m")?;
            let lines = param_of(def, values, "lines")? as usize;
            items.push(wp(0, 22, clat, clon, alt));
            // 行沿南北向（长 = 南北），行与行沿东西向排开、整体以参考点为中心。
            // 偶数行南→北、奇数行北→南：每行终点就是下一行起点，不来回跳。
            let half = (lines as f64 - 1.0) / 2.0;
            for j in 0..lines {
                let east = (j as f64 - half) * spacing;
                let (n0, n1) = if j % 2 == 0 {
                    (-length / 2.0, length / 2.0)
                } else {
                    (length / 2.0, -length / 2.0)
                };
                let (la0, lo0) = offset_m(clat, clon, n0, east);
                let (la1, lo1) = offset_m(clat, clon, n1, east);
                items.push(wp(0, 16, la0, lo0, alt));
                items.push(wp(0, 16, la1, lo1, alt));
            }
            items.push(wp(0, 20, clat, clon, alt));
        }
        "plane_rect" => {
            let alt = param_of(def, values, "alt_m")?;
            let length = param_of(def, values, "length_m")?;
            let width = param_of(def, values, "width_m")?;
            items.push(wp(0, 22, clat, clon, alt));
            // 四角按顺时针（东北 → 西北 → 西南 → 东南），以参考点为中心
            let (hx, hy) = (length / 2.0, width / 2.0);
            for (east, north) in [(hx, hy), (-hx, hy), (-hx, -hy), (hx, -hy)] {
                let (la, lo) = offset_m(clat, clon, north, east);
                items.push(wp(0, 16, la, lo, alt));
            }
            items.push(wp(0, 20, clat, clon, alt));
        }
        "plane_leg" => {
            let alt = param_of(def, values, "alt_m")?;
            let brg = param_of(def, values, "bearing_deg")?;
            let dist = param_of(def, values, "distance_m")?;
            let (la, lo) = destination(clat, clon, brg, dist);
            items.push(wp(0, 22, clat, clon, alt));
            items.push(wp(0, 16, la, lo, alt));
            items.push(wp(0, 16, clat, clon, alt));
            items.push(wp(0, 20, clat, clon, alt));
        }
        "rover_loop" => {
            let brg = param_of(def, values, "bearing_deg")?;
            let dist = param_of(def, values, "distance_m")?;
            let (la, lo) = destination(clat, clon, brg, dist);
            items.push(wp(0, 16, la, lo, 0.0));
            items.push(wp(0, 16, clat, clon, 0.0));
        }
        other => return Err(format!("模板「{other}」还没有实现生成逻辑")),
    }

    if items.len() > MAX_ITEMS {
        return Err(format!(
            "生成的条目太多（{} 条，上限 {MAX_ITEMS}）：调小行数或航点数",
            items.len()
        ));
    }
    for (i, w) in items.iter_mut().enumerate() {
        w.seq = i as u16;
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stats::haversine_m;

    fn none() -> BTreeMap<String, f64> {
        BTreeMap::new()
    }

    fn one(key: &str, v: f64) -> BTreeMap<String, f64> {
        let mut m = BTreeMap::new();
        m.insert(key.to_string(), v);
        m
    }

    #[test]
    fn catalog_ids_are_unique_and_params_are_well_formed() {
        let mut ids: Vec<&str> = CATALOG.iter().map(|t| t.id).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), CATALOG.len());
        for t in CATALOG {
            assert!(!t.vehicles.is_empty(), "{} 没说适用机型", t.id);
            assert!(!t.params.is_empty(), "{} 没有参数", t.id);
            for p in t.params {
                assert!(p.min < p.max, "{}.{} 范围反了", t.id, p.key);
                assert!(
                    p.default >= p.min && p.default <= p.max,
                    "{}.{} 默认值越界",
                    t.id,
                    p.key
                );
                if p.integer {
                    assert_eq!(p.default.fract(), 0.0);
                }
            }
        }
    }

    #[test]
    fn list_filters_by_vehicle() {
        let copter: Vec<&str> = list(Some(VehicleKind::Copter))
            .iter()
            .map(|t| t.id)
            .collect();
        assert!(copter.contains(&"copter_loop"));
        assert!(!copter.contains(&"plane_rect"));
        let all = list(None);
        assert_eq!(all.len(), CATALOG.len());
        assert!(list(Some(VehicleKind::Sub)).is_empty(), "还没有水下模板");
    }

    #[test]
    fn copter_loop_has_takeoff_ring_and_rtl() {
        let items = instantiate("copter_loop", VehicleKind::Copter, (47.0, 8.0), &none())
            .expect("默认参数应能生成");
        // TAKEOFF + 6 个圆周点 + RTL
        assert_eq!(items.len(), 8);
        assert_eq!(items[0].command, 22);
        assert_eq!(items[7].command, 20);
        for (i, w) in items.iter().enumerate() {
            assert_eq!(w.seq as usize, i);
            assert_eq!(w.frame, 6);
        }
        for w in &items[1..7] {
            assert_eq!(w.command, 16);
            // 每个点到圆心的距离 ≈ 半径（默认 80 m）
            let d = haversine_m(47.0, 8.0, w.lat, w.lon);
            assert!((d - 80.0).abs() < 1.0, "点偏离圆 {d} m");
            assert_eq!(w.alt, 30.0);
        }
    }

    #[test]
    fn grid_lines_are_spaced_by_spacing_and_alternate_direction() {
        let mut vals = BTreeMap::new();
        vals.insert("length_m".to_string(), 80.0);
        vals.insert("spacing_m".to_string(), 20.0);
        vals.insert("lines".to_string(), 3.0);
        let items =
            instantiate("copter_grid", VehicleKind::Copter, (47.0, 8.0), &vals).expect("应能生成");
        // TAKEOFF + 3 行 × 2 点 + RTL
        assert_eq!(items.len(), 8);
        let wps: Vec<&Waypoint> = items.iter().filter(|w| w.command == 16).collect();
        assert_eq!(wps.len(), 6);
        // 同一行两点在同一经线上（南北向），长度 ≈ length_m
        assert!((wps[0].lon - wps[1].lon).abs() < 1e-9, "行内应沿正南北");
        let row_len = haversine_m(wps[0].lat, wps[0].lon, wps[1].lat, wps[1].lon);
        assert!(
            (row_len - 80.0).abs() < 0.5,
            "行长应约 80 m，实际 {row_len}"
        );
        // 相邻行的东西向间距 ≈ 20 m（同一纬度上比经度差）
        let between = haversine_m(wps[0].lat, wps[0].lon, wps[0].lat, wps[2].lon);
        assert!(
            (between - 20.0).abs() < 1.0,
            "行距应约 20 m，实际 {between}"
        );
        // 偶数行南→北、奇数行北→南
        assert!(wps[1].lat > wps[0].lat);
        assert!(wps[3].lat < wps[2].lat);
    }

    #[test]
    fn plane_leg_goes_out_and_comes_back() {
        let mut vals = BTreeMap::new();
        vals.insert("bearing_deg".to_string(), 0.0);
        vals.insert("distance_m".to_string(), 1000.0);
        let items =
            instantiate("plane_leg", VehicleKind::Plane, (47.0, 8.0), &vals).expect("应能生成");
        let cmds: Vec<u16> = items.iter().map(|w| w.command).collect();
        assert_eq!(cmds, vec![22, 16, 16, 20]);
        // bearing 0 = 正北：远端在正北 1000 m 处
        let d = haversine_m(47.0, 8.0, items[1].lat, items[1].lon);
        assert!((d - 1000.0).abs() < 2.0, "实际距离 {d}");
        assert!(items[1].lat > 47.0);
        assert!((items[1].lon - 8.0).abs() < 1e-6);
        // 回到参考点
        assert!((items[2].lat - 47.0).abs() < 1e-9 && (items[2].lon - 8.0).abs() < 1e-9);
    }

    #[test]
    fn rover_loop_is_two_waypoints_no_takeoff() {
        let items =
            instantiate("rover_loop", VehicleKind::Rover, (47.0, 8.0), &none()).expect("应能生成");
        assert_eq!(items.len(), 2);
        assert!(items.iter().all(|w| w.command == 16));
        assert_eq!(items[1].lat, 47.0);
    }

    #[test]
    fn out_of_range_param_names_the_field() {
        let err = instantiate(
            "copter_loop",
            VehicleKind::Copter,
            (47.0, 8.0),
            &one("radius_m", 5.0),
        )
        .expect_err("半径 5 米必须被拒绝");
        assert!(err.contains("半径"), "错误里要点名参数：{err}");
        assert!(err.contains("10"), "错误里要给范围：{err}");
    }

    #[test]
    fn integer_param_rejects_fraction() {
        let err = instantiate(
            "copter_loop",
            VehicleKind::Copter,
            (47.0, 8.0),
            &one("count", 4.5),
        )
        .expect_err("航点数 4.5 必须被拒绝");
        assert!(err.contains("整数"), "{err}");
    }

    #[test]
    fn unknown_param_is_rejected_not_ignored() {
        let err = instantiate(
            "copter_loop",
            VehicleKind::Copter,
            (47.0, 8.0),
            &one("radius_km", 1.0),
        )
        .expect_err("拼错的参数名不能悄悄忽略");
        assert!(err.contains("radius_km"), "{err}");
    }

    #[test]
    fn wrong_vehicle_is_rejected() {
        let err = instantiate("copter_loop", VehicleKind::Plane, (47.0, 8.0), &none())
            .expect_err("固定翼不能用多旋翼模板");
        assert!(err.contains("不适用"), "{err}");
        let err = instantiate("nope", VehicleKind::Copter, (47.0, 8.0), &none())
            .expect_err("不存在的模板要报错");
        assert!(err.contains("nope"), "{err}");
    }

    #[test]
    fn invalid_center_is_rejected() {
        let err = instantiate("copter_loop", VehicleKind::Copter, (91.0, 8.0), &none())
            .expect_err("纬度 91 必须被拒绝");
        assert!(err.contains("参考点"), "{err}");
    }

    /// 目录里每个模板在默认参数下、对每种适用机型都能生成合法航线。
    #[test]
    fn every_template_instantiates_for_each_supported_vehicle() {
        for t in CATALOG {
            for v in t.vehicles {
                let items = instantiate(t.id, *v, (35.0, 117.0), &none())
                    .unwrap_or_else(|e| panic!("{}/{}: {e}", t.id, v.as_str()));
                assert!(items.len() >= 2, "{} 生成得太少", t.id);
                assert!(items.len() <= MAX_ITEMS);
                for (i, w) in items.iter().enumerate() {
                    assert_eq!(w.seq as usize, i);
                    assert!((-90.0..=90.0).contains(&w.lat));
                    assert!((-180.0..=180.0).contains(&w.lon));
                    assert!(w.alt.is_finite());
                }
            }
        }
    }
}

//! 任务命令通道（阶段 3）：**类型定义与转发**，协议在 `gcsd`。

use serde_json::{Value, json};
use tokio::sync::mpsc;

#[derive(Debug, Clone)]
pub enum MissionCmd {
    /// 从飞控下载当前任务
    Download,
    /// 上传一条任务（空列表 = 清空）
    Upload(Vec<mission::Waypoint>),
    /// 查询服务端缓存的任务
    Current,
}

pub type MissionTx = mpsc::Sender<MissionCmd>;

/// 把 `mission.upload` 的 items 解析成航点。
///
/// **lat/lon 是浮点度**（契约 proto/mission.md §6）：前端不做 ×1e7，
/// 换算只在 `mission::deg_to_int32` 做一次。两处换算必然有一处错。
pub fn parse_items(v: &Value) -> Result<Vec<mission::Waypoint>, String> {
    let arr = v
        .get("items")
        .and_then(|x| x.as_array())
        .ok_or("缺 items 数组")?;
    let mut out = Vec::with_capacity(arr.len());
    for (i, it) in arr.iter().enumerate() {
        let n = |k: &str| -> Option<f64> { it.get(k).and_then(|x| x.as_f64()) };
        let lat = n("lat").ok_or_else(|| format!("items[{i}] 缺 lat"))?;
        let lon = n("lon").ok_or_else(|| format!("items[{i}] 缺 lon"))?;
        if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
            return Err(format!("items[{i}] 经纬度越界：{lat},{lon}"));
        }
        out.push(mission::Waypoint {
            seq: i as u16,
            command: it.get("command").and_then(|x| x.as_u64()).unwrap_or(16) as u16,
            frame: it.get("frame").and_then(|x| x.as_u64()).unwrap_or(6) as u8,
            lat,
            lon,
            alt: n("alt").unwrap_or(0.0),
            param1: n("param1").unwrap_or(0.0) as f32,
            param2: n("param2").unwrap_or(0.0) as f32,
            param3: n("param3").unwrap_or(0.0) as f32,
            param4: n("param4").unwrap_or(0.0) as f32,
            current: it.get("current").and_then(|x| x.as_bool()).unwrap_or(false),
            autocontinue: it
                .get("autocontinue")
                .and_then(|x| x.as_bool())
                .unwrap_or(true),
        });
    }
    Ok(out)
}

/// `mission.stats` 的参数：速度/电量由前端从飞控参数读出后传进来。
/// 缺省 0 = 未知，mission crate 会用自己的默认值并在 note 里说明。
pub fn stats_input(v: &Value) -> mission::stats::StatsInput {
    let n = |k: &str| -> f64 {
        v.get(k)
            .and_then(|x| x.as_f64())
            .filter(|x| x.is_finite())
            .unwrap_or(0.0)
            .max(0.0)
    };
    mission::stats::StatsInput {
        cruise_mps: n("cruise_mps"),
        climb_mps: n("climb_mps"),
        descend_mps: n("descend_mps"),
        capacity_mah: n("capacity_mah"),
        cruise_a: n("cruise_a"),
    }
}

/// `mission.transform` 的操作参数。未知 kind 返回 Err，让调用方回 bad_request —— 静默忽略
/// 会让用户点了按钮却没反应（同类 bug 在 mission_link 上踩过：未知命令被兜底成航点）。
pub fn parse_transform(
    v: &Value,
) -> Result<(mission::stats::TransformOp, Option<(f64, f64)>), String> {
    let op = v.get("op").ok_or("缺 op")?;
    let kind = op.get("kind").and_then(|x| x.as_str()).unwrap_or("");
    let num = |o: &Value, k: &str| -> f64 {
        o.get(k)
            .and_then(|x| x.as_f64())
            .filter(|x| x.is_finite())
            .unwrap_or(0.0)
    };
    let center = {
        let c = v.get("center");
        match c {
            Some(c) if c.is_object() => {
                let lat = num(c, "lat");
                let lon = num(c, "lon");
                if (-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lon) {
                    Some((lat, lon))
                } else {
                    None
                }
            }
            _ => None,
        }
    };
    let parsed = match kind {
        "translate" => mission::stats::TransformOp::Translate {
            north_m: num(op, "north_m"),
            east_m: num(op, "east_m"),
        },
        "rotate" => mission::stats::TransformOp::Rotate {
            deg: num(op, "deg"),
        },
        "scale" => {
            let f = num(op, "factor");
            if !(0.01..=100.0).contains(&f) {
                return Err("缩放倍数必须在 0.01..100 之间".to_string());
            }
            mission::stats::TransformOp::Scale { factor: f }
        }
        "altitude" => {
            let mode = match op.get("mode").and_then(|x| x.as_str()).unwrap_or("") {
                "set" => mission::stats::AltMode::Set,
                "offset" => mission::stats::AltMode::Offset,
                _ => return Err("高度模式必须是 set 或 offset".to_string()),
            };
            mission::stats::TransformOp::Altitude {
                mode,
                value: num(op, "value"),
            }
        }
        _ => return Err(format!("未知的变换类型：{kind}")),
    };
    Ok((parsed, center))
}

/// 解析 `mission.stats` / `mission.transform` 的 items。与 upload 共用一份解析，
/// 保证三处对 items 的字段口径一致（少一处就会出现"上传能读、统计读不到"）。
pub fn parse_items_field(v: &Value) -> Result<Vec<mission::Waypoint>, String> {
    parse_items(v)
}

/// `mission.export` / `mission.import` 的格式。只支持两种：
///   * `kml`  —— 只表达几何，DO_ 动作会被跳过
///   * `json` —— 原生任务文件，逐字段无损
pub fn parse_io_format(v: &Value) -> Result<&'static str, String> {
    match v.get("format").and_then(|x| x.as_str()).unwrap_or("") {
        "kml" => Ok("kml"),
        "json" => Ok("json"),
        other => Err(format!("未知的任务文件格式：{other}（只支持 kml / json）")),
    }
}

/// Waypoint → 前端契约里的 items 元素。统计/变换/导入导出共用一份字段口径。
pub fn items_json(items: &[mission::Waypoint]) -> Vec<Value> {
    items
        .iter()
        .map(|w| {
            json!({
                "seq": w.seq, "command": w.command, "frame": w.frame,
                "lat": w.lat, "lon": w.lon, "alt": w.alt,
                "param1": w.param1, "param2": w.param2,
                "param3": w.param3, "param4": w.param4,
                "current": w.current, "autocontinue": w.autocontinue,
            })
        })
        .collect()
}

/// `mission.templates` / `mission.template.apply` 的机型字段。
///
/// 缺省或空串 = 不按机型筛选（只用于「列出模板」）；apply 时调用方要求必须给。
pub fn parse_vehicle(v: &Value) -> Result<Option<mission::template::VehicleKind>, String> {
    match v.get("vehicle").and_then(|x| x.as_str()) {
        None => Ok(None),
        Some(s) if s.trim().is_empty() || s == "all" => Ok(None),
        Some(s) => mission::template::VehicleKind::parse(s).map(Some),
    }
}

/// `mission.template.apply` 的 `values`：参数名 → 数字。缺省是空表（全用默认值）。
pub fn parse_template_values(v: &Value) -> Result<std::collections::BTreeMap<String, f64>, String> {
    let mut out = std::collections::BTreeMap::new();
    let Some(raw) = v.get("values") else {
        return Ok(out);
    };
    let Some(obj) = raw.as_object() else {
        return Err("values 必须是「参数名 → 数字」对象".to_string());
    };
    for (k, val) in obj {
        let Some(n) = val.as_f64() else {
            return Err(format!("参数 {k} 不是数字"));
        };
        out.insert(k.clone(), n);
    }
    Ok(out)
}

/// `mission.template.apply` 的参考点：`center: { lat, lon }`，必须给且不越界。
pub fn parse_center(v: &Value) -> Result<(f64, f64), String> {
    let c = v.get("center").ok_or("缺参考点 center（lat/lon）")?;
    let lat = c
        .get("lat")
        .and_then(|x| x.as_f64())
        .ok_or("center 缺 lat")?;
    let lon = c
        .get("lon")
        .and_then(|x| x.as_f64())
        .ok_or("center 缺 lon")?;
    if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
        return Err(format!("参考点经纬度越界：{lat},{lon}"));
    }
    Ok((lat, lon))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_minimal_items() {
        let v = json!({"items": [
            {"lat": 47.3977419, "lon": 8.5455939, "alt": 50.0},
            {"lat": 47.4, "lon": 8.5, "alt": 60.0, "command": 22, "frame": 6}
        ]});
        let items = parse_items(&v).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].seq, 0);
        assert_eq!(items[0].command, 16, "默认 NAV_WAYPOINT");
        assert_eq!(items[1].command, 22);
        assert!((items[0].lat - 47.3977419).abs() < 1e-9);
    }

    #[test]
    fn rejects_out_of_range_latlon() {
        let v = json!({"items": [{"lat": 91.0, "lon": 0.0}]});
        assert!(parse_items(&v).is_err());
        let v = json!({"items": [{"lat": 0.0, "lon": 181.0}]});
        assert!(parse_items(&v).is_err());
    }

    #[test]
    fn rejects_missing_items() {
        assert!(parse_items(&json!({})).is_err());
    }

    #[test]
    fn parses_stats_input_with_defaults() {
        let s = stats_input(&json!({"cruise_mps": 12.0, "capacity_mah": 5000.0}));
        assert_eq!(s.cruise_mps, 12.0);
        assert_eq!(s.capacity_mah, 5000.0);
        assert_eq!(s.climb_mps, 0.0, "没给的字段 = 未知，不是随便填一个数");
        // 负数要夹到 0，不能变成"默认速度"
        let s2 = stats_input(&json!({"cruise_mps": -5.0}));
        assert_eq!(s2.cruise_mps, 0.0);
    }

    #[test]
    fn parses_all_transform_kinds() {
        let (op, _) =
            parse_transform(&json!({"op": {"kind": "translate", "north_m": 10, "east_m": 20}}))
                .unwrap();
        assert_eq!(
            op,
            mission::stats::TransformOp::Translate {
                north_m: 10.0,
                east_m: 20.0
            }
        );

        let (op, c) = parse_transform(&json!({
            "op": {"kind": "rotate", "deg": 90},
            "center": {"lat": 47.0, "lon": 8.0}
        }))
        .unwrap();
        assert_eq!(op, mission::stats::TransformOp::Rotate { deg: 90.0 });
        assert_eq!(c, Some((47.0, 8.0)));

        let (op, _) = parse_transform(&json!({"op": {"kind": "scale", "factor": 1.5}})).unwrap();
        assert_eq!(op, mission::stats::TransformOp::Scale { factor: 1.5 });

        let (op, _) =
            parse_transform(&json!({"op": {"kind": "altitude", "mode": "set", "value": 80}}))
                .unwrap();
        assert_eq!(
            op,
            mission::stats::TransformOp::Altitude {
                mode: mission::stats::AltMode::Set,
                value: 80.0
            }
        );
    }

    #[test]
    fn rejects_bad_transform_ops() {
        assert!(parse_transform(&json!({"op": {"kind": "warp"}})).is_err());
        assert!(parse_transform(&json!({"op": {"kind": "scale", "factor": 0}})).is_err());
        assert!(parse_transform(&json!({"op": {"kind": "altitude", "mode": "double"}})).is_err());
        assert!(parse_transform(&json!({})).is_err());
    }

    #[test]
    fn io_format_is_explicit_and_rejects_unknown() {
        assert_eq!(parse_io_format(&json!({"format": "kml"})).unwrap(), "kml");
        assert_eq!(parse_io_format(&json!({"format": "json"})).unwrap(), "json");
        assert!(parse_io_format(&json!({"format": "gpx"})).is_err());
        assert!(
            parse_io_format(&json!({})).is_err(),
            "缺 format 不能静默当 json"
        );
    }

    #[test]
    fn items_json_keeps_actions_without_position() {
        let items = parse_items(&json!({"items": [
            {"lat": 47.0, "lon": 8.0, "alt": 50},
            {"lat": 0, "lon": 0, "alt": 0, "command": 93}
        ]}))
        .unwrap();
        let out = items_json(&items);
        assert_eq!(out.len(), 2);
        assert_eq!(out[1]["command"], 93, "DO_ 动作不能被导出成航点或丢掉");
        assert_eq!(out[1]["lat"], 0.0);
    }
}

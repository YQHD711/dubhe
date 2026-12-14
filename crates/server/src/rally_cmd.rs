//! 集结点命令通道：类型定义、JSON ⇄ 结构转换。协议在 `gcsd`（`rally_link.rs`）。

use serde_json::{Value, json};
use tokio::sync::mpsc;

#[derive(Debug, Clone)]
pub enum RallyCmd {
    /// 读取飞控当前的集结点列表
    Download,
    /// 上传整份列表（先设 RALLY_TOTAL 再推点）
    Upload(Vec<mission::rally::RallyPoint>),
    /// 清空（RALLY_TOTAL = 0）
    Clear,
}

pub type RallyTx = mpsc::Sender<RallyCmd>;

/// 解析 `rally.upload` 的 points。字段与 `proto/rally.md` §2 同名。
///
/// `flags` 只允许单个合法枚举值（1/2/4），0 或缺省按默认 1（顺风降落）处理——
/// 0 会让 rust-mavlink 解码回执时直接 InvalidEnum 丢帧。
pub fn parse_points(v: &Value) -> Result<Vec<mission::rally::RallyPoint>, String> {
    let arr = v
        .get("points")
        .and_then(|x| x.as_array())
        .ok_or("缺 points 数组")?;
    if arr.is_empty() {
        return Err("points 为空：清空请用 rally.clear".to_string());
    }
    let mut out = Vec::with_capacity(arr.len());
    for (i, it) in arr.iter().enumerate() {
        let num = |k: &str| -> f64 {
            it.get(k)
                .and_then(|x| x.as_f64())
                .filter(|x| x.is_finite())
                .unwrap_or(0.0)
        };
        let int = |k: &str, lo: f64, hi: f64, default: f64| -> Result<f64, String> {
            let x = it.get(k).and_then(|x| x.as_f64()).unwrap_or(default);
            if !x.is_finite() || x < lo || x > hi {
                return Err(format!("points[{i}].{k} 越界：{x}（应在 {lo}..{hi}）"));
            }
            Ok(x.round())
        };
        let lat = num("lat");
        let lng = num("lng");
        let alt = int("alt", f64::from(i16::MIN), f64::from(i16::MAX), 0.0)? as i16;
        let break_alt = int("break_alt", f64::from(i16::MIN), f64::from(i16::MAX), 0.0)? as i16;
        let land_dir = int("land_dir", 0.0, 35999.0, 0.0)? as u16;
        let flags = it.get("flags").and_then(|x| x.as_u64()).unwrap_or(1) as u8;
        let p = mission::rally::RallyPoint::new(lat, lng, alt, break_alt, land_dir, flags)
            .ok_or_else(|| format!("points[{i}] 非法：经纬度越界或 flags={flags} 不在 1/2/4 内"))?;
        out.push(p);
    }
    if out.len() > mission::rally::MAX_POINTS {
        return Err(format!("集结点最多 {} 个", mission::rally::MAX_POINTS));
    }
    Ok(out)
}

pub fn points_json(points: &[mission::rally::RallyPoint]) -> Vec<Value> {
    points
        .iter()
        .map(|p| {
            json!({
                "lat": p.lat, "lng": p.lng,
                "alt": p.alt, "break_alt": p.break_alt,
                "land_dir": p.land_dir, "flags": p.flags,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_points_with_defaults() {
        let pts = parse_points(&json!({"points": [{"lat": 47.0, "lng": 8.0}]})).unwrap();
        assert_eq!(pts.len(), 1);
        assert_eq!(pts[0].flags, 1, "缺省 flags 必须是合法枚举值");
        assert_eq!(pts[0].alt, 0);
    }

    #[test]
    fn rejects_empty_and_invalid() {
        assert!(parse_points(&json!({"points": []})).is_err());
        assert!(parse_points(&json!({})).is_err());
        assert!(parse_points(&json!({"points": [{"lat": 91.0, "lng": 0.0}]})).is_err());
        assert!(parse_points(&json!({"points": [{"lat": 0.0, "lng": 0.0, "flags": 5}]})).is_err());
        assert!(
            parse_points(&json!({"points": [{"lat": 0.0, "lng": 0.0, "alt": 99999}]})).is_err()
        );
    }

    #[test]
    fn points_json_roundtrips() {
        let pts = parse_points(
            &json!({"points": [{"lat": 47.1, "lng": 8.2, "alt": 80, "break_alt": 40, "land_dir": 9000, "flags": 2}]}),
        )
        .unwrap();
        let out = points_json(&pts);
        assert_eq!(out[0]["break_alt"], 40);
        assert_eq!(out[0]["land_dir"], 9000);
        assert_eq!(out[0]["flags"], 2);
    }
}

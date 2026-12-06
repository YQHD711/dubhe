//! 任务命令通道（阶段 3）：**类型定义与转发**，协议在 `gcsd`。

use serde_json::Value;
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
}

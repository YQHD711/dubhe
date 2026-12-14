//! 任务文件与 KML 的导入导出（**纯数据转换，不碰飞控**）。
//!
//! 两种格式的职责不同，不要混：
//!
//!   * **任务文件（JSON）**：完整保存每条 mission item，包括 DO_ 系动作与
//!     param1..param4。用于「存盘 / 再打开」，必须逐字段无损。
//!   * **KML**：只表达**几何**。DO_ 系动作没有坐标，导出时会被跳过；
//!     导入时也只能得到 NAV_WAYPOINT（命令 16）。这是 KML 格式本身的边界，
//!     不是实现偷懒——把延时动作塞进 KML 只会让别的软件看不懂。
//!
//! 坐标一律是**浮点度**，与 `proto/mission.md` 一致；不做 ×1e7 换算。

use quick_xml::events::Event;
use quick_xml::reader::Reader;
use serde::{Deserialize, Serialize};

use crate::Waypoint;
use crate::stats::has_position;

/// 原生任务文件的标识。读文件时先看这个，避免把别的 JSON 当航点。
pub const MISSION_FORMAT: &str = "rgcs-mission";
pub const MISSION_VERSION: u32 = 1;

/// 单次导入的硬上限。任务文件是用户给的，不能因为一个 500 MB JSON 把进程拖死。
pub const MAX_ITEMS: usize = 10_000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MissionFile {
    pub format: String,
    pub version: u32,
    #[serde(default)]
    pub items: Vec<Waypoint>,
}

/// KML 导入结果：除了航点，还要告诉用户「跳过了多少坏坐标」。
#[derive(Debug, Clone, PartialEq)]
pub struct KmlImport {
    pub items: Vec<Waypoint>,
    pub skipped: usize,
    pub note: String,
}

/// 校验并重编号。服务端所有入口（文件、KML、后续模板）共用这一份，
/// 避免出现「任务文件能打开、模板打不开」这种口径不一致。
fn normalize(mut items: Vec<Waypoint>) -> Result<Vec<Waypoint>, String> {
    if items.len() > MAX_ITEMS {
        return Err(format!(
            "航点太多：{} 条，上限 {} 条",
            items.len(),
            MAX_ITEMS
        ));
    }
    for (i, w) in items.iter_mut().enumerate() {
        if !w.lat.is_finite() || !(-90.0..=90.0).contains(&w.lat) {
            return Err(format!("items[{i}] 纬度越界：{}", w.lat));
        }
        if !w.lon.is_finite() || !(-180.0..=180.0).contains(&w.lon) {
            return Err(format!("items[{i}] 经度越界：{}", w.lon));
        }
        if !w.alt.is_finite() {
            return Err(format!("items[{i}] 高度不是有限数"));
        }
        for (name, v) in [
            ("param1", w.param1),
            ("param2", w.param2),
            ("param3", w.param3),
            ("param4", w.param4),
        ] {
            if !v.is_finite() {
                return Err(format!("items[{i}] {name} 不是有限数"));
            }
        }
        // seq 由服务端统一重编：文件里的 seq 只作参考，不能信。
        w.seq = i as u16;
    }
    Ok(items)
}

/// 生成原生任务文件（完整字段，含 DO_ 动作）。
pub fn export_json(items: &[Waypoint]) -> Result<String, String> {
    let file = MissionFile {
        format: MISSION_FORMAT.to_string(),
        version: MISSION_VERSION,
        items: items.to_vec(),
    };
    serde_json::to_string_pretty(&file).map_err(|e| format!("任务文件序列化失败：{e}"))
}

/// 读取原生任务文件。拒绝别的 JSON、拒绝越界坐标、拒绝超量。
pub fn import_json(text: &str) -> Result<Vec<Waypoint>, String> {
    let file: MissionFile =
        serde_json::from_str(text).map_err(|e| format!("任务文件解析失败：{e}"))?;
    if file.format != MISSION_FORMAT {
        return Err(format!(
            "不是 RGCS 任务文件（format={}，期望 {}）",
            file.format, MISSION_FORMAT
        ));
    }
    if file.version != MISSION_VERSION {
        return Err(format!(
            "不支持的任务文件版本：{}（当前支持 {}）",
            file.version, MISSION_VERSION
        ));
    }
    normalize(file.items)
}

/// 生成 KML。只导出带坐标的航点；一个都没有时明确报错，而不是给一个空文件。
pub fn export_kml(items: &[Waypoint]) -> Result<String, String> {
    let pts: Vec<&Waypoint> = items
        .iter()
        .filter(|w| has_position(w.command))
        .filter(|w| w.lat.is_finite() && w.lon.is_finite() && w.alt.is_finite())
        .collect();

    if pts.is_empty() {
        return Err("任务里没有带坐标的航点；KML 只能表示几何，DO_ 动作请用任务文件保存".into());
    }

    let mut out = String::with_capacity(256 + pts.len() * 160);
    out.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    out.push_str("<kml xmlns=\"http://www.opengis.net/kml/2.2\">\n");
    out.push_str("  <Document>\n");
    out.push_str("    <name>RGCS Mission</name>\n");
    out.push_str(
        "    <description>Exported by RGCS. Altitude is stored as-is (frame-dependent).</description>\n",
    );

    // 每个航点一个 Placemark：导入时优先读这些点，顺序就是任务顺序。
    for (i, w) in pts.iter().enumerate() {
        out.push_str("    <Placemark>\n");
        out.push_str(&format!("      <name>WP {}</name>\n", i + 1));
        out.push_str("      <Point>\n");
        out.push_str(&format!(
            "        <coordinates>{:.7},{:.7},{:.1}</coordinates>\n",
            w.lon, w.lat, w.alt
        ));
        out.push_str("      </Point>\n");
        out.push_str("    </Placemark>\n");
    }

    // 再画一条航线。导入时如果已经读到 Placemark，就忽略这条 LineString，
    // 否则同一次导出会被导入成「每点两份」。
    out.push_str("    <Placemark>\n");
    out.push_str("      <name>Route</name>\n");
    out.push_str("      <LineString>\n");
    out.push_str("        <tessellate>1</tessellate>\n");
    out.push_str("        <coordinates>");
    for (i, w) in pts.iter().enumerate() {
        if i > 0 {
            out.push(' ');
        }
        out.push_str(&format!("{:.7},{:.7},{:.1}", w.lon, w.lat, w.alt));
    }
    out.push_str("</coordinates>\n");
    out.push_str("      </LineString>\n");
    out.push_str("    </Placemark>\n");
    out.push_str("  </Document>\n");
    out.push_str("</kml>\n");
    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum CoordKind {
    None,
    /// `<coordinates>lon,lat[,alt] ...</coordinates>`
    Comma,
    /// `<gx:coord>lon lat alt</gx:coord>`
    Space,
}

fn parse_float(s: &str) -> Option<f64> {
    let v = s.trim().parse::<f64>().ok()?;
    v.is_finite().then_some(v)
}

/// 解析一段坐标文本，返回合法元组。坏元组只计数，不整体失败——
/// 真实 KML 里经常混着 `0,0,0` 或空行，整份拒掉会让用户没法用。
fn parse_coords(text: &str, kind: CoordKind, out: &mut Vec<(f64, f64, f64)>, skipped: &mut usize) {
    match kind {
        CoordKind::None => {}
        CoordKind::Space => {
            let parts: Vec<&str> = text.split_whitespace().collect();
            if parts.len() < 2 {
                *skipped += 1;
                return;
            }
            let lon = parse_float(parts[0]);
            let lat = parse_float(parts[1]);
            let alt = parts.get(2).and_then(|s| parse_float(s)).unwrap_or(0.0);
            match (lon, lat) {
                (Some(lon), Some(lat))
                    if (-180.0..=180.0).contains(&lon) && (-90.0..=90.0).contains(&lat) =>
                {
                    out.push((lon, lat, alt));
                }
                _ => *skipped += 1,
            }
        }
        CoordKind::Comma => {
            for tuple in text.split_whitespace() {
                let parts: Vec<&str> = tuple.split(',').collect();
                if parts.len() < 2 {
                    *skipped += 1;
                    continue;
                }
                let lon = parse_float(parts[0]);
                let lat = parse_float(parts[1]);
                let alt = parts.get(2).and_then(|s| parse_float(s)).unwrap_or(0.0);
                match (lon, lat) {
                    (Some(lon), Some(lat))
                        if (-180.0..=180.0).contains(&lon) && (-90.0..=90.0).contains(&lat) =>
                    {
                        out.push((lon, lat, alt));
                    }
                    _ => *skipped += 1,
                }
            }
        }
    }
}

/// 解析 KML。支持：
///   * 普通 `<Placemark><Point><coordinates>lon,lat,alt</coordinates>`
///   * 没有 Placemark、只有 `<LineString><coordinates>...` 的航线文件
///   * `<gx:Track><gx:coord>lon lat alt</gx:coord>`（Google Earth 轨迹）
///
/// 优先级：Placemark 点 > LineString > gx:Track。这样读自己导出的文件时
/// 不会把「点 + 航线」读成两份。
pub fn import_kml(text: &str) -> Result<KmlImport, String> {
    let mut reader = Reader::from_str(text);
    // **不要 trim_text**：坐标文本可能被拆成多个 Text 事件，
    // 去掉片段两端的空格会把两个元组粘成一个。
    reader.config_mut().trim_text(false);
    reader.config_mut().expand_empty_elements = false;

    let mut in_point = false;
    let mut in_line = false;
    let mut in_gx_track = false;
    let mut reading = CoordKind::None;
    let mut buf = String::new();

    let mut points: Vec<(f64, f64, f64)> = Vec::new();
    let mut line: Vec<(f64, f64, f64)> = Vec::new();
    let mut track: Vec<(f64, f64, f64)> = Vec::new();
    let mut skipped = 0usize;

    loop {
        match reader.read_event() {
            Ok(Event::Eof) => break,
            Ok(Event::Start(e)) => match e.local_name().as_ref() {
                "Point" => in_point = true,
                "LineString" => in_line = true,
                "Track" => in_gx_track = true,
                "coordinates" => {
                    reading = CoordKind::Comma;
                    buf.clear();
                }
                "coord" => {
                    reading = CoordKind::Space;
                    buf.clear();
                }
                _ => {}
            },
            Ok(Event::End(e)) => match e.local_name().as_ref() {
                "Point" => in_point = false,
                "LineString" => in_line = false,
                "Track" => in_gx_track = false,
                "coordinates" | "coord" => {
                    if reading != CoordKind::None {
                        let target = if in_point {
                            &mut points
                        } else if in_line {
                            &mut line
                        } else if in_gx_track {
                            &mut track
                        } else {
                            // 没有上下文的 <coordinates>：按点处理，总比丢掉好。
                            &mut points
                        };
                        parse_coords(&buf, reading, target, &mut skipped);
                    }
                    reading = CoordKind::None;
                    buf.clear();
                }
                _ => {}
            },
            Ok(Event::Text(t)) => {
                if reading != CoordKind::None {
                    let raw = t.into_inner();
                    match quick_xml::escape::unescape(&raw) {
                        Ok(s) => buf.push_str(&s),
                        Err(_) => {
                            // 实体坏了就跳过这一段，不让整份 KML 失败。
                            skipped += 1;
                        }
                    }
                }
            }
            Ok(Event::CData(t)) => {
                if reading != CoordKind::None {
                    buf.push_str(&t.into_inner());
                }
            }
            Ok(_) => {}
            Err(e) => return Err(format!("KML 解析失败：{e}")),
        }
    }

    let line_present = !line.is_empty();
    let (coords, source) = if !points.is_empty() {
        (points, "Placemark")
    } else if line_present {
        (line, "LineString")
    } else if !track.is_empty() {
        (track, "gx:Track")
    } else {
        return Err("KML 里没有可用的 <coordinates> 坐标".into());
    };

    let items: Vec<Waypoint> = coords
        .iter()
        .enumerate()
        .map(|(i, &(lon, lat, alt))| Waypoint {
            seq: i as u16,
            command: 16,
            // 相对 home 高度，与本项目上传默认一致；KML 没有 frame 概念。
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
        })
        .collect();

    let mut note = format!("从 {source} 导入 {} 个航点", items.len());
    if skipped > 0 {
        note.push_str(&format!("；跳过 {skipped} 个无效坐标"));
    }
    if source == "Placemark" && line_present {
        note.push_str("；LineString 已忽略（避免同一条航线被读成两份）");
    }

    Ok(KmlImport {
        items,
        skipped,
        note,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn json_roundtrip_keeps_actions_and_params() {
        let mut a = wp(0, 16, 47.0, 8.0, 50.0);
        a.param1 = 3.0;
        a.param2 = 2.0;
        let b = wp(1, 93, 0.0, 0.0, 0.0); // 延时动作，没有坐标
        let text = export_json(&[a.clone(), b.clone()]).unwrap();
        let back = import_json(&text).unwrap();
        assert_eq!(back.len(), 2);
        assert_eq!(back[0].command, 16);
        assert_eq!(back[0].param1, 3.0);
        assert_eq!(back[1].command, 93);
        assert_eq!(back[1].seq, 1);
    }

    #[test]
    fn json_rejects_wrong_format_and_version() {
        let bad = r#"{"format":"other","version":1,"items":[]}"#;
        assert!(import_json(bad).is_err());
        let bad = r#"{"format":"rgcs-mission","version":99,"items":[]}"#;
        assert!(import_json(bad).is_err());
    }

    #[test]
    fn json_rejects_out_of_range_and_non_finite() {
        let text = r#"{"format":"rgcs-mission","version":1,"items":[
            {"seq":0,"command":16,"frame":6,"lat":91,"lon":0,"alt":0,
             "param1":0,"param2":0,"param3":0,"param4":0,
             "current":false,"autocontinue":true}
        ]}"#;
        assert!(import_json(text).is_err());
    }

    #[test]
    fn kml_export_skips_actions_without_position() {
        let text = export_kml(&[wp(0, 16, 47.0, 8.0, 50.0), wp(1, 93, 0.0, 0.0, 0.0)]).unwrap();
        assert_eq!(
            text.matches("<Placemark>").count(),
            2,
            "一个航点 + 一条航线"
        );
        assert_eq!(text.matches("<Point>").count(), 1);
        assert!(text.contains("8.0000000,47.0000000,50.0"));
        assert!(!text.contains("0.0000000,0.0000000,0.0</coordinates>"));
    }

    #[test]
    fn kml_export_without_positions_is_an_error_not_empty_file() {
        assert!(export_kml(&[wp(0, 93, 0.0, 0.0, 0.0)]).is_err());
    }

    #[test]
    fn kml_import_uses_placemarks_and_ignores_linestring() {
        let text = r#"<?xml version="1.0"?>
        <kml xmlns="http://www.opengis.net/kml/2.2"><Document>
          <Placemark><Point><coordinates>8.0,47.0,50</coordinates></Point></Placemark>
          <Placemark><Point><coordinates>8.001,47.001,60</coordinates></Point></Placemark>
          <Placemark><LineString><coordinates>8.0,47.0,50 8.001,47.001,60</coordinates></LineString></Placemark>
        </Document></kml>"#;
        let out = import_kml(text).unwrap();
        assert_eq!(out.items.len(), 2, "点优先，LineString 不能再算一遍");
        assert!((out.items[1].lat - 47.001).abs() < 1e-9);
        assert_eq!(out.items[0].seq, 0);
        assert_eq!(out.items[0].command, 16);
        assert!(out.note.contains("LineString 已忽略"));
    }

    #[test]
    fn kml_import_falls_back_to_linestring() {
        let text = r#"<kml><Document><Placemark><LineString>
          <coordinates>
            8.0,47.0,50
            8.001,47.001,60
          </coordinates>
        </LineString></Placemark></Document></kml>"#;
        let out = import_kml(text).unwrap();
        assert_eq!(out.items.len(), 2);
        assert_eq!(out.items[1].alt, 60.0);
    }

    #[test]
    fn kml_import_handles_namespace_prefix_and_bad_tuples() {
        let text = r#"<kml:Document><kml:Placemark><kml:Point>
          <kml:coordinates>8.0,47.0,50 999,0,0 bad 8.1,47.1</kml:coordinates>
        </kml:Point></kml:Placemark></kml:Document>"#;
        let out = import_kml(text).unwrap();
        assert_eq!(out.items.len(), 2, "一个越界 + 一个坏元组被跳过");
        assert_eq!(out.skipped, 2);
        assert_eq!(out.items[1].alt, 0.0, "缺高度按 0");
    }

    #[test]
    fn kml_import_rejects_empty() {
        assert!(import_kml("<kml><Document></Document></kml>").is_err());
    }

    #[test]
    fn normalize_rejects_too_many_items() {
        let items: Vec<Waypoint> = (0..=MAX_ITEMS)
            .map(|i| wp(i as u16, 16, 47.0, 8.0, 50.0))
            .collect();
        assert!(normalize(items).is_err());
    }
}

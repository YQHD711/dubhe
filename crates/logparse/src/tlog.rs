//! `.tlog` 解析（阶段 4 的另一半）。
//!
//! ## 与 DataFlash 的区别
//!
//! | | `.bin`（DataFlash） | `.tlog` |
//! |---|---|---|
//! | 谁写的 | 飞控自己 | **地面站**（MP / MAVProxy / 我们） |
//! | 内容 | 飞控内部日志消息 | 链路上**收到和发出的每一帧 MAVLink** |
//! | 格式 | 2009 年的 FMT 体系 | 8 字节大端时间戳 + 一个完整 MAVLink 帧 |
//!
//! 所以 `.tlog` 能回答"当时地面站到底看到了什么"，而 `.bin` 回答"飞控内部发生了什么"。
//! 排查"显示异常但飞控正常"这类问题时，只有 `.tlog` 有用。
//!
//! ## 时间戳
//!
//! 每条记录 = **大端 u64 微秒（Unix 时间）** + 帧。这是 QGC/MAVProxy `--out=file.tlog` 的约定。
//! 注意它不是 `time_boot_ms`——`.tlog` 的时间是**墙钟**，因为写它的是地面站。

use std::path::Path;

use mav_core::MavMessage;
use mav_core::mavlink::Message as _;
use mav_core::{MavlinkVersion, mavlink::MavHeader};

use crate::error::LogError;

/// 一条 tlog 记录。
#[derive(Debug, Clone)]
pub struct TlogEntry {
    /// Unix 微秒（大端读出来的原值）
    pub time_us: u64,
    /// 消息名（`MavMessage` 的变体名，如 `ATTITUDE`）
    pub name: String,
    /// 该消息的字段（原始单位，与 wire 上一致）
    pub fields: Vec<(String, String)>,
}

/// 解析结果。
#[derive(Debug, Default)]
pub struct Tlog {
    pub entries: Vec<TlogEntry>,
    /// 尾部残留字节（掉电截断，正常现象）
    pub trailing_bytes: usize,
}

impl Tlog {
    pub fn count_of(&self, name: &str) -> usize {
        self.entries.iter().filter(|e| e.name == name).count()
    }

    /// 消息名 → 条数，按条数降序。
    pub fn counts(&self) -> Vec<(String, usize)> {
        let mut m: std::collections::BTreeMap<&str, usize> = std::collections::BTreeMap::new();
        for e in &self.entries {
            *m.entry(e.name.as_str()).or_insert(0) += 1;
        }
        let mut v: Vec<(String, usize)> = m.into_iter().map(|(k, n)| (k.to_string(), n)).collect();
        v.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
        v
    }

    /// 取某条消息某个字段的序列 `[(time_us, value)]`。
    ///
    /// `fields` 里的值是字符串（`.tlog` 的字段是 wire 上的原始值），
    /// 这里尽力转成 f64；转不了就跳过那一条。
    pub fn series(&self, msg: &str, field: &str) -> Vec<(u64, f64)> {
        let want = field.to_ascii_lowercase();
        self.entries
            .iter()
            .filter(|e| e.name == msg)
            .filter_map(|e| {
                e.fields
                    .iter()
                    .find(|(k, _)| k.to_ascii_lowercase() == want)
                    .and_then(|(_, v)| v.parse::<f64>().ok())
                    .map(|v| (e.time_us, v))
            })
            .collect()
    }
}

/// 解析 `.tlog`。
pub fn parse_file(path: &Path) -> Result<Tlog, LogError> {
    let bytes = std::fs::read(path).map_err(|source| LogError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    Ok(parse_bytes(&bytes))
}

pub fn parse_bytes(buf: &[u8]) -> Tlog {
    let mut out = Tlog::default();
    let mut pos = 0usize;

    while pos + 8 <= buf.len() {
        let time_us = u64::from_be_bytes(buf[pos..pos + 8].try_into().expect("8 bytes"));
        pos += 8;
        if pos >= buf.len() {
            out.trailing_bytes = 0;
            break;
        }

        // **不能用 MavlinkReader 来推进位置**：它内部有 read-ahead 缓冲，
        // get_ref().len() 反映的是"还没被吞进缓冲的字节"，不是"这一帧消费了多少"。
        // 用它算 consumed 会让 pos 一次跳过几十条记录（实测：95 KB 的 tlog 只解析出 6 条）。
        //
        // 所以这里按帧头自己算长度——与 transport 的 replay_tlog 同一套算法。
        // header 目前用不到（tlog 的 sysid/compid 不影响解析），
        // 但 frame_layout 返回它是为了将来做"按来源过滤"，所以先算出来。
        let Some((frame_len, version, _header, msgid, payload_range)) = frame_layout(&buf[pos..])
        else {
            out.trailing_bytes = buf.len() - pos;
            break;
        };
        if pos + frame_len > buf.len() {
            out.trailing_bytes = buf.len() - pos;
            break;
        }

        let payload = &buf[pos + payload_range.0..pos + payload_range.1];
        match MavMessage::parse(version, msgid, payload) {
            Ok(msg) => {
                out.entries.push(TlogEntry {
                    time_us,
                    name: msg.message_name().to_string(),
                    fields: message_fields(&msg),
                });
                pos += frame_len;
            }
            Err(_) => {
                // 帧长度对得上但 payload 解不出（未知 msgid）：跳过这一帧继续
                pos += frame_len;
            }
        }
    }
    if pos >= buf.len() {
        out.trailing_bytes = 0;
    }
    out
}

/// 一个 MAVLink 帧的布局：`(帧总长, 版本, header, msgid, payload 相对本帧起点的 (start, end))`。
type FrameLayout = (usize, MavlinkVersion, MavHeader, u32, (usize, usize));

/// 按帧头解析出一个 MAVLink 帧的布局。
fn frame_layout(buf: &[u8]) -> Option<FrameLayout> {
    let stx = *buf.first()?;
    match stx {
        // v1: stx len seq sysid compid msgid [payload] crc16
        0xFE => {
            if buf.len() < 6 {
                return None;
            }
            let len = usize::from(buf[1]);
            let total = 1 + 5 + len + 2;
            if buf.len() < total {
                return None;
            }
            let header = MavHeader {
                system_id: u32::from(buf[3]),
                component_id: buf[4],
                sequence: buf[2],
            };
            Some((
                total,
                MavlinkVersion::V1,
                header,
                u32::from(buf[5]),
                (6, 6 + len),
            ))
        }
        // v2: stx len incompat compat seq sysid compid msgid(3) [payload] crc16 [sig 13]
        0xFD => {
            if buf.len() < 10 {
                return None;
            }
            let len = usize::from(buf[1]);
            let incompat = buf[2];
            let signed = incompat & 0x01 != 0;
            let sig = if signed { 13 } else { 0 };
            let total = 1 + 9 + len + 2 + sig;
            if buf.len() < total {
                return None;
            }
            let header = MavHeader {
                system_id: u32::from(buf[5]),
                component_id: buf[6],
                sequence: buf[4],
            };
            let msgid = u32::from_le_bytes([buf[7], buf[8], buf[9], 0]);
            Some((total, MavlinkVersion::V2, header, msgid, (10, 10 + len)))
        }
        _ => None,
    }
}

/// 把消息摊平成 `(字段名, 值字符串)`。
///
/// 与 Raw 面板同一套思路：**原始单位、原始字段名**。不做任何归一化——
/// 用户拿它去对照 MAVLink 文档，改了单位就对不上了。
fn message_fields(msg: &MavMessage) -> Vec<(String, String)> {
    let Ok(v) = serde_json::to_value(msg) else {
        return Vec::new();
    };
    let Some(obj) = v.as_object() else {
        return Vec::new();
    };
    obj.iter()
        .filter(|(k, _)| k.as_str() != "type")
        .map(|(k, val)| {
            let s = match val {
                serde_json::Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            (k.clone(), s)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_buffer_is_empty_tlog() {
        let t = parse_bytes(&[]);
        assert!(t.entries.is_empty());
        assert_eq!(t.trailing_bytes, 0);
    }

    #[test]
    fn garbage_before_frame_is_counted_as_trailing() {
        // 8 字节时间戳 + 垃圾：读不出帧，应记为残留而不是 panic
        let mut buf = 1234u64.to_be_bytes().to_vec();
        buf.extend_from_slice(&[0xff, 0xff, 0xff, 0xff]);
        let t = parse_bytes(&buf);
        assert!(t.entries.is_empty());
        assert!(t.trailing_bytes > 0, "残留字节数应被记录");
    }
}

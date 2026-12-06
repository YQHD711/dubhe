//! DataFlash 字节流 → 结构化记录。
//!
//! 解析策略（为什么这样做）：
//! 1. **按记录边界走，不按文本行**。二进制流里 0x0A/0x0D 到处都是，按行切
//!    第一天就会崩。记录边界只有一个来源：3 字节头 + FMT 声明的长度。
//! 2. **FMT 是唯一真相**。遇到未定义 type 时长度未知，只能前进 1 字节并靠
//!    魔数重新对齐；遇到已知 type 就整条跳过，绝不让一条坏记录带偏后续。
//! 3. **不 panic**。任何越界都在切片前检查；解析失败只记统计。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Instant;

use crate::error::{LogError, Result};
use crate::format::{
    FMT_RECORD_LEN, FieldValue, Format, HEAD_BYTE1, HEAD_BYTE2, HEADER_LEN, TYPE_FMT, parse_value,
};

/// 一条数据记录（不含 FMT）。
///
/// 为什么只存"指向 blob 的窗口"而不是把字段展开成 HashMap：3~5 MB 的日志
/// 轻松十几万条记录，一次性展开成字段表会吃掉几百 MB。字段按需解析，
/// 既省内存又不牺牲 API 便利性。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Message {
    /// 消息 type（= 该 FMT 定义的 msgid）。
    pub type_id: u8,
    /// 时间戳，已统一换算成微秒（TimeMS 会 ×1000）。
    pub time_us: u64,
    /// 在 LogFile 载荷缓冲里的起始偏移（含 3 字节头）。
    pub start: u32,
    /// 记录总长度（含 3 字节头），等于 FMT 声明的 length。
    pub len: u16,
}

/// 解析统计。真实日志里的"不完美"都记在这里，方便报告里说清楚。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParseStats {
    /// 成功识别的记录总数（含 FMT）。
    pub total_records: u64,
    /// FMT 记录数。
    pub fmt_records: u64,
    /// 数据记录数。
    pub data_records: u64,
    /// 因找不到记录头而丢弃的字节数（数据损坏 / 掉电截断留下的空洞）。
    pub resync_bytes: u64,
    /// 遇到没有 FMT 定义的 type 的次数。
    pub unknown_type: u64,
    /// 末尾不完整记录 / 数据记录声明的长度越过缓冲区末尾的次数。
    pub truncated: u64,
    /// FMT 记录自身损坏（载荷不足）的次数。
    pub malformed_fmt: u64,
    /// 格式串推导长度与 FMT 声明长度不一致的记录数。
    pub length_mismatch: u64,
    /// 第一次发生"失步/截断"的字节偏移。定位损坏点用：如果它落在文件末尾，
    /// 说明只是掉电截断；如果落在中间，说明 SD 卡有坏块或日志被覆盖过。
    pub first_desync_at: Option<u64>,
}

impl ParseStats {
    fn note_desync(&mut self, at: usize) {
        self.first_desync_at.get_or_insert(at as u64);
    }
}

/// 一个解析出来的日志文件。
#[derive(Debug, Default)]
pub struct LogFile {
    /// FMT 表（按出现顺序）。
    pub formats: Vec<Format>,
    /// 数据记录（按文件顺序）。
    pub messages: Vec<Message>,
    /// 所有数据记录的原始字节（不含 FMT 记录），Message.start 指向这里。
    blob: Vec<u8>,
    pub stats: ParseStats,
    /// 解析耗时（仅 parse_file 填充；parse_bytes 由调用方自己计时）。
    pub elapsed: Option<std::time::Duration>,
}

impl LogFile {
    /// 消息 type → 格式。
    pub fn format_by_id(&self, type_id: u8) -> Option<&Format> {
        self.formats.iter().find(|f| f.type_id == type_id)
    }

    /// 消息名 → 格式。
    pub fn format_by_name(&self, name: &str) -> Option<&Format> {
        self.formats.iter().find(|f| f.name == name)
    }

    /// 某条消息的格式。
    pub fn format_of(&self, msg: &Message) -> Option<&Format> {
        self.format_by_id(msg.type_id)
    }

    /// 某条消息的原始字节（含 3 字节头）。
    pub fn payload(&self, msg: &Message) -> &[u8] {
        let s = msg.start as usize;
        &self.blob[s..s + msg.len as usize]
    }

    /// 按消息名统计记录条数。名字不存在返回 0。
    pub fn count_of(&self, name: &str) -> usize {
        match self.format_by_name(name) {
            Some(f) => self.count_of_type(f.type_id),
            None => 0,
        }
    }

    /// 按 type 统计记录条数。
    pub fn count_of_type(&self, type_id: u8) -> usize {
        self.messages
            .iter()
            .filter(|m| m.type_id == type_id)
            .count()
    }

    /// 只列出实际有记录的消息名，按出现次数降序。
    pub fn message_counts(&self) -> Vec<(String, usize)> {
        let mut counts: HashMap<u8, usize> = HashMap::new();
        for m in &self.messages {
            *counts.entry(m.type_id).or_insert(0) += 1;
        }
        let mut out: Vec<(String, usize)> = counts
            .into_iter()
            .filter_map(|(t, c)| self.format_by_id(t).map(|f| (f.name.clone(), c)))
            .collect();
        out.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        out
    }

    /// 取一条消息里某个字段的值。字段不存在（或该格式不可解析）返回 None。
    pub fn field(&self, msg: &Message, field: &str) -> Option<FieldValue> {
        let fmt = self.format_of(msg)?;
        let idx = fmt.field_index(field)?;
        let layout = &fmt.fields[idx];
        let rec = self.payload(msg);
        let start = layout.offset as usize;
        let end = start + layout.kind.size() as usize;
        if end > rec.len() {
            return None;
        }
        Some(parse_value(layout.kind, &rec[start..end]))
    }

    /// 把一条消息展开成（字段名, 值）列表。调试与导出用。
    pub fn fields_of(&self, msg: &Message) -> Vec<(&str, FieldValue)> {
        let Some(fmt) = self.format_of(msg) else {
            return Vec::new();
        };
        let rec = self.payload(msg);
        fmt.fields
            .iter()
            .filter_map(|f| {
                let s = f.offset as usize;
                let e = s + f.kind.size() as usize;
                if e > rec.len() {
                    return None;
                }
                Some((f.name.as_str(), parse_value(f.kind, &rec[s..e])))
            })
            .collect()
    }

    /// 取某消息某字段的时间序列：(time_us, value)。
    ///
    /// 时间统一用微秒，来源是该消息自己的 TimeUS/TimeMS 字段——不同消息的
    /// 采样率不同，用全局时间轴对齐是使用方的责任，这里不做插值。
    pub fn series(&self, msg: &str, field: &str) -> Vec<(u64, f64)> {
        let Some(fmt) = self.format_by_name(msg) else {
            return Vec::new();
        };
        let Some(idx) = fmt.field_index(field) else {
            return Vec::new();
        };
        let layout = &fmt.fields[idx];
        if layout.kind.is_bytes() {
            return Vec::new();
        }
        let start = layout.offset as usize;
        let end = start + layout.kind.size() as usize;
        let type_id = fmt.type_id;

        let mut out = Vec::new();
        for m in &self.messages {
            if m.type_id != type_id {
                continue;
            }
            let rec = self.payload(m);
            if end > rec.len() {
                continue;
            }
            if let Some(v) = parse_value(layout.kind, &rec[start..end]).as_f64() {
                // 时间直接用解析阶段算好的 m.time_us：那里已经按 TimeUS/TimeMS
                // 换算到微秒，这里再算一遍只会引入两条不一致的代码路径。
                out.push((m.time_us, v));
            }
        }
        out
    }

    /// 记录总数（含 FMT）。
    pub fn record_count(&self) -> usize {
        self.messages.len() + self.stats.fmt_records as usize
    }

    pub fn is_empty(&self) -> bool {
        self.messages.is_empty() && self.formats.is_empty()
    }

    /// 解析时有无法解释的字节（失步、未知 type、截断）。报告里必须点名。
    pub fn has_problems(&self) -> bool {
        self.stats.resync_bytes > 0
            || self.stats.unknown_type > 0
            || self.stats.truncated > 0
            || self.stats.malformed_fmt > 0
            || self.stats.length_mismatch > 0
    }
}

/// 从内存缓冲区解析。3~5 MB 的日志一次读进内存即可；记录边界依然逐条走。
pub fn parse_bytes(buf: &[u8]) -> Result<LogFile> {
    let mut lf = LogFile::default();
    // type → formats 下标。用 HashMap 是因为数据记录的热路径上每次都要查，
    // 线性扫格式表在几万条记录时会明显变慢。
    let mut index: HashMap<u8, usize> = HashMap::new();

    let mut i = 0usize;
    while i < buf.len() {
        // ---- 1) 对齐到记录头 ----
        if i + HEADER_LEN > buf.len() {
            lf.stats.resync_bytes += (buf.len() - i) as u64;
            lf.stats.note_desync(i);
            break;
        }
        if buf[i] != HEAD_BYTE1 || buf[i + 1] != HEAD_BYTE2 {
            let from = i;
            match find_header(buf, i + 1) {
                Some(next) => {
                    lf.stats.resync_bytes += (next - from) as u64;
                    lf.stats.note_desync(from);
                    i = next;
                }
                None => {
                    lf.stats.resync_bytes += (buf.len() - from) as u64;
                    lf.stats.note_desync(from);
                    i = buf.len();
                }
            }
            continue;
        }

        let type_id = buf[i + 2];

        // ---- 2) FMT：定义格式 ----
        if type_id == TYPE_FMT {
            if i + FMT_RECORD_LEN > buf.len() {
                lf.stats.truncated += 1;
                lf.stats.resync_bytes += (buf.len() - i) as u64;
                lf.stats.note_desync(i);
                break;
            }
            let payload = &buf[i + HEADER_LEN..i + FMT_RECORD_LEN];
            match Format::from_fmt_payload(payload) {
                Ok(f) => {
                    lf.stats.fmt_records += 1;
                    lf.stats.total_records += 1;
                    match index.get(&f.type_id).copied() {
                        Some(pos) => lf.formats[pos] = f,
                        None => {
                            index.insert(f.type_id, lf.formats.len());
                            lf.formats.push(f);
                        }
                    }
                }
                Err(_) => lf.stats.malformed_fmt += 1,
            }
            i += FMT_RECORD_LEN;
            continue;
        }

        // ---- 3) 数据记录：长度只能来自 FMT ----
        let Some(&pos) = index.get(&type_id) else {
            // 没有 FMT 定义 = 长度未知。只前进 1 字节，让下一轮用魔数重新对齐。
            // 硬猜长度是这一类解析器最常见的崩溃来源。
            lf.stats.unknown_type += 1;
            i += 1;
            continue;
        };

        let (length, consistent) = {
            let f = &lf.formats[pos];
            (f.length as usize, f.length_is_consistent())
        };
        if length < HEADER_LEN + 1 {
            // FMT 声明的长度连头都不够，必然坏：跳过 1 字节重新对齐
            lf.stats.unknown_type += 1;
            i += 1;
            continue;
        }
        if i + length > buf.len() {
            lf.stats.truncated += 1;
            lf.stats.resync_bytes += (buf.len() - i) as u64;
            lf.stats.note_desync(i);
            break;
        }
        if !consistent {
            lf.stats.length_mismatch += 1;
        }

        let rec = &buf[i..i + length];
        let time_us = {
            let f = &lf.formats[pos];
            match f.time_field {
                Some(ti) => {
                    let layout = &f.fields[ti];
                    let s = layout.offset as usize;
                    let e = s + layout.kind.size() as usize;
                    if e <= rec.len() {
                        match parse_value(layout.kind, &rec[s..e]) {
                            FieldValue::I64(v) => (v.max(0) as u64) * f.time_scale,
                            FieldValue::F64(v) => (v.max(0.0) as u64) * f.time_scale,
                            FieldValue::Bytes(_) => 0,
                        }
                    } else {
                        0
                    }
                }
                None => 0,
            }
        };

        let start = lf.blob.len() as u32;
        lf.blob.extend_from_slice(rec);
        lf.messages.push(Message {
            type_id,
            time_us,
            start,
            len: length as u16,
        });
        lf.stats.data_records += 1;
        lf.stats.total_records += 1;
        i += length;
    }

    if lf.formats.is_empty() && lf.messages.is_empty() {
        return Err(LogError::NotDataFlash { scanned: buf.len() });
    }
    Ok(lf)
}

/// 从文件解析，并记录耗时。
pub fn parse_file(path: &Path) -> Result<LogFile> {
    let t0 = Instant::now();
    let buf = std::fs::read(path).map_err(|source| LogError::Io {
        path: PathBuf::from(path),
        source,
    })?;
    let mut lf = parse_bytes(&buf)?;
    lf.elapsed = Some(t0.elapsed());
    Ok(lf)
}

/// 从 from 开始找下一个 0xA3 0x95 记录头。
fn find_header(buf: &[u8], from: usize) -> Option<usize> {
    if from + 1 > buf.len() {
        return None;
    }
    let mut i = from;
    while i + 1 < buf.len() {
        if buf[i] == HEAD_BYTE1 && buf[i + 1] == HEAD_BYTE2 {
            return Some(i);
        }
        i += 1;
    }
    None
}

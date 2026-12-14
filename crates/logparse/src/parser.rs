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

/// 日志来自哪个固件/哪个写入方。决定「这份日志能说明什么」。
///
/// 三种格式的内容与可信度完全不同（见 docs/PITFALLS 与 proto/log.md）：
///
/// * `DataFlash` —— ArduPilot 飞控自己写的 `.bin`，飞控内部视角；
/// * `Ulog` —— PX4 飞控自己写的 `.ulg`，飞控内部视角（另一套格式）；
/// * `Tlog` —— **地面站**写的 `.tlog`，链路视角（回答"当时界面看到了什么"）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum FileKind {
    #[default]
    DataFlash,
    Ulog,
    Tlog,
}

impl FileKind {
    /// 契约字符串（proto/log.md 的 `kind` 字段）。
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DataFlash => "dataflash",
            Self::Ulog => "ulog",
            Self::Tlog => "tlog",
        }
    }

    /// 这套日志对应的飞控固件家族。
    pub const fn autopilot(self) -> &'static str {
        match self {
            Self::DataFlash => "ArduPilot",
            Self::Ulog => "PX4",
            // tlog 里没有"谁写的"信息，只能说什么都可能。不要猜。
            Self::Tlog => "unknown",
        }
    }
}

/// 一条文本事件（ArduPilot 的 `MSG`、PX4 的 `L` 记录）。
///
/// 为什么单独抽出来：这两类记录是**人写给排查的人看的**，不是数值曲线。
/// 混进 series 里没有意义，而"发生过哪些告警/错误"恰恰是打开日志后第一个问题。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextEvent {
    pub time_us: u64,
    pub level: EventLevel,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum EventLevel {
    Info,
    Warn,
    Error,
}

impl EventLevel {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Info => "info",
            Self::Warn => "warn",
            Self::Error => "error",
        }
    }
}

/// 一条参数样本（时间 + 参数名 + 值）。
///
/// 与 `params`（最终快照）的区别：这里保留**每次出现**，用于回答
/// 「这次飞行里哪些参数被改过、什么时候改的」。DataFlash 来自 `PARM` 记录，
/// tlog 来自 `PARAM_VALUE` 消息；ULog 的 `P` 记录只有初始快照（没有时间）。
#[derive(Debug, Clone, PartialEq)]
pub struct ParamSample {
    /// 微秒（DataFlash/ULog 为开机时间，tlog 为墙钟）
    pub time_us: u64,
    pub name: String,
    pub value: f64,
}

/// 一条数据记录（不含 FMT）。
///
/// 为什么只存"指向 blob 的窗口"而不是把字段展开成 HashMap：3~5 MB 的日志
/// 轻松十几万条记录，一次性展开成字段表会吃掉几百 MB。字段按需解析，
/// 既省内存又不牺牲 API 便利性。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Message {
    /// 消息 type（= 该 FMT 定义的 msgid / ULog 的 msg_id）。
    pub type_id: u16,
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
    /// 这份日志来自哪种格式/哪个写入方。
    pub kind: FileKind,
    /// FMT 表（按出现顺序）。三种格式共用同一套结构：DataFlash 的 FMT、
    /// ULog 的 `F` 记录、tlog 由消息名归纳出的字段表，最终都是"名字 + 字段布局"。
    pub formats: Vec<Format>,
    /// 数据记录（按文件顺序）。
    pub messages: Vec<Message>,
    /// 所有数据记录的原始字节（不含格式定义记录），`Message.start` 指向这里。
    ///
    /// DataFlash 的记录**含** 3 字节头（字段偏移是含头的，见 `FieldLayout::offset`）；
    /// ULog / tlog 的记录不含头（格式定义里的偏移本来就是载荷内的偏移）。
    /// 两边都靠"写的人与读的人用同一套偏移"保证正确，不做二次换算。
    blob: Vec<u8>,
    pub stats: ParseStats,
    /// 键值元信息（ULog 的 `I` 记录；DataFlash / tlog 为空）。
    pub info: Vec<(String, String)>,
    /// 参数快照（DataFlash 的 `PARM`、ULog 的 `P` 记录），按名字排序。
    pub params: Vec<(String, f64)>,
    /// 参数随时间的出现序列（按文件顺序）。见 [`ParamSample`]。
    pub param_history: Vec<ParamSample>,
    /// 文本事件（DataFlash 的 `MSG`/`ERR`、ULog 的 `L` 记录），按时间排序。
    pub text: Vec<TextEvent>,
    /// 解析耗时（仅 `parse_file` 填充；`parse_bytes` 由调用方自己计时）。
    pub elapsed: Option<std::time::Duration>,
}

impl LogFile {
    /// 建一个空日志供其它格式的解析器（ULog / tlog）填充。
    pub fn with_kind(kind: FileKind) -> Self {
        Self {
            kind,
            ..Self::default()
        }
    }

    /// 追加/替换一个格式定义，返回该 type 在格式表里的下标。
    ///
    /// **按 type 覆盖而不是追加**：ULog 允许同一 msg_id 在数据段再次出现
    /// `F` 记录（固件把定义又写了一遍），重复追加会让格式表无限膨胀，
    /// 而 `format_by_id` 永远只命中第一个。
    pub fn upsert_format(&mut self, f: Format) -> usize {
        if let Some(pos) = self.formats.iter().position(|x| x.type_id == f.type_id) {
            self.formats[pos] = f;
            pos
        } else {
            self.formats.push(f);
            self.formats.len() - 1
        }
    }

    /// 追加一条数据记录。`rec` 是这条记录的原始字节（ULog / tlog 不含头）。
    pub fn push_record(&mut self, type_id: u16, time_us: u64, rec: &[u8]) {
        let start = self.blob.len() as u32;
        self.blob.extend_from_slice(rec);
        self.messages.push(Message {
            type_id,
            time_us,
            start,
            len: rec.len() as u16,
        });
        self.stats.data_records += 1;
        self.stats.total_records += 1;
    }

    /// 记录字节（原始视图，调试与导出用）。
    pub fn record_at(&self, start: u32, len: u16) -> &[u8] {
        let s = start as usize;
        &self.blob[s..s + len as usize]
    }
}

impl LogFile {
    /// 消息 type → 格式。
    pub fn format_by_id(&self, type_id: u16) -> Option<&Format> {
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
    pub fn count_of_type(&self, type_id: u16) -> usize {
        self.messages
            .iter()
            .filter(|m| m.type_id == type_id)
            .count()
    }

    /// 只列出实际有记录的消息名，按出现次数降序。
    pub fn message_counts(&self) -> Vec<(String, usize)> {
        let mut counts: HashMap<u16, usize> = HashMap::new();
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

    /// 从已解析的记录里补出「文本事件 + 参数表」（DataFlash 专用）。
    ///
    /// 为什么单独抽一层：DataFlash 把"人要看的东西"放在三条专用消息里，它们
    /// **不是曲线**，混进 series 没有意义，但打开日志时最先要看的恰恰是它们：
    ///
    ///   * `MSG`  —— 固件打印的文本（开机横幅、模式切换、failsafe 说明）
    ///   * `ERR`  —— 子系统错误码（`Subsys` / `ECode`）
    ///   * `PARM` —— 参数快照（和当前飞控参数对照用）
    fn collect_extras(&mut self) {
        let msg_id = self.format_by_name("MSG").map(|f| f.type_id);
        let err_id = self.format_by_name("ERR").map(|f| f.type_id);
        let parm_id = self.format_by_name("PARM").map(|f| f.type_id);
        if msg_id.is_none() && err_id.is_none() && parm_id.is_none() {
            return;
        }

        let mut text: Vec<TextEvent> = Vec::new();
        let mut params: std::collections::BTreeMap<String, f64> = std::collections::BTreeMap::new();

        for m in &self.messages {
            if Some(m.type_id) == msg_id
                && let Some(s) = self.field(m, "Message").and_then(|v| v.as_str())
                && !s.is_empty()
            {
                text.push(TextEvent {
                    time_us: m.time_us,
                    level: classify_msg_text(&s),
                    text: s,
                });
            } else if Some(m.type_id) == err_id {
                let sub = self.field(m, "Subsys").and_then(|v| v.as_f64());
                let code = self.field(m, "ECode").and_then(|v| v.as_f64());
                if let (Some(sub), Some(code)) = (sub, code) {
                    text.push(TextEvent {
                        time_us: m.time_us,
                        level: EventLevel::Error,
                        text: format!("ERR sub={sub} code={code}"),
                    });
                }
            } else if Some(m.type_id) == parm_id
                && let (Some(name), Some(value)) = (
                    self.field(m, "Name").and_then(|v| v.as_str()),
                    self.field(m, "Value").and_then(|v| v.as_f64()),
                )
            {
                // 同名取最后一条：一次飞行里参数可能被改过，末值是落地时的状态
                self.param_history.push(ParamSample {
                    time_us: m.time_us,
                    name: name.clone(),
                    value,
                });
                params.insert(name, value);
            }
        }

        text.sort_by_key(|e| e.time_us);
        self.text = text;
        self.params = params.into_iter().collect();
    }

    /// 数据记录的时间范围（微秒）。没有带时间的记录时返回 None。
    ///
    /// 为什么放在这里而不是 analysis 里：界面上的 "时长" 和概要里的 "时长"
    /// 必须是同一个数，两个地方各算一遍迟早会分叉（一个忽略 time_us==0，
    /// 一个没忽略，差出几秒没人看得出来）。
    pub fn time_range_us(&self) -> Option<(u64, u64)> {
        let mut lo = u64::MAX;
        let mut hi = 0u64;
        for m in &self.messages {
            if m.time_us == 0 {
                continue;
            }
            lo = lo.min(m.time_us);
            hi = hi.max(m.time_us);
        }
        if lo == u64::MAX { None } else { Some((lo, hi)) }
    }

    /// 日志覆盖的时长（秒）。没有时间信息时为 0。
    pub fn duration_s(&self) -> f64 {
        match self.time_range_us() {
            Some((lo, hi)) if hi > lo => (hi - lo) as f64 / 1e6,
            _ => 0.0,
        }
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
    let mut index: HashMap<u16, usize> = HashMap::new();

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

        let type_id = u16::from(buf[i + 2]);

        // ---- 2) FMT：定义格式 ----
        if type_id == u16::from(TYPE_FMT) {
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
    lf.kind = FileKind::DataFlash;
    lf.collect_extras();
    Ok(lf)
}

/// DataFlash 的 `MSG` 文本分级。
///
/// 固件不给级别，只能按词判。**只升不降**：出现 "failsafe"/"error" 就至少 Warn ——
/// 漏报一条告警比多标一条黄字严重得多。
fn classify_msg_text(s: &str) -> EventLevel {
    let lower = s.to_ascii_lowercase();
    if lower.contains("failsafe") || lower.contains("fs_") {
        return EventLevel::Warn;
    }
    if lower.contains("error") || lower.contains("err:") || lower.contains("fault") {
        return EventLevel::Warn;
    }
    EventLevel::Info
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

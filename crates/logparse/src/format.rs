//! FMT 记录（消息格式定义）与字段布局。
//!
//! 为什么要有这一层：不同固件版本里同一个消息名的字段会变（ATT 在老版本带
//! AEKF、新版本可能不带），所以**绝不能硬编码字段顺序**。这里把 FMT 记录里的
//! 格式串一次性翻译成"字段名 + 类型 + 字节偏移"的布局表，之后每条记录按偏移取值。

use crate::error::{LogError, Result};

/// 一个字段的物理类型。
///
/// 类型字符与字节宽度严格对齐 ArduPilot 的 `AP_Logger::Write_calc_msg_len`
/// （libraries/AP_Logger/AP_Logger.cpp 约 1358 行起），不是猜的：
/// b/B=1, h/H=2, i/I=4, q/Q=8, f=4, d=8, g=2, c/C=2, e/E=4, L=4, n=4, N=16, Z=64, a=64。
///
/// 注意 `Z` 是 **`char[64]`**（源码 `case 'Z' : len += sizeof(char[64])`），
/// 不是部分资料里写的 32；这一点用真实样本的 FMT 声明长度做了交叉验证。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldKind {
    /// 'b' int8
    I8,
    /// 'B' uint8
    U8,
    /// 'h' int16
    I16,
    /// 'H' uint16
    U16,
    /// 'i' int32
    I32,
    /// 'I' uint32
    U32,
    /// 'q' int64
    I64,
    /// 'Q' uint64
    U64,
    /// 'f' float32
    F32,
    /// 'd' float64
    F64,
    /// 'g' float16（half）。不在任务书列的字符表里，但源码确实支持；
    /// 做进表里是为了"未知字符不静默猜"。
    F16,
    /// 'c' int16，值 = raw/100
    I16Div100,
    /// 'C' uint16，值 = raw/100
    U16Div100,
    /// 'e' int32，值 = raw/100
    I32Div100,
    /// 'E' uint32，值 = raw/100
    U32Div100,
    /// 'L' int32，经纬度，值 = raw/1e7
    LatLon1e7,
    /// 'n' `char[4]`
    Char4,
    /// 'N' `char[16]`
    Char16,
    /// 'Z' `char[64]`
    Char64,
    /// 'a' `int16[32]`
    I16x32,
    /// 任意宽度的原始字节（ULog 的 `char[N]`、不展开的数组）。
    ///
    /// DataFlash 的字段宽度全是固定几种，用不上它；ULog 的 `char[12]` 这种
    /// 宽度由格式串现算，没有对应的字符码，所以留一个带宽度参数的变体。
    /// 取值一律给 `Bytes`（`series()` 跳过）。
    Raw(u16),
}

impl FieldKind {
    /// 类型字符 → 字段类型。返回 `None` 表示遇到未知字符，调用方必须把这条
    /// FMT 标记为"不可解析"，而不是猜一个宽度——猜错会让整条记录后面所有
    /// 字段的偏移全部错位，比丢弃这条消息更糟。
    pub fn from_char(c: char) -> Option<Self> {
        Some(match c {
            'b' => Self::I8,
            'B' => Self::U8,
            'h' => Self::I16,
            'H' => Self::U16,
            'i' => Self::I32,
            'I' => Self::U32,
            'q' => Self::I64,
            'Q' => Self::U64,
            'f' => Self::F32,
            'd' => Self::F64,
            'g' => Self::F16,
            'c' => Self::I16Div100,
            'C' => Self::U16Div100,
            'e' => Self::I32Div100,
            'E' => Self::U32Div100,
            'L' => Self::LatLon1e7,
            // 'M' 是最容易漏掉的一个：它是 uint8 且**无缩放**，和 'm' 无关。
            // 漏掉它的后果是整条消息降级为"只跳过"（MODE 就是这样被点名的）。
            'M' => Self::U8,
            'n' => Self::Char4,
            'N' => Self::Char16,
            'Z' => Self::Char64,
            'a' => Self::I16x32,
            _ => return None,
        })
    }

    /// 该字段占用的字节数（定长，无变体）。
    pub const fn size(self) -> u16 {
        match self {
            Self::I8 | Self::U8 => 1,
            Self::I16 | Self::U16 | Self::F16 | Self::I16Div100 | Self::U16Div100 => 2,
            Self::I32
            | Self::U32
            | Self::F32
            | Self::I32Div100
            | Self::U32Div100
            | Self::LatLon1e7 => 4,
            Self::I64 | Self::U64 | Self::F64 => 8,
            Self::Char4 => 4,
            Self::Char16 => 16,
            Self::Char64 => 64,
            Self::I16x32 => 64,
            Self::Raw(n) => n,
        }
    }

    /// 是否是字符串/数组类字段（`series()` 会跳过它们）。
    pub const fn is_bytes(self) -> bool {
        matches!(
            self,
            Self::Char4 | Self::Char16 | Self::Char64 | Self::I16x32 | Self::Raw(_)
        )
    }
}

/// 从一段已确认长度的字节里取出字段值。所有整数都是小端。
/// 缩放因子（/100、/1e7）在这里就地做掉，因为上层只关心物理量。
pub fn parse_value(kind: FieldKind, raw: &[u8]) -> FieldValue {
    use FieldKind as K;
    let need = kind.size() as usize;
    // 长度由 FieldLayout::size 保证，这里仍做防御性检查，绝不 panic
    if raw.len() < need {
        return FieldValue::Bytes(raw.to_vec());
    }
    let f32_at = |o: usize| f32::from_le_bytes([raw[o], raw[o + 1], raw[o + 2], raw[o + 3]]);
    let u32_at = |o: usize| u32::from_le_bytes([raw[o], raw[o + 1], raw[o + 2], raw[o + 3]]);
    let i32_at = |o: usize| i32::from_le_bytes([raw[o], raw[o + 1], raw[o + 2], raw[o + 3]]);
    let u16_at = |o: usize| u16::from_le_bytes([raw[o], raw[o + 1]]);
    let i16_at = |o: usize| i16::from_le_bytes([raw[o], raw[o + 1]]);
    let u64_at = |o: usize| u64::from_le_bytes(raw[o..o + 8].try_into().unwrap());

    match kind {
        K::I8 => FieldValue::I64(i8::from_le_bytes([raw[0]]) as i64),
        K::U8 => FieldValue::I64(u8::from_le_bytes([raw[0]]) as i64),
        K::I16 => FieldValue::I64(i16_at(0) as i64),
        K::U16 => FieldValue::I64(u16_at(0) as i64),
        K::I32 => FieldValue::I64(i32_at(0) as i64),
        K::U32 => FieldValue::I64(u32_at(0) as i64),
        K::I64 => FieldValue::I64(i64::from_le_bytes(raw[0..8].try_into().unwrap())),
        // u64 超过 i64::MAX 时 as 转换会变负；DataFlash 里 u64 只用于时间戳，够用
        K::U64 => FieldValue::I64(u64_at(0) as i64),
        K::F32 => FieldValue::F64(f32_at(0) as f64),
        K::F64 => FieldValue::F64(f64::from_le_bytes(raw[0..8].try_into().unwrap())),
        K::F16 => FieldValue::F64(half_to_f32(u16_at(0)) as f64),
        K::I16Div100 => FieldValue::F64(i16_at(0) as f64 / 100.0),
        K::U16Div100 => FieldValue::F64(u16_at(0) as f64 / 100.0),
        K::I32Div100 => FieldValue::F64(i32_at(0) as f64 / 100.0),
        K::U32Div100 => FieldValue::F64(u32_at(0) as f64 / 100.0),
        K::LatLon1e7 => FieldValue::F64(i32_at(0) as f64 / 1e7),
        K::Char4 | K::Char16 | K::Char64 | K::I16x32 | K::Raw(_) => {
            FieldValue::Bytes(raw[..need].to_vec())
        }
    }
}

/// IEEE-754 half → f32。手写而不是引依赖：只为一个真实日志里都没出现过的
/// 类型字符去拉一个 crate 不划算。
fn half_to_f32(h: u16) -> f32 {
    let sign = u32::from(h >> 15) << 31;
    let exp = u32::from((h >> 10) & 0x1f);
    let frac = u32::from(h & 0x03ff);
    let bits = match exp {
        0 => {
            if frac == 0 {
                sign
            } else {
                // 非规格化数：把隐含位左移出来再归一化
                let mut e: i32 = 127 - 15 + 1;
                let mut m = frac;
                while m & 0x0400 == 0 {
                    m <<= 1;
                    e -= 1;
                }
                sign | ((e as u32) << 23) | ((m & 0x03ff) << 13)
            }
        }
        0x1f => sign | 0x7f80_0000 | (frac << 13),
        _ => sign | ((exp + 127 - 15) << 23) | (frac << 13),
    };
    f32::from_bits(bits)
}

/// 一个字段在记录中的位置。
#[derive(Debug, Clone)]
pub struct FieldLayout {
    /// 字段名，取自 FMT 的 Columns 列（列数不够时退化为 f0/f1/...）。
    pub name: String,
    pub kind: FieldKind,
    /// 相对**整条记录起始**（含 3 字节头）的偏移。FMT 的 length 是含头的，
    /// 用含头偏移可以让"记录切片"直接喂进 parse_value，少一次加减。
    pub offset: u16,
}

/// 一条 FMT 记录展开成的消息格式。
#[derive(Debug, Clone)]
pub struct Format {
    /// 消息 type。
    ///
    /// **是 u16 而不是 u8**：DataFlash 的 type 只占一个字节（0x80 = FMT），
    /// 但 PX4 ULog 的 msg_id 天生是 u16（每条订阅一个 id，多实例日志很容易
    /// 超过 255）。统一成 u16 之后，两种格式可以共用同一张格式表与同一套
    /// 取数 API，代价只是 DataFlash 路径多一次 u16::from。
    pub type_id: u16,
    /// FMT 里声明的记录长度（**含 3 字节头**）。跳记录以它为准，因为固件
    /// 写入的字节数就是它；格式串推出来的长度只用来交叉校验。
    pub length: u16,
    pub name: String,
    /// 原始格式串，如 "QffffffB"。
    pub format: String,
    /// FMT 的 Columns 列按逗号切分。
    pub columns: Vec<String>,
    /// 字段布局表。格式串含未知字符时为空——此时这条消息只能按 length 跳过。
    pub fields: Vec<FieldLayout>,
    /// 由格式串推导出的长度（含头），用于和 `length` 交叉校验。
    pub computed_length: u16,
    /// 格式串里的第一个未知类型字符。`Some` 表示本格式不可解析。
    pub unsupported: Option<char>,
    /// 时间字段索引（TimeUS / TimeMS / 其它 Time*）。
    pub time_field: Option<usize>,
    /// 时间字段乘数：TimeUS→1，TimeMS→1000，用来统一到微秒。
    pub time_scale: u64,
}

impl Format {
    /// 从 FMT 记录的**载荷**（去掉 3 字节头之后的 86 字节）构造格式表项。
    /// 布局来自 `struct log_Format`：`type(1) length(1) name[4] format[16] labels[64]`。
    pub fn from_fmt_payload(payload: &[u8]) -> Result<Self> {
        if payload.len() < FMT_PAYLOAD_LEN {
            return Err(LogError::MalformedFormat {
                need: FMT_PAYLOAD_LEN,
                got: payload.len(),
            });
        }
        let type_id = u16::from(payload[0]);
        let length = u16::from(payload[1]);
        let name = cstr(&payload[2..6]);
        let format = cstr(&payload[6..22]);
        let labels = cstr(&payload[22..86]);

        let columns: Vec<String> = if labels.is_empty() {
            Vec::new()
        } else {
            labels.split(',').map(|s| s.trim().to_string()).collect()
        };

        let mut fields: Vec<FieldLayout> = Vec::with_capacity(format.len());
        let mut offset: u16 = HEADER_LEN as u16;
        let mut unsupported = None;
        for (idx, ch) in format.chars().enumerate() {
            match FieldKind::from_char(ch) {
                Some(kind) => {
                    let col = columns
                        .get(idx)
                        .cloned()
                        .unwrap_or_else(|| format!("f{idx}"));
                    fields.push(FieldLayout {
                        name: col,
                        kind,
                        offset,
                    });
                    offset += kind.size();
                }
                None => {
                    // 不猜宽度：一旦猜错，这条记录里后续所有字段全部错位，
                    // 比退回"只跳过"更危险。整条消息降级，并在统计里留痕。
                    unsupported = Some(ch);
                    fields.clear();
                    break;
                }
            }
        }
        let computed_length = if unsupported.is_some() { 0 } else { offset };
        let (time_field, time_scale) = detect_time_field(&fields);

        Ok(Self {
            type_id,
            length,
            name,
            format,
            columns,
            fields,
            computed_length,
            unsupported,
            time_field,
            time_scale,
        })
    }

    /// 字段名 → 字段索引。大小写不敏感：DataFlash 里同一个概念有的写 Roll
    /// 有的写 roll，调用方不该为此写两套名字。
    pub fn field_index(&self, name: &str) -> Option<usize> {
        self.fields
            .iter()
            .position(|f| f.name.eq_ignore_ascii_case(name))
    }

    /// 声明长度与格式串推导长度是否一致。不一致说明本解析器的类型宽度表
    /// 与写日志的固件对不上，属于要在报告里点名的情况。
    pub fn length_is_consistent(&self) -> bool {
        self.unsupported.is_none() && self.computed_length == self.length
    }
}

/// 找时间字段并给出到微秒的换算系数。
fn detect_time_field(fields: &[FieldLayout]) -> (Option<usize>, u64) {
    for (i, f) in fields.iter().enumerate() {
        if f.name.eq_ignore_ascii_case("TimeUS") {
            return (Some(i), 1);
        }
    }
    for (i, f) in fields.iter().enumerate() {
        if f.name.eq_ignore_ascii_case("TimeMS") {
            return (Some(i), 1_000);
        }
    }
    // 兜底：少数消息把时间叫 Time/Tim，单位约定仍是微秒
    for (i, f) in fields.iter().enumerate() {
        if f.name.to_ascii_uppercase().starts_with("TIM") && !f.kind.is_bytes() {
            return (Some(i), 1);
        }
    }
    (None, 1)
}

/// 从定长字段里取出以 NUL 结尾的字符串。不能假设一定以 NUL 结尾
/// （name 恰好占满 4 字符时就没有），所以先截到第一个 NUL 再宽松解码。
fn cstr(raw: &[u8]) -> String {
    let end = raw.iter().position(|&b| b == 0).unwrap_or(raw.len());
    String::from_utf8_lossy(&raw[..end]).trim_end().to_string()
}

/// 字段值。三种形态覆盖 DataFlash 的所有字段：数值一律以 f64/i64 表达
/// （`series()` 只认数值），字符串/数组以原始字节给出。
#[derive(Debug, Clone, PartialEq)]
pub enum FieldValue {
    F64(f64),
    I64(i64),
    /// 字符串或数组字段的原始字节（不做 UTF-8 假设，Z/N 里可能是二进制）。
    Bytes(Vec<u8>),
}

impl FieldValue {
    /// 转成 f64；`Bytes` 返回 None（字符串没有数值语义）。
    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Self::F64(v) => Some(*v),
            Self::I64(v) => Some(*v as f64),
            Self::Bytes(_) => None,
        }
    }

    /// 按 C 字符串读（截到第一个 NUL）。用于 'N'/'Z' 这类名字字段。
    pub fn as_str(&self) -> Option<String> {
        match self {
            Self::Bytes(b) => {
                let end = b.iter().position(|&x| x == 0).unwrap_or(b.len());
                Some(String::from_utf8_lossy(&b[..end]).trim_end().to_string())
            }
            _ => None,
        }
    }
}

/// 记录头长度：0xA3 0x95 + type。
pub const HEADER_LEN: usize = 3;
/// 记录头第一个魔数字节。
pub const HEAD_BYTE1: u8 = 0xA3;
/// 记录头第二个魔数字节。
pub const HEAD_BYTE2: u8 = 0x95;
/// FMT 记录的 type 值（源码 `LOG_FORMAT_MSG = 128`，注释写着 "must remain #128"）。
pub const TYPE_FMT: u8 = 0x80;
/// FMT 记录载荷长度：type(1)+length(1)+name(4)+format(16)+labels(64)。
pub const FMT_PAYLOAD_LEN: usize = 86;
/// 整条 FMT 记录长度（含 3 字节头）。
pub const FMT_RECORD_LEN: usize = HEADER_LEN + FMT_PAYLOAD_LEN;

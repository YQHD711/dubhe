//! ROS 2 消息解码：`ros2msg` schema 解析 + CDR 反序列化（Foxglove Bridge 通道）。
//!
//! 只覆盖只读接收：把 Foxglove Bridge 送来的 ROS 2 消息解码成 JSON 值供内置
//! Topic 浏览器 / Raw / Plot 使用。支持基础类型、嵌套消息、定长/变长数组、
//! `builtin_interfaces/Time|Duration`、字符串与宽字符串；对超大数组只保留预览并标记截断，
//! 避免 Image / PointCloud 之类话题把浏览器内存打爆。

use std::collections::HashMap;

use serde_json::{Map, Number, Value, json};

/// 单个数组超过此长度时只保留前 `PREVIEW_ITEMS` 项并标记截断。
pub const MAX_ARRAY_ITEMS: usize = 4096;
pub const PREVIEW_ITEMS: usize = 64;
/// 单条消息嵌套深度上限，防止恶意/自引用 schema 无限递归。
const MAX_DEPTH: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq)]
enum BaseType {
    Prim(&'static str),
    Named(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ArrayLen {
    Fixed(usize),
    Sequence,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Field {
    name: String,
    base: BaseType,
    array: Option<ArrayLen>,
}

/// 解析后的 ros2msg schema 集合（主消息 + 依赖消息定义）。
#[derive(Debug, Clone, Default)]
pub struct SchemaSet {
    defs: HashMap<String, Vec<Field>>,
}

fn primitive_name(t: &str) -> Option<&'static str> {
    Some(match t {
        "bool" => "bool",
        "byte" | "uint8" | "char" => "uint8",
        "int8" => "int8",
        "int16" => "int16",
        "uint16" => "uint16",
        "int32" => "int32",
        "uint32" => "uint32",
        "int64" => "int64",
        "uint64" => "uint64",
        "float32" => "float32",
        "float64" => "float64",
        "string" => "string",
        "wstring" => "wstring",
        _ => return None,
    })
}

/// 规范化消息类型名：`pkg/msg/Type` 与 `pkg/Type` 等价；短名 `Header`/`Time`/`Duration` 补全。
pub fn canonical_type(name: &str) -> String {
    let t = name.trim().replace("/msg/", "/");
    match t.as_str() {
        "Header" => "std_msgs/Header".into(),
        "Time" => "builtin_interfaces/Time".into(),
        "Duration" => "builtin_interfaces/Duration".into(),
        _ => t,
    }
}

fn parse_type_token(token: &str) -> Result<(BaseType, Option<ArrayLen>), String> {
    let (base_part, array) = match token.find('[') {
        Some(i) => {
            if !token.ends_with(']') {
                return Err(format!("非法数组类型：{token}"));
            }
            let inside = &token[i + 1..token.len() - 1];
            let arr = if inside.is_empty() || inside.starts_with("<=") {
                ArrayLen::Sequence
            } else {
                ArrayLen::Fixed(
                    inside
                        .parse::<usize>()
                        .map_err(|_| format!("非法数组长度：{token}"))?,
                )
            };
            (&token[..i], Some(arr))
        }
        None => (token, None),
    };
    // 去掉 string<=N / bounded sequence 的边界说明
    let base_part = base_part.split("<=").next().unwrap_or(base_part);
    let base = if let Some(p) = primitive_name(base_part) {
        BaseType::Prim(p)
    } else {
        match base_part {
            "time" => BaseType::Named("builtin_interfaces/Time".into()),
            "duration" => BaseType::Named("builtin_interfaces/Duration".into()),
            _ => BaseType::Named(canonical_type(base_part)),
        }
    };
    Ok((base, array))
}

fn parse_fields(text: &str) -> Result<Vec<Field>, String> {
    let mut out = Vec::new();
    for raw in text.lines() {
        let line = raw.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        // 常量定义（TYPE NAME=VALUE）不是数据字段；`<=` 是 string / 序列长度上界，不算赋值。
        if line.replace("<=", " ").contains('=') {
            continue;
        }
        let toks: Vec<&str> = line.split_whitespace().collect();
        if toks.len() < 2 {
            return Err(format!("无法解析字段定义：{line}"));
        }
        let (base, array) = parse_type_token(toks[0])?;
        let name = toks.last().copied().unwrap_or("").to_string();
        if !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return Err(format!("非法字段名：{name}"));
        }
        out.push(Field { name, base, array });
    }
    Ok(out)
}

impl SchemaSet {
    /// 解析 Foxglove bridge `ros2msg` schema（主定义 + `MSG: pkg/msg/Type` 依赖段）。
    pub fn parse(main_name: &str, schema: &str) -> Result<Self, String> {
        let mut set = SchemaSet::default();
        let normalized = schema.replace("\r\n", "\n");
        let mut sections = normalized.split(
            "\n================================================================================\n",
        );
        let main_text = sections.next().unwrap_or("");
        let mut current_name = canonical_type(main_name);
        let mut current_text = main_text.to_string();
        for sec in sections {
            set.defs
                .insert(current_name.clone(), parse_fields(&current_text)?);
            let mut lines = sec.lines();
            let header = lines.next().unwrap_or("").trim();
            let name = header
                .strip_prefix("MSG:")
                .map(str::trim)
                .ok_or_else(|| format!("依赖段缺少 MSG: 头：{header}"))?;
            current_name = canonical_type(name);
            current_text = lines.collect::<Vec<_>>().join("\n");
        }
        set.defs.insert(current_name, parse_fields(&current_text)?);
        if set.defs.is_empty() {
            return Err("schema 为空".into());
        }
        Ok(set)
    }

    fn fields(&self, ty: &str) -> Option<&Vec<Field>> {
        let c = canonical_type(ty);
        self.defs.get(&c).or_else(|| {
            // 容错：未带包名的依赖（如 `Header`）补 std_msgs
            if !c.contains('/') {
                self.defs.get(&format!("std_msgs/{c}"))
            } else {
                None
            }
        })
    }
}

/// 把 Foxglove channel 的原始载荷转成 JSON。`encoding` 支持 `json`、`cdr`、`ros2`。
pub fn decode_channel(
    encoding: &str,
    schema_encoding: &str,
    schema_name: &str,
    schema: &str,
    payload: &[u8],
) -> Result<Value, String> {
    match encoding {
        "json" => {
            serde_json::from_slice::<Value>(payload).map_err(|e| format!("JSON 解码失败：{e}"))
        }
        "cdr" | "ros2" => {
            if matches!(schema_encoding, "ros2idl" | "idl") {
                return Err(format!(
                    "暂不支持 schemaEncoding={schema_encoding}（当前支持 ros2msg）"
                ));
            }
            if schema_encoding != "ros2msg" && !schema_encoding.is_empty() {
                return Err(format!(
                    "暂不支持 schemaEncoding={schema_encoding}（当前支持 ros2msg）"
                ));
            }
            if schema.trim().is_empty() {
                return Err("通道没有 schema，无法解码 CDR".into());
            }
            let set = SchemaSet::parse(schema_name, schema)?;
            decode_cdr(&set, schema_name, payload)
        }
        other => Err(format!("暂不支持的消息编码：{other}")),
    }
}

/// 解码一条 CDR 消息（自动识别 4 字节 encapsulation header；无头时按小端裸 CDR 处理）。
pub fn decode_cdr(schema: &SchemaSet, main_type: &str, payload: &[u8]) -> Result<Value, String> {
    let (start, little_endian) = if payload.len() >= 4
        && payload[0] == 0
        && (payload[1] == 1 || payload[1] == 0)
        && payload[2] == 0
        && payload[3] == 0
    {
        (4, payload[1] == 1)
    } else {
        (0, true)
    };
    let mut d = Cdr {
        data: payload,
        base: start,
        pos: start,
        le: little_endian,
        truncated: false,
        depth: 0,
    };
    let v = d.decode_named(schema, &canonical_type(main_type))?;
    Ok(v)
}

struct Cdr<'a> {
    data: &'a [u8],
    base: usize,
    pos: usize,
    le: bool,
    truncated: bool,
    depth: usize,
}

impl<'a> Cdr<'a> {
    fn align(&mut self, n: usize) -> Result<(), String> {
        let rel = self.pos.saturating_sub(self.base);
        let pad = (n - (rel % n)) % n;
        self.pos = self.pos.checked_add(pad).ok_or("偏移溢出")?;
        if self.pos > self.data.len() {
            return Err("消息数据在字段对齐处提前结束".into());
        }
        Ok(())
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self.pos.checked_add(n).ok_or("长度溢出")?;
        if end > self.data.len() {
            return Err(format!(
                "消息数据提前结束：需要 {n} 字节，剩余 {}",
                self.data.len().saturating_sub(self.pos)
            ));
        }
        let s = &self.data[self.pos..end];
        self.pos = end;
        Ok(s)
    }

    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> Result<u16, String> {
        self.align(2)?;
        let b = self.take(2)?;
        Ok(if self.le {
            u16::from_le_bytes([b[0], b[1]])
        } else {
            u16::from_be_bytes([b[0], b[1]])
        })
    }
    fn u32(&mut self) -> Result<u32, String> {
        self.align(4)?;
        let b = self.take(4)?;
        Ok(if self.le {
            u32::from_le_bytes([b[0], b[1], b[2], b[3]])
        } else {
            u32::from_be_bytes([b[0], b[1], b[2], b[3]])
        })
    }
    fn u64(&mut self) -> Result<u64, String> {
        self.align(8)?;
        let b = self.take(8)?;
        let arr: [u8; 8] = b.try_into().map_err(|_| "u64 长度错误")?;
        Ok(if self.le {
            u64::from_le_bytes(arr)
        } else {
            u64::from_be_bytes(arr)
        })
    }
    fn string(&mut self) -> Result<String, String> {
        let len = self.u32()? as usize;
        if len == 0 {
            return Ok(String::new());
        }
        let bytes = self.take(len)?;
        let body = &bytes[..len - 1];
        Ok(String::from_utf8_lossy(body).into_owned())
    }
    fn wstring(&mut self) -> Result<String, String> {
        let len = self.u32()? as usize;
        if len == 0 {
            return Ok(String::new());
        }
        let bytes = self.take(len.saturating_mul(2))?;
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .take(len.saturating_sub(1))
            .map(|c| {
                if self.le {
                    u16::from_le_bytes([c[0], c[1]])
                } else {
                    u16::from_be_bytes([c[0], c[1]])
                }
            })
            .collect();
        Ok(String::from_utf16_lossy(&units))
    }

    fn decode_named(&mut self, schema: &SchemaSet, name: &str) -> Result<Value, String> {
        let canon = canonical_type(name);
        match canon.as_str() {
            "builtin_interfaces/Time" => {
                let sec = self.u32()? as i32;
                let nanosec = self.u32()?;
                return Ok(json!({"sec": sec, "nanosec": nanosec}));
            }
            "builtin_interfaces/Duration" => {
                let sec = self.u32()? as i32;
                let nanosec = self.u32()? as i32;
                return Ok(json!({"sec": sec, "nanosec": nanosec}));
            }
            _ => {}
        }
        if self.depth >= MAX_DEPTH {
            return Err("消息嵌套层级过深".into());
        }
        let fields = schema
            .fields(&canon)
            .ok_or_else(|| format!("schema 中缺少消息定义：{canon}"))?
            .clone();
        self.depth += 1;
        let mut map = Map::new();
        for f in fields {
            let v = self.decode_field(schema, &f.base, f.array.as_ref())?;
            map.insert(f.name, v);
        }
        self.depth -= 1;
        Ok(Value::Object(map))
    }

    fn decode_field(
        &mut self,
        schema: &SchemaSet,
        base: &BaseType,
        array: Option<&ArrayLen>,
    ) -> Result<Value, String> {
        let Some(arr) = array else {
            return match base {
                BaseType::Prim(p) => self.decode_primitive(p),
                BaseType::Named(n) => self.decode_named(schema, n),
            };
        };
        let len = match arr {
            ArrayLen::Fixed(n) => *n,
            ArrayLen::Sequence => self.u32()? as usize,
        };
        // 对原始数值数组直接批量读取：大数组只留预览，其余跳过但仍校验边界。
        if let BaseType::Prim(p) = base {
            if matches!(
                *p,
                "bool"
                    | "uint8"
                    | "int8"
                    | "int16"
                    | "uint16"
                    | "int32"
                    | "uint32"
                    | "int64"
                    | "uint64"
                    | "float32"
                    | "float64"
            ) {
                let elem_size = match *p {
                    "bool" | "uint8" | "int8" => 1,
                    "int16" | "uint16" => 2,
                    "int32" | "uint32" | "float32" => 4,
                    _ => 8,
                };
                let align = elem_size.min(8);
                self.align(align)?;
                let total = len.checked_mul(elem_size).ok_or("数组长度溢出")?;
                let block = self.take(total)?;
                if len > MAX_ARRAY_ITEMS {
                    self.truncated = true;
                    let preview_n = PREVIEW_ITEMS.min(len);
                    let mut preview = Vec::with_capacity(preview_n);
                    for i in 0..preview_n {
                        let s = &block[i * elem_size..(i + 1) * elem_size];
                        preview.push(self.prim_block_value(p, s));
                    }
                    return Ok(json!({
                        "$type": format!("{p}[]"),
                        "$length": len,
                        "$truncated": true,
                        "$preview": preview,
                    }));
                }
                let mut out = Vec::with_capacity(len);
                for i in 0..len {
                    let s = &block[i * elem_size..(i + 1) * elem_size];
                    out.push(self.prim_block_value(p, s));
                }
                return Ok(Value::Array(out));
            }
            if matches!(*p, "string" | "wstring") {
                let mut out = Vec::with_capacity(len.min(MAX_ARRAY_ITEMS));
                for i in 0..len {
                    let s = if *p == "string" {
                        self.string()?
                    } else {
                        self.wstring()?
                    };
                    if i < MAX_ARRAY_ITEMS {
                        out.push(Value::String(s));
                    }
                }
                if len > MAX_ARRAY_ITEMS {
                    self.truncated = true;
                    return Ok(
                        json!({"$type": format!("{p}[]"), "$length": len, "$truncated": true, "$preview": out}),
                    );
                }
                return Ok(Value::Array(out));
            }
        }
        // 嵌套结构数组：逐项解码（超过上限仍必须解码以推进游标，但不构建完整数组）
        let mut out = Vec::with_capacity(len.min(MAX_ARRAY_ITEMS));
        for i in 0..len {
            let v = self.decode_field(schema, base, None)?;
            if i < MAX_ARRAY_ITEMS {
                out.push(v);
            }
        }
        if len > MAX_ARRAY_ITEMS {
            self.truncated = true;
            return Ok(json!({"$length": len, "$truncated": true, "$preview": out}));
        }
        Ok(Value::Array(out))
    }

    fn prim_block_value(&self, p: &str, s: &[u8]) -> Value {
        let le = self.le;
        match p {
            "bool" => Value::Bool(s[0] != 0),
            "uint8" => json!(s[0]),
            "int8" => json!(s[0] as i8),
            "int16" => json!(if le {
                i16::from_le_bytes([s[0], s[1]])
            } else {
                i16::from_be_bytes([s[0], s[1]])
            }),
            "uint16" => json!(if le {
                u16::from_le_bytes([s[0], s[1]])
            } else {
                u16::from_be_bytes([s[0], s[1]])
            }),
            "int32" => json!(if le {
                i32::from_le_bytes([s[0], s[1], s[2], s[3]])
            } else {
                i32::from_be_bytes([s[0], s[1], s[2], s[3]])
            }),
            "uint32" => json!(if le {
                u32::from_le_bytes([s[0], s[1], s[2], s[3]])
            } else {
                u32::from_be_bytes([s[0], s[1], s[2], s[3]])
            }),
            "int64" => {
                let a: [u8; 8] = s.try_into().unwrap_or([0; 8]);
                json!(if le {
                    i64::from_le_bytes(a)
                } else {
                    i64::from_be_bytes(a)
                })
            }
            "uint64" => {
                let a: [u8; 8] = s.try_into().unwrap_or([0; 8]);
                json!(if le {
                    u64::from_le_bytes(a)
                } else {
                    u64::from_be_bytes(a)
                })
            }
            "float32" => {
                let v = f32::from_bits(if le {
                    u32::from_le_bytes([s[0], s[1], s[2], s[3]])
                } else {
                    u32::from_be_bytes([s[0], s[1], s[2], s[3]])
                });
                if v.is_finite() { json!(v) } else { Value::Null }
            }
            "float64" => {
                let a: [u8; 8] = s.try_into().unwrap_or([0; 8]);
                let v = f64::from_bits(if le {
                    u64::from_le_bytes(a)
                } else {
                    u64::from_be_bytes(a)
                });
                if v.is_finite() {
                    Number::from_f64(v)
                        .map(Value::Number)
                        .unwrap_or(Value::Null)
                } else {
                    Value::Null
                }
            }
            _ => Value::Null,
        }
    }

    fn decode_primitive(&mut self, p: &str) -> Result<Value, String> {
        let v = match p {
            "bool" => Value::Bool(self.u8()? != 0),
            "uint8" => json!(self.u8()?),
            "int8" => json!(self.u8()? as i8),
            "int16" => json!(self.u16()? as i16),
            "uint16" => json!(self.u16()?),
            "int32" => json!(self.u32()? as i32),
            "uint32" => json!(self.u32()?),
            "int64" => json!(self.u64()? as i64),
            "uint64" => json!(self.u64()?),
            "float32" => {
                let v = f32::from_bits(self.u32()?);
                if v.is_finite() { json!(v) } else { Value::Null }
            }
            "float64" => {
                let v = f64::from_bits(self.u64()?);
                if v.is_finite() {
                    Number::from_f64(v)
                        .map(Value::Number)
                        .unwrap_or(Value::Null)
                } else {
                    Value::Null
                }
            }
            "string" => Value::String(self.string()?),
            "wstring" => Value::String(self.wstring()?),
            other => return Err(format!("未知基础类型：{other}")),
        };
        Ok(v)
    }
}

/// 解码过程是否遇到大数组截断（调用方也可从 `$truncated` 字段判断）。
pub fn value_truncated(v: &Value) -> bool {
    match v {
        Value::Object(m) => {
            if m.get("$truncated").and_then(Value::as_bool) == Some(true) {
                return true;
            }
            m.values().any(value_truncated)
        }
        Value::Array(a) => a.iter().any(value_truncated),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn str_msg_payload(s: &str) -> Vec<u8> {
        let mut p = vec![0, 1, 0, 0];
        p.extend_from_slice(&((s.len() + 1) as u32).to_le_bytes());
        p.extend_from_slice(s.as_bytes());
        p.push(0);
        p
    }

    #[test]
    fn decode_std_msgs_string_json() {
        let v = decode_channel(
            "cdr",
            "ros2msg",
            "std_msgs/msg/String",
            "string data",
            &str_msg_payload("hello"),
        )
        .unwrap();
        assert_eq!(v, json!({"data":"hello"}));
    }

    #[test]
    fn decode_json_channel_passthrough() {
        let v = decode_channel("json", "", "/custom", "", br#"{"a":1}"#).unwrap();
        assert_eq!(v, json!({"a":1}));
    }

    #[test]
    fn schema_nested_header_and_alignment() {
        // uint8 flag; 7 pad; float64 x; std_msgs/Header header{stamp{sec,nanosec}, frame_id}
        let sep =
            "================================================================================";
        let schema = format!(
            "uint8 flag\nfloat64 x\nstd_msgs/Header header\nint32[3] arr\n{sep}\nMSG: std_msgs/Header\nbuiltin_interfaces/Time stamp\nstring frame_id\n{sep}\nMSG: builtin_interfaces/Time\nint32 sec\nuint32 nanosec"
        );
        let mut p = vec![0, 1, 0, 0];
        p.push(1); // flag
        p.extend_from_slice(&[0; 7]); // align 8 for float64 x (we are at rel offset 8 after flag+7)
        p.extend_from_slice(&2.5f64.to_le_bytes());
        p.extend_from_slice(&10i32.to_le_bytes()); // sec
        p.extend_from_slice(&20u32.to_le_bytes()); // nanosec
        p.extend_from_slice(&3u32.to_le_bytes()); // "hi\0" length（含结尾 NUL）
        p.extend_from_slice(b"hi\0");
        // arr align 4: current rel = 1+7+8+4+4+4+3 = 31 -> pad 1
        p.push(0);
        for v in [7i32, 8, 9] {
            p.extend_from_slice(&v.to_le_bytes());
        }
        let v = decode_channel("cdr", "ros2msg", "test_msgs/msg/Test", &schema, &p).unwrap();
        assert_eq!(v["flag"], json!(1));
        assert_eq!(v["x"], json!(2.5));
        assert_eq!(v["header"]["stamp"]["sec"], json!(10));
        assert_eq!(v["header"]["frame_id"], json!("hi"));
        assert_eq!(v["arr"], json!([7, 8, 9]));
    }

    #[test]
    fn big_uint8_array_is_truncated_but_consumed() {
        let schema = "uint8[] data\nuint8 tail";
        let mut p = vec![0, 1, 0, 0];
        p.extend_from_slice(&5000u32.to_le_bytes());
        p.extend_from_slice(&vec![7u8; 5000]);
        p.push(9);
        let v = decode_cdr(
            &SchemaSet::parse("test_msgs/msg/Big", schema).unwrap(),
            "test_msgs/msg/Big",
            &p,
        )
        .unwrap();
        assert_eq!(v["data"]["$length"], json!(5000));
        assert_eq!(v["data"]["$truncated"], json!(true));
        assert_eq!(
            v["data"]["$preview"].as_array().unwrap().len(),
            PREVIEW_ITEMS
        );
        assert_eq!(v["tail"], json!(9));
        assert!(value_truncated(&v));
    }

    #[test]
    fn truncated_payload_is_error_not_panic() {
        let schema = "string data";
        let err = decode_channel(
            "cdr",
            "ros2msg",
            "std_msgs/String",
            schema,
            &[0, 1, 0, 0, 5, 0, 0, 0, b'a'],
        )
        .unwrap_err();
        assert!(err.contains("提前结束"), "{err}");
    }

    #[test]
    fn ros2idl_is_reported_unsupported() {
        let err = decode_channel("cdr", "ros2idl", "x", "module x {};", &[]).unwrap_err();
        assert!(err.contains("ros2idl"));
    }

    #[test]
    fn bounded_string_field_is_not_treated_as_constant() {
        let set = SchemaSet::parse("a/msg/B", "string<=12 label\nstring data").unwrap();
        let fields = set.fields("a/B").unwrap();
        assert_eq!(fields.len(), 2);
        assert_eq!(fields[0].name, "label");
    }

    #[test]
    fn missing_type_and_constant_handling() {
        let s = SchemaSet::parse("a/msg/B", "uint8 FOO=1\nuint8 x\nmissing/Type m").unwrap();
        assert_eq!(s.fields("a/B").unwrap().len(), 2);
        let err = decode_cdr(&s, "a/msg/B", &[0, 1, 0, 0, 2, 0, 0, 0]).unwrap_err();
        assert!(err.contains("missing/Type"), "{err}");
    }
}

//! DFU bootloader 镜像文件：`.bin` 与 Intel HEX `.hex`。
//!
//! 上游 WebTools 的 `parseIntelHex()`（`dfu-util.js`）只处理 data(00) 与
//! extended-linear-address(04) 两类记录，且**忽略校验和**、把扩展地址算出来后又不用于数据
//! 记录（数据总从偏移 0 平铺），再配合 DfuSe 的第一个可写段地址写入。这里按 Intel HEX
//! 规范解析（校验和、02/04 扩展地址、EOF），并保留 HEX 的起始地址：
//!
//! * `.bin` 没有地址信息 → 起始地址用设备第一个可写段（与上游一致）；
//! * `.hex` 的起始地址取自最小的数据绝对地址：在可写 flash 内就用它；
//!   若为 0（某些工具导出的“无基址”HEX）则退回第一个可写段；其它越界地址直接报错，不猜。
//!
//! 与上游的有意差异：校验和错误会拒绝文件（上游静默接受，可能刷入损坏镜像）；
//! 数据记录之间的空洞按 flash 擦除态 `0xFF` 填充，而不是 0。

use std::collections::BTreeMap;
use std::path::Path;

use crate::dfu::DfuError;

/// 允许的最大镜像（bootloader 通常几十 KB；8 MiB 足以覆盖整个 STM32 flash）。
pub const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageFormat {
    Bin,
    Hex,
}

impl ImageFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            ImageFormat::Bin => "bin",
            ImageFormat::Hex => "hex",
        }
    }
}

/// 解析后的 Intel HEX 镜像。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HexImage {
    /// 从最小数据地址开始平铺的字节（记录间的空洞填 0xFF）。
    pub bytes: Vec<u8>,
    /// 最小数据地址（写入起始地址）。
    pub start_address: u32,
    /// 实际数据记录里的字节数（不含空洞）。
    pub data_bytes: usize,
}

/// 载入后的镜像。
#[derive(Debug, Clone)]
pub struct FirmwareImage {
    pub bytes: Vec<u8>,
    pub format: ImageFormat,
    /// 仅 HEX 有：文件中数据的最小绝对地址。
    pub start_address: Option<u32>,
    /// 来源文件名（给人看）。
    pub name: String,
}

impl FirmwareImage {
    pub fn len(&self) -> usize {
        self.bytes.len()
    }
    pub fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }
}

/// 按扩展名载入 `.bin` / `.hex`。
pub fn load_image(path: &Path) -> Result<FirmwareImage, DfuError> {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("firmware")
        .to_string();
    if !path.is_file() {
        return Err(DfuError::Image(format!("文件不存在：{}", path.display())));
    }
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let meta_len = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if ext == "bin" {
        if meta_len as usize > MAX_IMAGE_BYTES {
            return Err(DfuError::Image(format!(
                "文件过大：{meta_len} 字节（上限 {MAX_IMAGE_BYTES}）"
            )));
        }
        let bytes = std::fs::read(path)
            .map_err(|e| DfuError::Image(format!("读文件失败 {}：{e}", path.display())))?;
        if bytes.is_empty() {
            return Err(DfuError::Image(format!("文件是空的：{}", path.display())));
        }
        return Ok(FirmwareImage {
            bytes,
            format: ImageFormat::Bin,
            start_address: None,
            name,
        });
    }
    if ext == "hex" || ext == "ihx" {
        let raw = std::fs::read(path)
            .map_err(|e| DfuError::Image(format!("读文件失败 {}：{e}", path.display())))?;
        let text = String::from_utf8_lossy(&raw);
        let parsed = parse_intel_hex(&text).map_err(|e| match e {
            DfuError::Image(m) => DfuError::Image(format!("{}：{m}", path.display())),
            other => other,
        })?;
        if parsed.bytes.is_empty() {
            return Err(DfuError::Image(format!("HEX 没有数据：{}", path.display())));
        }
        return Ok(FirmwareImage {
            bytes: parsed.bytes,
            format: ImageFormat::Hex,
            start_address: Some(parsed.start_address),
            name,
        });
    }
    Err(DfuError::Image(format!(
        "DFU 只接受 .bin / .hex 的 bootloader 镜像；收到 .{ext}（.apj/.px4 请走串口刷写）：{}",
        path.display()
    )))
}

/// 解析 Intel HEX 文本（记录类型 00/01/02/03/04/05；校验和必须正确）。
pub fn parse_intel_hex(text: &str) -> Result<HexImage, DfuError> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut base: u32 = 0;
    let mut records: BTreeMap<u32, u8> = BTreeMap::new();
    let mut saw_eof = false;
    for (idx, raw_line) in text.lines().enumerate() {
        let line_no = idx + 1;
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let bad = |msg: &str| DfuError::Image(format!("HEX 第 {line_no} 行：{msg}"));
        let Some(body) = line.strip_prefix(':') else {
            return Err(bad("记录不是以 ':' 开头"));
        };
        if body.len() < 10 || body.len() % 2 != 0 {
            return Err(bad("记录长度不合法"));
        }
        let mut bytes = Vec::with_capacity(body.len() / 2);
        for i in (0..body.len()).step_by(2) {
            let pair = &body[i..i + 2];
            let b = u8::from_str_radix(pair, 16)
                .map_err(|_| bad(&format!("非法十六进制字符 {pair:?}")))?;
            bytes.push(b);
        }
        let count = bytes[0] as usize;
        if bytes.len() != count + 5 {
            return Err(bad(&format!(
                "字节数不符：声明 {count} 个数据字节，实际记录共 {} 字节",
                bytes.len()
            )));
        }
        let sum = bytes.iter().fold(0u8, |a, b| a.wrapping_add(*b));
        if sum != 0 {
            return Err(bad(&format!(
                "校验和错误（全部字节之和应为 0x00，实际 0x{sum:02x}）"
            )));
        }
        let addr = u16::from_be_bytes([bytes[1], bytes[2]]) as u32;
        let rtype = bytes[3];
        let data = &bytes[4..4 + count];
        match rtype {
            0x00 => {
                let abs_base = base as u64 + addr as u64;
                for (i, b) in data.iter().enumerate() {
                    let abs = abs_base + i as u64;
                    if abs > u32::MAX as u64 {
                        return Err(bad("数据地址超出 32 位"));
                    }
                    records.insert(abs as u32, *b);
                }
            }
            0x01 => {
                saw_eof = true;
                break;
            }
            0x02 => {
                if count != 2 {
                    return Err(bad("扩展段地址记录必须含 2 字节"));
                }
                let v = u16::from_be_bytes([data[0], data[1]]) as u32;
                base = v << 4;
            }
            0x03 => { /* start segment address：与烧录无关 */ }
            0x04 => {
                if count != 2 {
                    return Err(bad("扩展线性地址记录必须含 2 字节"));
                }
                let v = u16::from_be_bytes([data[0], data[1]]) as u32;
                base = v << 16;
            }
            0x05 => { /* start linear address：与烧录无关 */ }
            _ => { /* 未知记录类型：按规范忽略 */ }
        }
    }
    if records.is_empty() {
        return Err(DfuError::Image(if saw_eof {
            "HEX 只有 EOF，没有数据记录".into()
        } else {
            "HEX 没有数据记录".into()
        }));
    }
    let min = *records.keys().next().unwrap();
    let max = *records.keys().next_back().unwrap();
    let span = (max as u64 - min as u64 + 1) as usize;
    if span > MAX_IMAGE_BYTES {
        return Err(DfuError::Image(format!(
            "HEX 数据跨度 {span} 字节（0x{min:08x}..0x{max:08x}），超过上限 {MAX_IMAGE_BYTES}"
        )));
    }
    let mut bytes = vec![0xFFu8; span];
    let data_bytes = records.len();
    for (addr, b) in &records {
        bytes[(*addr - min) as usize] = *b;
    }
    Ok(HexImage {
        bytes,
        start_address: min,
        data_bytes,
    })
}

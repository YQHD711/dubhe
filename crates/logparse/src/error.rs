//! 解析错误类型。
//!
//! 设计取舍：DataFlash 是"环形缓冲区里直接写出来的裸字节流"，现实中的 .bin
//! 常见末尾被截断、开头带一段被覆盖过的旧数据。所以"可恢复的问题"（失步、
//! 未知 type、末尾截断）一律**不返回 Err**，而是记录到 `ParseStats` 后继续解析；
//! 只有"整个文件根本不是 DataFlash"这类无法继续的情况才返回 Err。

use std::path::PathBuf;

#[derive(Debug, thiserror::Error)]
pub enum LogError {
    /// 读文件失败（不存在 / 无权限）。
    #[error("读取日志文件失败: {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    /// 缓冲区里找不到任何一条合法记录（连一条 FMT 都没有）。
    /// 真实日志至少会有一条 `FMT`，所以走到这里等于"文件不是 DataFlash"。
    #[error("不是 DataFlash 日志：{scanned} 字节内没有任何合法记录头(0xA3 0x95)")]
    NotDataFlash { scanned: usize },

    /// FMT 记录自身损坏（载荷不足 86 字节）。
    #[error("FMT 记录损坏：需要 {need} 字节，实际只有 {got} 字节")]
    MalformedFormat { need: usize, got: usize },

    /// 文件头不是 ULog 魔数（`ULog\x01\x12\x35`）。
    #[error("不是 PX4 ULog 日志：文件头不是 ULog 魔数（{scanned} 字节）")]
    NotUlog { scanned: usize },

    /// 三种已知格式都对不上（DataFlash / ULog / tlog）。
    #[error("无法识别的日志格式：{scanned} 字节内没有 DataFlash 记录头、ULog 魔数或 tlog 帧")]
    NotAnyLog { scanned: usize },
}

pub type Result<T> = std::result::Result<T, LogError>;

//! MAVLink v2 消息签名（GAP 5.10）：会话侧配置、计数器、单调时间戳与水位持久化。
//!
//! 语义以 `mavlink 0.21` 的 `mav2-message-signing` 为准：
//! * 发送：v2 帧置 IFLAG_SIGNED，尾部追加 link_id + 48bit 时间戳（2015-01-01 起的 10µs 计数）+ SHA-256/48 签名；
//! * 接收：用 `SigningData::verify_signature` 校验签名并按 (link_id, sysid, compid) 做流内防重放；
//! * v1 与未签名的 v2 帧都按 `allow_unsigned` 处理。
//!
//! 发送侧不用 `SigningData::sign_message`：它的内部时间戳是私有的、只跟系统时钟走，
//! 跨重启无法保证严格递增。这里用同一个 crate 的公开 `MAVLinkV2MessageRaw` API 自行封签，
//! 时间戳来自共享的 `AtomicU64` 水位（gcsd 负责把水位落到数据目录）。
//! 接收侧仍直接使用 `SigningData::verify_signature`，防重放状态由它维护。

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// MAVLink 签名时间戳的 Unix 基线：2015-01-01T00:00:00Z。
pub const SIG_EPOCH_UNIX_SECS: u64 = 1_420_070_400;
/// 每秒 100000 个时间戳刻度（10 µs）。
pub const TIMESTAMP_TICKS_PER_SEC: u64 = 100_000;

/// 当前时间换算为签名时间戳（10 µs，自 2015-01-01 起）。时钟早于基线时返回 0。
pub fn timestamp_now() -> u64 {
    let micros = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_micros())
        .unwrap_or(0);
    let base = u128::from(SIG_EPOCH_UNIX_SECS) * 1_000_000;
    (micros.saturating_sub(base) / 10) as u64
}

/// 取出下一个严格递增的时间戳并写回水位：`next = max(prev + 1, now)`。
///
/// 多线程并发调用时用 CAS 重试，任何两次调用拿到的值都不相同。
/// 只有水位到达 `u64::MAX` 才会失去严格递增性（实际不可能到达）。
pub fn next_timestamp(watermark: &AtomicU64) -> u64 {
    let now = timestamp_now();
    let mut cur = watermark.load(Ordering::Acquire);
    loop {
        let next = cur.saturating_add(1).max(now);
        match watermark.compare_exchange_weak(cur, next, Ordering::AcqRel, Ordering::Acquire) {
            Ok(_) => return next,
            Err(actual) => cur = actual,
        }
    }
}

/// 会话签名配置。默认 `enabled = false`（不签名、不校验，行为与未引入签名前一致）。
#[derive(Debug, Clone, Default)]
pub struct SigningOptions {
    pub enabled: bool,
    /// 32 字节密钥（MAVLink signing secret key）。
    pub key: [u8; 32],
    /// 出站帧的 link id。
    pub link_id: u8,
    /// 是否接收未签名帧（含 MAVLink v1）；`false` = 严格模式，未签名一律拒收。
    pub allow_unsigned: bool,
    /// 已持久化的上一枚时间戳（0 = 无）。会话首帧时间戳保证严格大于它。
    pub min_timestamp: u64,
    /// 共享时间戳水位；每签一帧更新为刚用掉的值。`None` 时会话内部自建。
    pub timestamp: Option<Arc<AtomicU64>>,
}

/// 签名收发计数（会话持有，读数无锁）。
#[derive(Debug, Default)]
pub struct SigningCounters {
    /// 通过校验的签名帧。
    pub rx_signed: AtomicU64,
    /// 接收的未签名帧（v2 未置签名位，或 `allow_unsigned` 下放行的 v1）。
    pub rx_unsigned: AtomicU64,
    /// 签名帧校验失败：错误密钥、篡改、流内重放（时间戳不递增 / 新流过旧）。
    pub rx_bad: AtomicU64,
    /// 被丢弃的帧总数：`rx_bad` + 因未签名被拒的帧。
    pub rx_rejected: AtomicU64,
    /// 本会话已签名写出的帧数。
    pub tx_signed: AtomicU64,
}

impl SigningCounters {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn snapshot(&self) -> SigningStats {
        SigningStats {
            rx_signed: self.rx_signed.load(Ordering::Relaxed),
            rx_unsigned: self.rx_unsigned.load(Ordering::Relaxed),
            rx_bad: self.rx_bad.load(Ordering::Relaxed),
            rx_rejected: self.rx_rejected.load(Ordering::Relaxed),
            tx_signed: self.tx_signed.load(Ordering::Relaxed),
        }
    }
}

/// 签名计数快照（给 gcsd 组装 `signing.status`）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SigningStats {
    pub rx_signed: u64,
    pub rx_unsigned: u64,
    pub rx_bad: u64,
    pub rx_rejected: u64,
    pub tx_signed: u64,
}

impl SigningStats {
    /// 状态摘要：`disabled` / `signed` / `rejected` / `unsigned` / `waiting`。
    ///
    /// 收到过合法签名帧即 `signed`（同时保留 rx_bad 计数供界面提示）；
    /// 否则只要出现过被拒帧（坏签名或未签名被拒）就是 `rejected`；
    /// 否则收到过放行的未签名帧是 `unsigned`；尚未收到任何帧是 `waiting`。
    pub fn state(&self, enabled: bool) -> &'static str {
        if !enabled {
            return "disabled";
        }
        if self.rx_signed > 0 {
            "signed"
        } else if self.rx_rejected > 0 {
            "rejected"
        } else if self.rx_unsigned > 0 {
            "unsigned"
        } else {
            "waiting"
        }
    }
}

/// 从 `signing-state.json` 读取上次已用时间戳。文件不存在 → 0；损坏 → Err。
pub fn load_signing_timestamp(path: &Path) -> Result<u64, String> {
    let txt = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(format!("读取签名时间戳失败：{e}")),
    };
    parse_signing_state(&txt)
}

fn parse_signing_state(txt: &str) -> Result<u64, String> {
    let t = txt.trim();
    if let Ok(v) = t.parse::<u64>() {
        return Ok(v);
    }
    let key = "\"last_timestamp\"";
    let Some(pos) = t.find(key) else {
        return Err("signing-state.json 缺少 last_timestamp".to_string());
    };
    let rest = t[pos + key.len()..].trim_start();
    let Some(rest) = rest.strip_prefix(':') else {
        return Err("signing-state.json 的 last_timestamp 后缺少冒号".to_string());
    };
    let digits: String = rest
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits
        .parse::<u64>()
        .map_err(|_| "signing-state.json 的 last_timestamp 不是无符号整数".to_string())
}

/// 原子写 `signing-state.json`：先写临时文件再 rename，避免半截文件。
pub fn save_signing_timestamp(path: &Path, ts: u64) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, format!("{{\"last_timestamp\":{ts}}}\n"))
        .map_err(|e| format!("写签名时间戳临时文件失败：{e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("替换签名时间戳文件失败：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timestamp_now_is_reasonable() {
        // 2025-01-01 起的值至少是 10 年 * 1e5 刻度/秒
        let now = timestamp_now();
        assert!(now > 10 * 365 * 24 * 3600 * TIMESTAMP_TICKS_PER_SEC);
    }

    #[test]
    fn next_timestamp_is_strictly_monotonic_under_burst() {
        let wm = AtomicU64::new(0);
        let mut last = 0;
        for _ in 0..5000 {
            let before = timestamp_now();
            let next = next_timestamp(&wm);
            assert!(next > last, "时间戳必须严格递增：{next} <= {last}");
            // 不能拿调用之后的 timestamp_now() 比较：时钟在两次调用之间前进 1 tick 是正常的。
            assert!(next >= before);
            last = next;
        }
        assert_eq!(wm.load(Ordering::Acquire), last);
    }

    #[test]
    fn next_timestamp_never_goes_below_restored_floor_even_if_clock_rolls_back() {
        let future = timestamp_now() + 10 * TIMESTAMP_TICKS_PER_SEC;
        let wm = AtomicU64::new(future);
        assert_eq!(next_timestamp(&wm), future + 1);
        assert_eq!(next_timestamp(&wm), future + 2);
    }

    #[test]
    fn state_summary() {
        let mut s = SigningStats::default();
        assert_eq!(s.state(false), "disabled");
        assert_eq!(s.state(true), "waiting");
        s.rx_unsigned = 2;
        assert_eq!(s.state(true), "unsigned");
        s.rx_rejected = 1;
        assert_eq!(s.state(true), "rejected");
        s.rx_bad = 1;
        s.rx_signed = 3;
        assert_eq!(s.state(true), "signed");
    }

    #[test]
    fn signing_state_file_roundtrip() {
        let dir = std::env::temp_dir().join(format!("rgcs-signing-{}", std::process::id()));
        let path = dir.join("signing-state.json");
        let _ = std::fs::remove_file(&path);
        assert_eq!(load_signing_timestamp(&path).unwrap(), 0, "缺失文件按 0");
        save_signing_timestamp(&path, 123_456_789).unwrap();
        assert_eq!(load_signing_timestamp(&path).unwrap(), 123_456_789);
        save_signing_timestamp(&path, 123_456_790).unwrap();
        assert_eq!(load_signing_timestamp(&path).unwrap(), 123_456_790);
        std::fs::write(&path, "not json").unwrap();
        assert!(load_signing_timestamp(&path).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

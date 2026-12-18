//! 收发计数器与"新鲜度"时间戳。`server` 用它们算 1 Hz 的 stats 与 link_quality。

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use tokio::sync::Mutex;

#[derive(Debug, Default)]
pub struct Counters {
    pub rx_msgs: AtomicU64,
    pub rx_bytes: AtomicU64,
    pub tx_msgs: AtomicU64,
    /// 累计发出的 MAVLink 线缆字节数（写出成功才加）。
    pub tx_bytes: AtomicU64,
    pub bad_frames: AtomicU64,
    /// 最近 1 秒内的收帧数，由 `tick` 每秒刷新一次。
    pub rx_last_second: AtomicU64,
    /// 最近 1 秒内收到的 MAVLink 线缆字节数（含 header/CRC/签名）。
    pub rx_bytes_last_second: AtomicU64,
    /// 最近 1 秒内发出的 MAVLink 帧数。
    pub tx_last_second: AtomicU64,
    /// 最近 1 秒内发出的 MAVLink 线缆字节数（含 header/CRC/签名）。
    pub tx_bytes_last_second: AtomicU64,
    /// 尚未到 `tick_second` 的当前窗口（发送侧）。
    tx_window_count: AtomicU64,
    tx_window_bytes: AtomicU64,
    fresh: Mutex<Freshness>,
}

#[derive(Debug)]
struct Freshness {
    last_heartbeat: Option<Instant>,
    last_attitude: Option<Instant>,
    last_any: Option<Instant>,
    /// 用于每秒统计
    window_start: Instant,
    window_count: u64,
    window_bytes: u64,
}

impl Default for Freshness {
    fn default() -> Self {
        let now = Instant::now();
        Self {
            last_heartbeat: None,
            last_attitude: None,
            last_any: None,
            window_start: now,
            window_count: 0,
            window_bytes: 0,
        }
    }
}

impl Counters {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn on_rx(&self, bytes: usize, msg: &crate::MavMessage) {
        self.rx_msgs.fetch_add(1, Ordering::Relaxed);
        self.rx_bytes.fetch_add(bytes as u64, Ordering::Relaxed);
        let mut f = self.fresh.lock().await;
        let now = Instant::now();
        f.last_any = Some(now);
        f.window_count += 1;
        f.window_bytes += bytes as u64;
        match msg {
            crate::MavMessage::HEARTBEAT(_) => f.last_heartbeat = Some(now),
            crate::MavMessage::ATTITUDE(_) => f.last_attitude = Some(now),
            _ => {}
        }
    }

    pub fn on_tx(&self, bytes: usize) {
        self.tx_msgs.fetch_add(1, Ordering::Relaxed);
        self.tx_bytes.fetch_add(bytes as u64, Ordering::Relaxed);
        self.tx_window_count.fetch_add(1, Ordering::Relaxed);
        self.tx_window_bytes
            .fetch_add(bytes as u64, Ordering::Relaxed);
    }

    /// 每秒调用一次：把当前窗口冻结到 `*_last_second`（上下行都是同一条 1 秒窗口）。
    ///
    /// 下行计数在 `Freshness` 锁内；上行用单独原子累加（`on_tx` 是同步的，不能 await 锁）。
    /// `swap(0)` 保证同一窗口不会被 snapshot 两次。
    pub async fn tick_second(&self) {
        let mut f = self.fresh.lock().await;
        self.rx_last_second.store(f.window_count, Ordering::Relaxed);
        self.rx_bytes_last_second
            .store(f.window_bytes, Ordering::Relaxed);
        f.window_count = 0;
        f.window_bytes = 0;
        f.window_start = Instant::now();
        self.tx_last_second.store(
            self.tx_window_count.swap(0, Ordering::Relaxed),
            Ordering::Relaxed,
        );
        self.tx_bytes_last_second.store(
            self.tx_window_bytes.swap(0, Ordering::Relaxed),
            Ordering::Relaxed,
        );
    }

    pub async fn heartbeat_age_s(&self) -> f32 {
        let f = self.fresh.lock().await;
        f.last_heartbeat
            .map_or(f32::INFINITY, |t| t.elapsed().as_secs_f32())
    }

    pub async fn attitude_age_s(&self) -> f32 {
        let f = self.fresh.lock().await;
        f.last_attitude
            .map_or(f32::INFINITY, |t| t.elapsed().as_secs_f32())
    }

    pub async fn any_age_s(&self) -> f32 {
        let f = self.fresh.lock().await;
        f.last_any
            .map_or(f32::INFINITY, |t| t.elapsed().as_secs_f32())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::heartbeat::heartbeat_message;

    #[tokio::test]
    async fn second_window_freezes_rx_and_tx_bytes_and_frames() {
        let c = Counters::new();
        c.on_rx(40, &heartbeat_message(0)).await;
        c.on_rx(21, &heartbeat_message(0)).await;
        c.on_tx(21);
        c.on_tx(43);
        c.tick_second().await;
        assert_eq!(c.rx_last_second.load(Ordering::Relaxed), 2);
        assert_eq!(c.rx_bytes_last_second.load(Ordering::Relaxed), 61);
        assert_eq!(c.tx_last_second.load(Ordering::Relaxed), 2);
        assert_eq!(c.tx_bytes_last_second.load(Ordering::Relaxed), 64);
        // 下一窗口独立计数；累计值不清零。
        c.on_tx(7);
        c.tick_second().await;
        assert_eq!(c.rx_last_second.load(Ordering::Relaxed), 0);
        assert_eq!(c.rx_bytes_last_second.load(Ordering::Relaxed), 0);
        assert_eq!(c.tx_last_second.load(Ordering::Relaxed), 1);
        assert_eq!(c.tx_bytes_last_second.load(Ordering::Relaxed), 7);
        assert_eq!(c.tx_msgs.load(Ordering::Relaxed), 3);
        assert_eq!(c.tx_bytes.load(Ordering::Relaxed), 71);
    }
}

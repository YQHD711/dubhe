//! 收发计数器与"新鲜度"时间戳。`server` 用它们算 1 Hz 的 stats 与 link_quality。

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use tokio::sync::Mutex;

#[derive(Debug, Default)]
pub struct Counters {
    pub rx_msgs: AtomicU64,
    pub rx_bytes: AtomicU64,
    pub tx_msgs: AtomicU64,
    pub bad_frames: AtomicU64,
    /// 最近 1 秒内的收帧数，由 `tick` 每秒刷新一次。
    pub rx_last_second: AtomicU64,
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
        match msg {
            crate::MavMessage::HEARTBEAT(_) => f.last_heartbeat = Some(now),
            crate::MavMessage::ATTITUDE(_) => f.last_attitude = Some(now),
            _ => {}
        }
    }

    pub fn on_tx(&self) {
        self.tx_msgs.fetch_add(1, Ordering::Relaxed);
    }

    /// 每秒调用一次：滚动 rx_last_second 窗口。
    pub async fn tick_second(&self) {
        let mut f = self.fresh.lock().await;
        self.rx_last_second.store(f.window_count, Ordering::Relaxed);
        f.window_count = 0;
        f.window_start = Instant::now();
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

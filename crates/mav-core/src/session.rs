//! 会话层：把一对 (Reader, Writer) 变成可用的 MAVLink 端点。
//!
//! * 读取任务：`AsyncMavlinkReader::read_any_message`（v1/v2 自动识别，PITFALLS A1）
//! * 写入任务：独占 `Writer`，按协商版本封帧，seq 自增
//! * 心跳任务：1 Hz
//!
//! 外部只看到三样：`send()`、`subscribe()`、`counters()`。

use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::Duration;

use mavlink::Message as _;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinHandle;
use tracing::{debug, info, warn};

use crate::counters::Counters;
use crate::heartbeat;
use crate::{
    Frame, GCS_COMPID, GCS_SYSID, MavMessage, MavlinkVersion, version_from_u8, version_to_u8,
};

#[derive(Debug, Clone)]
pub struct SessionConfig {
    /// 初始发送版本；链路观察到 v1 后自动降为 v1。
    pub initial_version: MavlinkVersion,
    /// 入站广播缓冲区；满了丢最旧（慢消费者绝不能阻塞链路）。
    pub broadcast_capacity: usize,
    /// 出站队列容量。
    pub outbox_capacity: usize,
    /// 心跳周期（A2 要求 1 Hz；可配置只为测试）。
    pub heartbeat_period: Duration,
    /// 建链后是否自动请求数据流。
    pub request_streams: bool,
}

impl Default for SessionConfig {
    fn default() -> Self {
        Self {
            initial_version: MavlinkVersion::V2,
            broadcast_capacity: 2048,
            outbox_capacity: 256,
            heartbeat_period: Duration::from_secs(1),
            request_streams: true,
        }
    }
}

/// 一条入站消息。
pub type Incoming = Frame;

pub struct MavSession {
    tx: mpsc::Sender<MavMessage>,
    rx: broadcast::Sender<Frame>,
    version: Arc<AtomicU8>,
    counters: Arc<Counters>,
    tasks: Vec<JoinHandle<()>>,
}

impl Drop for MavSession {
    fn drop(&mut self) {
        for t in &self.tasks {
            t.abort();
        }
    }
}

impl MavSession {
    pub fn start<R, W>(reader: R, writer: W, cfg: SessionConfig) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let (out_tx, out_rx) = mpsc::channel::<MavMessage>(cfg.outbox_capacity);
        let (in_tx, _in_rx) = broadcast::channel::<Frame>(cfg.broadcast_capacity);
        let version = Arc::new(AtomicU8::new(version_to_u8(cfg.initial_version)));
        let counters = Arc::new(Counters::new());
        let mut tasks = Vec::new();

        // ---- 读取任务 ----
        {
            let in_tx = in_tx.clone();
            let counters = counters.clone();
            let version = version.clone();
            let mut reader = mavlink::AsyncMavlinkReader::new(reader);
            tasks.push(tokio::spawn(async move {
                loop {
                    // 用 raw 读法而不是 read_any_message：只有 raw 保留了
                    // **这一帧**到底是 v1 还是 v2（PITFALLS A1），而版本必须
                    // 逐帧知道——发送侧要跟着链路走，混用版本飞控会丢包。
                    match reader.read_any_raw_message::<MavMessage>().await {
                        Ok(raw) => {
                            let v = raw.version();
                            version.store(version_to_u8(v), Ordering::Relaxed);
                            let header = mavlink::MavHeader {
                                system_id: raw.system_id(),
                                component_id: raw.component_id(),
                                sequence: raw.sequence(),
                            };
                            match MavMessage::parse(v, raw.message_id(), raw.payload()) {
                                Ok(msg) => {
                                    counters.on_rx(raw.payload().len() + 12, &msg).await;
                                    debug!(
                                        sysid = header.system_id,
                                        compid = header.component_id,
                                        name = msg.message_name(),
                                        version = ?v,
                                        "rx"
                                    );
                                    // 没有订阅者时 send 会失败，这不是错误。
                                    let _ = in_tx.send(Frame {
                                        header,
                                        msg,
                                        version: v,
                                    });
                                }
                                Err(e) => {
                                    counters.bad_frames.fetch_add(1, Ordering::Relaxed);
                                    debug!(error = %e, "未知 msgid（方言外）");
                                }
                            }
                        }
                        Err(e) => {
                            counters.bad_frames.fetch_add(1, Ordering::Relaxed);
                            warn!(error = %e, "mavlink read error —— 结束读任务，交给上层重连");
                            return;
                        }
                    }
                }
            }));
        }

        // ---- 写入任务 ----
        {
            let mut out_rx = out_rx;
            let counters = counters.clone();
            let version = version.clone();
            let mut writer = writer;
            let mut seq: u8 = 0;
            tasks.push(tokio::spawn(async move {
                while let Some(msg) = out_rx.recv().await {
                    let v = version_from_u8(version.load(Ordering::Relaxed));
                    let header = mavlink::MavHeader {
                        system_id: u32::from(GCS_SYSID),
                        component_id: GCS_COMPID,
                        sequence: seq,
                    };
                    seq = seq.wrapping_add(1);
                    match mavlink::write_versioned_msg_async(&mut writer, v, header, &msg).await {
                        Ok(_) => counters.on_tx(),
                        Err(e) => {
                            warn!(error = %e, "mavlink write error —— 结束写任务");
                            return;
                        }
                    }
                }
            }));
        }

        // ---- 心跳任务 ----
        {
            let tx = out_tx.clone();
            let period = cfg.heartbeat_period;
            tasks.push(tokio::spawn(heartbeat::run(tx, period)));
        }

        let session = Self {
            tx: out_tx,
            rx: in_tx,
            version,
            counters,
            tasks,
        };

        if cfg.request_streams {
            let tx = session.tx.clone();
            tokio::spawn(async move {
                // 建链后 300ms 再请求：SITL 与真机都能容忍立刻到达的
                // MESSAGE_INTERVAL，但刚连上时飞控可能还在同步参数，稍等更稳。
                tokio::time::sleep(Duration::from_millis(300)).await;
                for m in crate::streams::stream_requests() {
                    if tx.send(m).await.is_err() {
                        return;
                    }
                }
                info!("requested data streams");
            });
        }

        session
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Frame> {
        self.rx.subscribe()
    }

    pub fn counters(&self) -> Arc<Counters> {
        self.counters.clone()
    }

    pub async fn send(&self, msg: MavMessage) -> bool {
        self.tx.send(msg).await.is_ok()
    }

    pub fn sender(&self) -> mpsc::Sender<MavMessage> {
        self.tx.clone()
    }

    pub fn version(&self) -> MavlinkVersion {
        version_from_u8(self.version.load(Ordering::Relaxed))
    }
}

//! 遥测枢纽：聚合状态 + 定频推送。
//!
//! 架构（对应 PITFALLS F2 与 proto/frames.md §4）：
//!
//! * 只有一个 `Aggregator`，被所有客户端共享；**每帧只编码一次**，广播给所有人。
//! * 推送走 `broadcast`，慢客户端拿到 `Lagged` 时**丢最旧帧**而不是阻塞链路。
//! * 没有订阅者时仍然聚合（dirty 会被及时清掉），不会积累。

use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::time::Instant;

use bytes::Bytes;
use mav_core::mavlink::Message as _;
use telemetry::Aggregator;
use tokio::sync::{Mutex, broadcast};
use tracing::warn;

use crate::protocol::{Entry, encode_telemetry, entries_from_mask};

#[derive(Debug, Clone, serde::Serialize)]
pub struct FieldMeta {
    pub id: u16,
    pub name: &'static str,
    pub unit: &'static str,
}

/// 一条原始 MAVLink 消息（Raw Messages 面板用，见 `proto/raw.md`）。
///
/// `json` 是**已经组装好的整帧文本**：多个客户端共享同一份，
/// 所以序列化只做一次（每个连接各序列化一次是 CPU 灾难）。
#[derive(Clone, Debug)]
pub struct RawMsg {
    pub name: String,
    pub sysid: u8,
    pub compid: u8,
    pub t: f64,
    pub json: Arc<String>,
}

pub struct Hub {
    state: Mutex<Aggregator>,
    frames: broadcast::Sender<Arc<Bytes>>,
    control: broadcast::Sender<Arc<String>>,
    /// 原始消息广播（容量小：只在有人订阅时才有内容）
    raw: broadcast::Sender<RawMsg>,
    /// 序列化次数（用于统计：确认"没有订阅者时不序列化"）
    pub raw_serialized: AtomicU64,
    /// 回放时间轴；live 模式下为 `None`（控制帧会回 `not_replay`）
    replay: std::sync::Mutex<Option<Arc<crate::replay_ctl::ReplayCtl>>>,
    /// 参数写入队列（阶段 2）。`None` = 链路不支持写入（回放/合成源）
    write_tx: std::sync::Mutex<Option<crate::param_write::WriteTx>>,
    /// 任务命令队列（阶段 3）
    mission_tx: std::sync::Mutex<Option<crate::mission_cmd::MissionTx>>,
    /// 通用命令队列（proto/command.md）
    command_tx: std::sync::Mutex<Option<crate::command_cmd::CommandTx>>,
    manual_tx: std::sync::Mutex<Option<tokio::sync::mpsc::Sender<crate::manual_cmd::ManualInput>>>,
    /// GUIDED 位置目标队列（"点击飞到此处"）。同样**不排队等 ACK**，理由见 `set_guided`。
    guided_tx: std::sync::Mutex<Option<tokio::sync::mpsc::Sender<crate::guided_cmd::GotoTarget>>>,
    /// 最后一次识别出的飞控身份（`vehicle.info` 帧）。
    ///
    /// 为什么要存：AUTOPILOT_VERSION 每条链路只请求一次，而前端随时可能刷新页面
    /// 重连。只广播不存，后连的客户端就永远看不到这行信息，只能等下次重连飞控。
    /// 存的是**已经组装好的 JSON**：新连接直接抄走，不需要重新解析。
    vehicle_info: std::sync::Mutex<Option<Arc<serde_json::Value>>>,
    command_seq: AtomicU64,
    /// 写入请求号分配器
    write_seq: AtomicU64,
    pub seq: AtomicU32,
    started: Instant,
    pub rx_frames: AtomicU64,
    pub push_count: AtomicU64,
    pub drop_frames: AtomicU64,
    pub clients: AtomicU64,
    no_subscriber_logged: std::sync::atomic::AtomicBool,
    /// 运行期切换数据源：server 收 "link.connect" -> 投递新 source 字符串 -> gcsd 重建链路。
    /// 用 mpsc 而不是 watch：切换是有序命令，不需要"最新值覆盖"语义。
    link_tx: std::sync::Mutex<Option<tokio::sync::mpsc::Sender<String>>>,
}

impl Hub {
    pub fn new(capacity: usize) -> Arc<Self> {
        let (frames, _) = broadcast::channel(capacity);
        let (control, _) = broadcast::channel(64);
        let (raw, _) = broadcast::channel(512);
        Arc::new(Self {
            state: Mutex::new(Aggregator::new()),
            frames,
            control,
            raw,
            raw_serialized: AtomicU64::new(0),
            replay: std::sync::Mutex::new(None),
            write_tx: std::sync::Mutex::new(None),
            mission_tx: std::sync::Mutex::new(None),
            command_tx: std::sync::Mutex::new(None),
            manual_tx: std::sync::Mutex::new(None),
            guided_tx: std::sync::Mutex::new(None),
            vehicle_info: std::sync::Mutex::new(None),
            command_seq: AtomicU64::new(1),
            write_seq: AtomicU64::new(1),
            seq: AtomicU32::new(0),
            started: Instant::now(),
            rx_frames: AtomicU64::new(0),
            push_count: AtomicU64::new(0),
            drop_frames: AtomicU64::new(0),
            clients: AtomicU64::new(0),
            no_subscriber_logged: std::sync::atomic::AtomicBool::new(false),
            link_tx: std::sync::Mutex::new(None),
        })
    }

    /// 由 gcsd 在启动时注入：接收"换数据源"请求。
    pub fn set_link_sender(&self, tx: tokio::sync::mpsc::Sender<String>) {
        *self.link_tx.lock().expect("link_tx poisoned") = Some(tx);
    }

    /// 请求切换数据源。回 Err 表示当前没有可切换的链路（回放模式 / 合成源）。
    pub fn switch_link(&self, source: String) -> Result<(), &'static str> {
        let guard = self.link_tx.lock().expect("link_tx poisoned");
        match guard.as_ref() {
            Some(tx) => tx.try_send(source).map_err(|_| "busy"),
            None => Err("not_switchable"),
        }
    }

    pub fn uptime_s(&self) -> f64 {
        self.started.elapsed().as_secs_f64()
    }

    /// 喂一条聚合结果（由 gcsd 的读消息循环调用）。
    pub async fn update(&self, msg: &mav_core::MavMessage) {
        let mut st = self.state.lock().await;
        st.on_message(msg);
        self.rx_frames.fetch_add(1, Ordering::Relaxed);
    }

    /// 只读访问聚合器（`recorder` 做 `/gcs/telemetry` 全量镜像时用）。
    ///
    /// 为什么需要这个而不是让调用方先把定长帧 encode 出去再 decode 回来：
    /// 那是白走一趟 encode→decode，而且**会丢掉"哪些字段曾经有效"的信息**——
    /// 没收到过的字段是 0.0，解码方无法区分"真的是 0"和"还没收到"。
    pub async fn with_aggregator<R>(&self, f: impl FnOnce(&Aggregator) -> R) -> R {
        let st = self.state.lock().await;
        f(&st)
    }

    pub async fn set_fields(&self, f: impl FnOnce(&mut Aggregator)) {
        let mut st = self.state.lock().await;
        f(&mut st);
    }

    pub fn subscribe_frames(&self) -> broadcast::Receiver<Arc<Bytes>> {
        self.frames.subscribe()
    }

    pub fn subscribe_control(&self) -> broadcast::Receiver<Arc<String>> {
        self.control.subscribe()
    }

    /// 挂上回放控制器（`gcsd --source mcap:` 时调用）。
    ///
    /// 用 `std::sync::Mutex` 而不是 tokio 的：临界区只有一次赋值/克隆，没有 await。
    pub fn set_replay(&self, ctl: Arc<crate::replay_ctl::ReplayCtl>) {
        *self.replay.lock().expect("replay lock") = Some(ctl);
    }

    pub fn replay(&self) -> Option<Arc<crate::replay_ctl::ReplayCtl>> {
        self.replay.lock().expect("replay lock").clone()
    }

    /// 注册参数写入队列（`gcsd` 在 live 链路下调用）。
    pub fn set_param_writer(&self, tx: crate::param_write::WriteTx) {
        *self.write_tx.lock().expect("write_tx lock") = Some(tx);
    }

    /// 提交一次写入。返回分配到的请求号。
    ///
    /// 队列满说明前面还有一堆未完成的写（串行队列），此时**直接拒绝**而不是排队等——
    /// 让用户知道"现在发不进去"，比静默积压好。
    pub fn submit_param_write(&self, name: String, value: f32) -> Result<u64, String> {
        let tx = {
            let g = self.write_tx.lock().expect("write_tx lock");
            g.clone()
        };
        let Some(tx) = tx else {
            return Err("not_writable".into());
        };
        let id = self.write_seq.fetch_add(1, Ordering::Relaxed);
        let cmd = crate::param_write::WriteCmd { id, name, value };
        tx.try_send(cmd).map_err(|e| match e {
            tokio::sync::mpsc::error::TrySendError::Full(_) => "busy".to_string(),
            tokio::sync::mpsc::error::TrySendError::Closed(_) => "not_writable".to_string(),
        })?;
        Ok(id)
    }

    /// 手动控制通道。**刻意与 command_tx 分开**：
    ///
    /// `COMMAND_LONG` 是排队 + 等 ACK 的（一次一条），
    /// 而 `MANUAL_CONTROL` 是**高频无回执**的流（20 Hz，丢一帧无所谓）。
    /// 塞进命令队列会把队列打满，导致用户的解锁/切模式命令全被拒。
    pub fn set_manual(&self, tx: tokio::sync::mpsc::Sender<crate::manual_cmd::ManualInput>) {
        *self.manual_tx.lock().expect("manual_tx lock") = Some(tx);
    }

    /// 提交一帧手动控制。**不排队**：满了就丢当前帧（下一帧 50 ms 后就来）。
    pub fn submit_manual(&self, input: crate::manual_cmd::ManualInput) -> Result<(), String> {
        let tx = self.manual_tx.lock().expect("manual_tx lock").clone();
        let Some(tx) = tx else {
            return Err("not_supported".into());
        };
        // try_send 失败就丢：手动控制不能阻塞，也不能积压（积压会让摇杆动作延迟）
        let _ = tx.try_send(input);
        Ok(())
    }

    /// GUIDED 位置目标通道（"点击飞到此处"）。**与 `command_tx` 分开**：
    ///
    /// `SET_POSITION_TARGET_GLOBAL_INT`(86) 是**独立消息**，不是 `COMMAND_LONG`——
    /// 飞控不回 ACK，而且需要 ~1 Hz 重发（ArduPilot 的位置目标有 3 s 超时）。
    /// 它塞进命令队列会占死队列，让解锁 / 切模式全被拒（同 `set_manual`）。
    pub fn set_guided(&self, tx: tokio::sync::mpsc::Sender<crate::guided_cmd::GotoTarget>) {
        *self.guided_tx.lock().expect("guided_tx lock") = Some(tx);
    }

    /// 提交一次"飞到此处"。
    ///
    /// 与 `submit_manual` 不同：这里**返回队列状态**而不是静默丢弃——
    /// 用户点一次就是一次明确意图，丢了他只会觉得"点了没反应"。
    pub fn submit_guided(&self, target: crate::guided_cmd::GotoTarget) -> Result<(), String> {
        let tx = self.guided_tx.lock().expect("guided_tx lock").clone();
        let Some(tx) = tx else {
            // 回放 / 合成源没有 MAVLink 链路 —— 预期行为，不是接线漏了。
            tracing::debug!("submit_guided: 当前数据源没有链路（回放/合成源）");
            return Err("not_supported".into());
        };
        tx.try_send(target).map_err(|e| match e {
            tokio::sync::mpsc::error::TrySendError::Full(_) => "busy".to_string(),
            tokio::sync::mpsc::error::TrySendError::Closed(_) => "not_supported".to_string(),
        })
    }

    pub fn set_command(&self, tx: crate::command_cmd::CommandTx) {
        *self.command_tx.lock().expect("command_tx lock") = Some(tx);
    }

    pub fn submit_command(&self, command: u16, params: [f32; 7]) -> Result<u64, String> {
        let tx = self.command_tx.lock().expect("command_tx lock").clone();
        let Some(tx) = tx else {
            return Err("not_supported".into());
        };
        let id = self.command_seq.fetch_add(1, Ordering::Relaxed);
        tx.try_send(crate::command_cmd::CommandCmd {
            id,
            command,
            params,
        })
        .map_err(|e| match e {
            tokio::sync::mpsc::error::TrySendError::Full(_) => "busy".to_string(),
            tokio::sync::mpsc::error::TrySendError::Closed(_) => "not_supported".to_string(),
        })?;
        Ok(id)
    }

    pub fn set_mission(&self, tx: crate::mission_cmd::MissionTx) {
        *self.mission_tx.lock().expect("mission_tx lock") = Some(tx);
    }

    pub fn submit_mission(&self, cmd: crate::mission_cmd::MissionCmd) -> Result<(), String> {
        let tx = self.mission_tx.lock().expect("mission_tx lock").clone();
        let Some(tx) = tx else {
            // 合成源与回放模式没有 MAVLink 链路，自然没有任务通道 —— 这是预期行为，
            // 不是"接线漏了"。用户看到的应该是 not_supported 而不是一条惊悚的 warn。
            tracing::debug!("submit_mission: 当前数据源没有链路（回放/合成源）");
            return Err("not_supported".into());
        };
        tx.try_send(cmd).map_err(|e| match e {
            tokio::sync::mpsc::error::TrySendError::Full(_) => "busy".to_string(),
            tokio::sync::mpsc::error::TrySendError::Closed(_) => "not_supported".to_string(),
        })
    }

    ///
    /// 当前是否已解锁。
    ///
    /// 从**最新一帧遥测**里读（字段 36 = armed），不使用 `latest()` 之外的推导——
    /// 摇杆每 50 ms 调一次，不能再加锁读更多东西。
    pub async fn is_armed(&self) -> bool {
        let g = self.state.lock().await;
        g.is_valid(36) && g.value(36) > 0.5
    }

    ///
    /// 当前飞行模式编号（遥测字段 37 = `custom_mode`）。`None` = 还没收到心跳。
    ///
    /// 与 `is_armed` 同一条路径：只读聚合器，不加额外状态。
    /// "点飞到此处"必须先确认模式——非 GUIDED 下飞控会**静默忽略**
    /// `SET_POSITION_TARGET_GLOBAL_INT`，用户看到的是"点了没反应"。
    pub async fn custom_mode(&self) -> Option<f32> {
        let g = self.state.lock().await;
        if g.is_valid(37) {
            Some(g.value(37))
        } else {
            None
        }
    }

    /// 记录并广播一次飞控身份（`vehicle.info`，见 [`crate::vehicle_info`]）。
    ///
    /// 两件事一起做：存一份给后连的客户端（见字段注释），并广播给当前在线的人。
    /// 内容由 gcsd 在收到 AUTOPILOT_VERSION 后组装——这里不解析 MAVLink。
    pub fn set_vehicle_info(&self, frame: serde_json::Value) {
        let text = frame.to_string();
        *self.vehicle_info.lock().expect("vehicle_info lock") = Some(Arc::new(frame));
        let _ = self.control.send(Arc::new(text));
    }

    /// 最后一次识别出的飞控身份；`None` = 还没收到 AUTOPILOT_VERSION。
    ///
    /// 给新连接用（`hello` 里带一份），前端不必等到下一次广播。
    pub fn vehicle_info(&self) -> Option<Arc<serde_json::Value>> {
        self.vehicle_info.lock().expect("vehicle_info lock").clone()
    }

    pub fn subscribe_raw(&self) -> broadcast::Receiver<RawMsg> {
        self.raw.subscribe()
    }

    /// 发布一条原始消息。**没有订阅者时直接返回，不序列化**——
    /// 这是 `proto/raw.md` §4 的规则 1，也是不给正常使用付代价的关键。
    ///
    /// **STATUSTEXT 是例外**：它是飞控对用户的回话（"Arming failed: ..."、
    /// "EKF variance"），不该要求用户先订阅 raw 才能看到。
    /// 所以这条单独推到 control 通道，所有 WS 客户端无条件收到。
    pub fn publish_raw(&self, header: &mav_core::mavlink::MavHeader, msg: &mav_core::MavMessage) {
        // 先处理 STATUSTEXT：它的广播与 raw 订阅无关，必须在 early-return 之前。
        if let mav_core::MavMessage::STATUSTEXT(d) = msg {
            let t = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|x| x.as_secs_f64())
                .unwrap_or(0.0);
            // severities 0..7，见 MAV_SEVERITY；未知值原样带出去让前端自己决定怎么染色。
            let text = d
                .text
                .to_str()
                .unwrap_or("")
                .trim_end_matches('\0')
                .to_string();
            let frame = serde_json::json!({
                "type": "statustext",
                "severity": d.severity as u8,
                "text": text,
                "sysid": header.system_id.min(255),
                "compid": header.component_id,
                "t": t,
            });
            self.broadcast_control(frame.to_string());
        }

        if self.raw.receiver_count() == 0 {
            return;
        }
        let Ok(value) = serde_json::to_value(msg) else {
            return;
        };
        let mut obj = match value.as_object() {
            Some(o) => o.clone(),
            None => return,
        };
        // mavlink 的 serde 形状是扁平的，消息名放在 "type" 键里（见 mav-core/tests/json_shape.rs）。
        // 但我们的控制帧也用 "type"，所以这里取出来改名成 "msg"。
        let name = obj
            .remove("type")
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_else(|| msg.message_name().to_string());
        let t = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs_f64())
            .unwrap_or(0.0);
        let sysid = header.system_id.min(255) as u8;
        let payload = serde_json::json!({
            "type": "raw",
            "msg": name,
            "sysid": sysid,
            "compid": header.component_id,
            "seq": header.sequence,
            "t": t,
            "fields": obj,
        });
        self.raw_serialized.fetch_add(1, Ordering::Relaxed);
        let _ = self.raw.send(RawMsg {
            name,
            sysid,
            compid: header.component_id,
            t,
            json: Arc::new(payload.to_string()),
        });
    }

    /// 广播一条控制帧（JSON），例如队列里 `status` 变化。
    pub fn broadcast_control(&self, json: String) {
        let _ = self.control.send(Arc::new(json));
    }

    /// 完整快照（新客户端连上时用）。
    pub async fn snapshot(&self) -> Arc<Bytes> {
        let st = self.state.lock().await;
        let mut entries: Vec<Entry> = Vec::with_capacity(telemetry::FIELDS.len());
        entries_from_mask(st.all_valid(), |id| st.value(id), &mut entries);
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        Arc::new(encode_telemetry(seq, self.uptime_s() as f32, &entries))
    }

    /// 推送循环：定频把 dirty 字段编码成一帧广播。
    pub fn spawn_pusher(self: &Arc<Self>, push_hz: f32) {
        let hub = self.clone();
        tokio::spawn(async move {
            let period = std::time::Duration::from_secs_f32(1.0 / push_hz.max(1.0));
            let mut ticker = tokio::time::interval(period);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut entries: Vec<Entry> = Vec::with_capacity(telemetry::FIELDS.len());
            loop {
                ticker.tick().await;
                let mask = {
                    let mut st = hub.state.lock().await;
                    st.take_dirty()
                };
                if mask == 0 {
                    continue;
                }
                let st = hub.state.lock().await;
                entries_from_mask(mask, |id| st.value(id), &mut entries);
                drop(st);
                let seq = hub.seq.fetch_add(1, Ordering::Relaxed);
                let frame = Arc::new(encode_telemetry(seq, hub.uptime_s() as f32, &entries));
                // 无订阅者时 send 失败：不是错误，继续跑（只提示一次，避免刷屏）。
                if hub.frames.send(frame).is_err()
                    && !hub.no_subscriber_logged.swap(true, Ordering::Relaxed)
                {
                    warn!("暂时没有 WebSocket 订阅者（继续聚合，客户端连上即开始推送）");
                }
                hub.push_count.fetch_add(1, Ordering::Relaxed);
            }
        });
    }

    pub fn field_meta(&self) -> Vec<FieldMeta> {
        telemetry::FIELDS
            .iter()
            .map(|f| FieldMeta {
                id: f.id,
                name: f.name,
                unit: f.unit,
            })
            .collect()
    }
}

//! 跨任务的参数共享视图（阶段 2 接线用）。
//!
//! 分工：
//! * **gcsd 的链路任务**拥有 [`crate::ParamService`]（有状态机、要发请求），
//!   每收到一条 `PARAM_VALUE` 就 [`ParamsHandle::publish`] 一次；
//! * **server 的 WS 连接**只持有 [`ParamsHandle`]（`Clone` + `Send + Sync`，`Arc` 内部），
//!   读取元数据/快照/搜索结果，并可用 [`ParamsHandle::request_all`] 请求 gcsd 重新拉全量。
//!
//! 为什么不是直接把 `ParamService` 塞进 `Arc<Mutex<..>>`：
//! [`crate::ParamService`] 的 `poll`/`on_param_value` 都是 `&mut self`，锁在链路任务与
//! WS 任务之间来回抖动没有收益；这里只共享**只读快照 + 三个原子量 + 一个请求位**，
//! 读写都不需要 `await`，WS 侧永远不会被链路侧阻塞。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use crate::meta::{ParamIndex, ParamMeta};
use crate::service::{IncomingParam, ParamStage, ParamType};

/// 一条参数的当前值（= `PARAM_VALUE` 的内容）。
#[derive(Debug, Clone, PartialEq)]
pub struct ParamValue {
    /// 参数名（飞控写法，无机型前缀）
    pub name: String,
    /// 值（MAVLink 原始 f32）
    pub value: f32,
    /// MAV_PARAM_TYPE_*
    pub param_type: ParamType,
    /// 飞控侧序号（单条读取时为 0xFFFF = -1）
    pub index: u16,
    /// 飞控侧参数总数
    pub count: u16,
}

/// 拉取进度快照。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParamsProgress {
    /// 已收到条数
    pub received: usize,
    /// 期望条数（飞控上报的 count；未知时退回 pdef 条数）
    pub total: usize,
    /// 阶段
    pub stage: ParamStage,
}

impl ParamsProgress {
    /// 协议里的 stage 字符串（`proto/params.md` §2：idle | fetching | retrying | done）。
    ///
    /// **Idle 必须单独映射成 "idle"**，不能并进 fetching：
    /// 契约第 44 行专门写了「别把 idle 映射成 fetching」——
    /// 否则从未拉取时前端会显示「正在拉取 0/0」，看起来在动其实什么都没发生。
    pub fn stage_str(&self) -> &'static str {
        match self.stage {
            ParamStage::Idle => "idle",
            ParamStage::Listing => "fetching",
            ParamStage::Retrying => "retrying",
            ParamStage::Done => "done",
        }
    }
}

struct Inner {
    meta: Arc<ParamIndex>,
    values: Mutex<HashMap<String, ParamValue>>,
    received: AtomicU64,
    total: AtomicU64,
    /// 0 = Idle, 1 = Listing, 2 = Retrying, 3 = Done
    stage: AtomicU8,
    /// WS 侧请求"重新拉全量"，由链路任务消费（一次性）
    fetch_req: AtomicBool,
    /// 累计请求次数（仅用于日志/统计）
    fetch_seq: AtomicU32,
}

fn stage_to_u8(s: ParamStage) -> u8 {
    match s {
        ParamStage::Idle => 0,
        ParamStage::Listing => 1,
        ParamStage::Retrying => 2,
        ParamStage::Done => 3,
    }
}

fn stage_from_u8(v: u8) -> ParamStage {
    match v {
        1 => ParamStage::Listing,
        2 => ParamStage::Retrying,
        3 => ParamStage::Done,
        _ => ParamStage::Idle,
    }
}

/// 参数共享句柄（`Clone` 廉价，内部 `Arc`）。
#[derive(Clone)]
pub struct ParamsHandle {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for ParamsHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let p = self.progress();
        f.debug_struct("ParamsHandle")
            .field("meta", &self.inner.meta.len())
            .field("received", &p.received)
            .field("total", &p.total)
            .field("stage", &p.stage)
            .finish()
    }
}

impl ParamsHandle {
    /// 用 pdef 索引建句柄（gcsd 启动时建一次，然后 clone 给链路任务与 server）。
    pub fn new(meta: Arc<ParamIndex>) -> Self {
        Self {
            inner: Arc::new(Inner {
                meta,
                values: Mutex::new(HashMap::new()),
                received: AtomicU64::new(0),
                total: AtomicU64::new(0),
                stage: AtomicU8::new(0),
                fetch_req: AtomicBool::new(false),
                fetch_seq: AtomicU32::new(0),
            }),
        }
    }

    /// 元数据索引（`Arc` 克隆，零拷贝）。
    pub fn snapshot_meta(&self) -> Arc<ParamIndex> {
        self.inner.meta.clone()
    }

    /// 服务端搜索（`proto/params.md` §3.5：搜索在服务端做）。
    ///
    /// 返回克隆的元数据条目：单次最多 `limit` 条（调用方限制 ≤200），克隆成本可接受。
    pub fn search(&self, q: &str, limit: usize) -> Vec<ParamMeta> {
        self.inner
            .meta
            .search(q, limit)
            .into_iter()
            .cloned()
            .collect()
    }

    /// 当前值快照（按名字排序，保证可复现）。
    pub fn snapshot_values(&self) -> Vec<ParamValue> {
        let guard = match self.inner.values.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        let mut out: Vec<ParamValue> = guard.values().cloned().collect();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        out
    }

    /// 进度快照。
    pub fn progress(&self) -> ParamsProgress {
        ParamsProgress {
            received: self.inner.received.load(Ordering::Relaxed) as usize,
            total: self.inner.total.load(Ordering::Relaxed) as usize,
            stage: stage_from_u8(self.inner.stage.load(Ordering::Relaxed)),
        }
    }

    /// 是否还需要（重新）拉全量 —— WS 收到 `params.list` 时用它决定要不要触发拉取。
    pub fn requires_all(&self) -> bool {
        let p = self.progress();
        !(p.received > 0 && p.total > 0 && p.received >= p.total && p.stage == ParamStage::Done)
    }

    /// 当前是否正在拉取（列表阶段 / 重传阶段）。
    ///
    /// 调用方（server）在 `params.list` 里据此**避免重复触发**：
    /// 已经在拉了就别让飞控把列表从头再推一遍。
    pub fn fetching(&self) -> bool {
        matches!(
            self.progress().stage,
            ParamStage::Listing | ParamStage::Retrying
        )
    }

    /// 请求链路任务重新拉全量（幂等：多次调用只算一次）。
    pub fn request_all(&self) {
        self.inner.fetch_seq.fetch_add(1, Ordering::Relaxed);
        self.inner.fetch_req.store(true, Ordering::Release);
    }

    /// 链路任务侧：取出并清除"重新拉全量"请求位。
    pub fn take_fetch_request(&self) -> bool {
        self.inner.fetch_req.swap(false, Ordering::AcqRel)
    }

    /// 累计被请求次数（日志用）。
    pub fn fetch_requests(&self) -> u32 {
        self.inner.fetch_seq.load(Ordering::Relaxed)
    }

    /// 链路任务侧：收到一条 `PARAM_VALUE` 后调用。
    pub fn publish(&self, p: IncomingParam) {
        let mut guard = match self.inner.values.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.insert(
            p.name.clone(),
            ParamValue {
                name: p.name,
                value: p.value,
                param_type: p.param_type,
                index: p.index,
                count: p.count,
            },
        );
        self.inner
            .received
            .store(guard.len() as u64, Ordering::Relaxed);
        if let Some(max_count) = guard.values().map(|v| v.count).max() {
            self.inner
                .total
                .fetch_max(u64::from(max_count), Ordering::Relaxed);
        }
    }

    /// 新链路建立时调用：把进度状态复位成 `Idle`。
    ///
    /// **为什么必须有**：链路断开时，参数服务会因为长时间收不到 PARAM_VALUE
    /// 从 `Listing` 转成 `Retrying`，这个状态被 handle 记住了。重连后新链路的
    /// 状态机是全新的 `Idle`，但 `fetching()` 读的是 handle 的**旧缓存**，
    /// 于是自动拉取会误判成「已经在拉了」而跳过 —— 表现为**重连后不重新拉参数**，
    /// 界面上显示的还是上一次的旧值。实测过：SITL 重启后 gcsd 日志出现
    /// `参数拉取已由客户端触发，跳过自动拉取`，然后一直没有新的 `参数拉取结束`。
    pub fn reset_for_new_link(&self) {
        self.inner.received.store(0, Ordering::Relaxed);
        self.inner.total.store(0, Ordering::Relaxed);
        self.inner
            .stage
            .store(stage_to_u8(ParamStage::Idle), Ordering::Relaxed);
        // 遗留的「重新拉取」请求位也要清掉。否则新链路的第一个 tick 会先消费
        // 这个陈旧请求（把状态机推到 Listing），紧接着 autofetch 看到 Listing
        // 就跳过 —— 结果偏偏是没有重新拉。
        // 诊断日志实测：第二次建链时 ticks=0 stage=Listing cached=Listing。
        self.inner.fetch_req.store(false, Ordering::Release);
    }

    /// 链路任务侧：同步状态机的进度与阶段。
    pub fn set_progress(&self, progress: ParamsProgress) {
        self.inner
            .received
            .store(progress.received as u64, Ordering::Relaxed);
        if progress.total > 0 {
            self.inner
                .total
                .store(progress.total as u64, Ordering::Relaxed);
        }
        self.inner
            .stage
            .store(stage_to_u8(progress.stage), Ordering::Relaxed);
    }

    /// pdef 元数据条数（`params.list` 分页时用）。
    pub fn meta_len(&self) -> usize {
        self.inner.meta.len()
    }
}

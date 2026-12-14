//! Rally（集结点）协议状态机（纯逻辑，不依赖 MAVLink，可完全单测）。
//!
//! ## 协议形状与任务/围栏都不同
//!
//! | | 方向 | 握手 |
//! |---|---|---|
//! | 任务 | 飞控来要，我们应答 | `MISSION_REQUEST` → `MISSION_ITEM` → `MISSION_ACK` |
//! | 围栏 | 我们主动推 | 飞控把点**原样回一份**当确认，没有最终 ACK |
//! | Rally | 双向都能主动 | 下载用 `RALLY_FETCH_POINT` 逐条问；上传推 `RALLY_POINT`，飞控原样回显 |
//!
//! 三件容易踩的事：
//!
//!   * **`idx` 从 0 开始**（围栏是从 1 开始，`FENCE_POINT` 的 0 留给 return point）。
//!     两个协议挨着实现，抄错下标的表现是"第一个点永远传不上去"，很难看出来。
//!   * **`count == 0` 是"清空"**，不是"没有点"。ArduPilot 收到 count=0 的
//!     `RALLY_POINT` 会把整个列表清掉 —— 所以清空**不需要**逐条删除，
//!     一条空消息就够，而且不会出现"删到一半断了"的中间态。
//!   * **下载要靠 idx=0 那一条的 count 才能知道总数**。协议没有独立的"总条数"
//!     消息，只能先问 0 号，从它的 count 字段读出总数，再逐条问。
//!     飞控没有集结点时回 count=0，此时应当立刻结束，而不是继续问 1 号。
//!
//! 与 `fence.rs` 一样，把协议逻辑与 IO 分开：飞控不在也能测全部分支
//! （超时、重传、乱序、清空、空列表），而这正是最容易写错的地方。

/// 一个集结点。
///
/// 字段语义照抄 MAVLink `RALLY_POINT`（#175）：
///   * `lat`/`lng` 度（链路上是 degE7 的 i32，进出都要转换）
///   * `alt` 中转/盘旋高度，`break_alt` 断点高度，都是**相对 home 的米**（i16）
///   * `land_dir` 降落朝向，**厘度**（0–35999，见 `cdeg` 辅助函数）
///   * `flags` 位掩码，见 `FLAG_*`
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RallyPoint {
    pub lat: f64,
    pub lng: f64,
    pub alt: i16,
    pub break_alt: i16,
    pub land_dir: u16,
    pub flags: u8,
}

/// 顺风降落（飞控据此选择进近方向）
pub const FLAG_FAVORABLE_WIND: u8 = 1;
/// 需要固定翼式进近（多旋翼机型上被忽略）
pub const FLAG_LAND_APPROACH: u8 = 2;
/// 高度是 AGL（离地）而不是相对 home
pub const FLAG_ALT_FRAME_AGL: u8 = 4;

/// 度 → 厘度，四舍五入并归一化到 0..36000。负数（-10°）要变成 35000 而不是 35990。
pub fn cdeg(deg: f64) -> u16 {
    if !deg.is_finite() {
        return 0;
    }
    let v = (deg * 100.0).round() % 36000.0;
    if v < 0.0 { (v + 36000.0) as u16 } else { v as u16 }
}

/// 厘度 → 度
pub fn cdeg_to_deg(v: u16) -> f64 {
    f64::from(v) / 100.0
}

impl RallyPoint {
    /// 构造时把明显越界的输入挡掉。越界的经纬度在链路上是 degE7 的 i32，
    /// 不校验会变成"飞到南太平洋"，而飞控不会替你拒绝。
    pub fn new(lat: f64, lng: f64, alt: i16, break_alt: i16, land_dir: u16, flags: u8) -> Option<Self> {
        if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lng) {
            return None;
        }
        Some(Self {
            lat,
            lng,
            alt,
            break_alt,
            land_dir,
            flags,
        })
    }
}

/// 从链路上抽出来的最小语义集。
#[derive(Debug, Clone, PartialEq)]
pub enum RallyMsg {
    /// 飞控发来的一个点。`count` 是飞控那边的总数（上传时用来核对，下载时用来定界）。
    Point {
        idx: u8,
        count: u8,
        point: RallyPoint,
    },
}

/// 我们该发什么。
#[derive(Debug, Clone, PartialEq)]
pub enum RallyTx {
    /// 请求第 idx 个点（下载，0 起）
    Fetch { idx: u8 },
    /// 推第 idx 个点（上传，0 起）
    Point {
        idx: u8,
        count: u8,
        point: RallyPoint,
    },
    /// 清空全部集结点（`count = 0` 的那一条）
    Clear,
}

/// 重传次数上限。飞控对重复的 fetch/point 是幂等的（覆盖同一个 idx）。
pub const MAX_RETRIES: u8 = 3;

/// 集结点数量上限：`count` 是 u8，最多 255。
pub const MAX_POINTS: usize = 255;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum State {
    Idle,
    Running,
    Done,
    Failed,
}

// ---------------------------------------------------------------------------
// 下载
// ---------------------------------------------------------------------------

pub struct Downloader {
    /// 下一个要问的 idx
    next: u8,
    /// 飞控报告的总数（idx=0 那一条拿到之前是 None）
    count: Option<u8>,
    points: Vec<RallyPoint>,
    retries: u8,
    state: State,
    last_err: String,
}

impl Downloader {
    pub fn new() -> Self {
        Self {
            next: 0,
            count: None,
            points: Vec::new(),
            retries: 0,
            state: State::Idle,
            last_err: String::new(),
        }
    }

    pub fn state(&self) -> State {
        self.state
    }

    pub fn error(&self) -> &str {
        &self.last_err
    }

    pub fn points(&self) -> &[RallyPoint] {
        &self.points
    }

    pub fn into_points(self) -> Vec<RallyPoint> {
        self.points
    }

    /// 进度：(已收到, 总数)。总数未知时是 `None`。
    pub fn progress(&self) -> (usize, Option<u8>) {
        (self.points.len(), self.count)
    }

    /// 开始下载：先问 0 号，从它的 `count` 字段读出总数。
    pub fn start(&mut self) -> RallyTx {
        self.state = State::Running;
        self.next = 0;
        self.count = None;
        self.points.clear();
        self.retries = 0;
        RallyTx::Fetch { idx: 0 }
    }

    /// 消化一条飞控回执。`Ok(Some(tx))` = 继续问下一个；`Ok(None)` = 完成。
    pub fn on_message(&mut self, m: RallyMsg) -> Result<Option<RallyTx>, String> {
        let RallyMsg::Point { idx, count, point } = m;
        if self.state != State::Running {
            return Err("下载器不在运行状态".to_string());
        }
        // 飞控回的不是我们要的那一条：记错但不推进。乱序在这里不致命，
        // 只是多问一次；真正的伤害是把别人的点当成自己的存进去。
        if idx != self.next {
            return Err(format!("回执 idx={idx} 与期望 {} 不符", self.next));
        }
        self.retries = 0;

        // 第一条回执定界：飞控的 count 才是真值，不是我们猜的。
        if self.count.is_none() {
            self.count = Some(count);
            if count == 0 {
                // 没有集结点。**必须在这里结束**，否则会一直问 1..255 号，
                // 每个都超时重传三次，用户要等十几分钟才看到"空"。
                self.state = State::Done;
                return Ok(None);
            }
        }
        self.points.push(point);
        self.next = self.next.saturating_add(1);
        if self.next >= count {
            self.state = State::Done;
            return Ok(None);
        }
        Ok(Some(RallyTx::Fetch { idx: self.next }))
    }

    /// 超时：重问当前 idx；超过上限就失败。
    pub fn on_timeout(&mut self) -> Option<RallyTx> {
        if self.state != State::Running {
            return None;
        }
        if self.retries >= MAX_RETRIES {
            self.state = State::Failed;
            self.last_err = format!("第 {} 个集结点重试 {MAX_RETRIES} 次仍无回执", self.next);
            return None;
        }
        self.retries += 1;
        Some(RallyTx::Fetch { idx: self.next })
    }
}

impl Default for Downloader {
    fn default() -> Self {
        Self::new()
    }
}

// ---------------------------------------------------------------------------
// 上传
// ---------------------------------------------------------------------------

pub struct Uploader {
    points: Vec<RallyPoint>,
    /// 下一个要推的 idx（0 起）
    next: u8,
    retries: u8,
    state: State,
    last_err: String,
}

impl Uploader {
    pub fn new(points: Vec<RallyPoint>) -> Self {
        Self {
            points,
            next: 0,
            retries: 0,
            state: State::Idle,
            last_err: String::new(),
        }
    }

    pub fn state(&self) -> State {
        self.state
    }

    pub fn error(&self) -> &str {
        &self.last_err
    }

    pub fn start(&mut self) -> Result<RallyTx, String> {
        let n = self.points.len();
        if n == 0 {
            // 空列表走「清空」而不是「推 0 个点」：前者是协议里的明确动作，
            // 后者什么都不做，用户会以为清了其实没清。
            self.fail("没有集结点，清空请用 clear");
            return Err(self.last_err.clone());
        }
        if n > MAX_POINTS {
            self.fail(&format!("集结点最多 {MAX_POINTS} 个（count 是 u8）"));
            return Err(self.last_err.clone());
        }
        self.state = State::Running;
        self.next = 0;
        self.retries = 0;
        Ok(self.tx())
    }

    fn tx(&self) -> RallyTx {
        RallyTx::Point {
            idx: self.next,
            count: self.points.len() as u8,
            point: self.points[self.next as usize],
        }
    }

    pub fn on_message(&mut self, m: RallyMsg) -> Result<Option<RallyTx>, String> {
        let RallyMsg::Point { idx, count, .. } = m;
        if self.state != State::Running {
            return Err("上传器不在运行状态".to_string());
        }
        if idx != self.next {
            return Err(format!("回执 idx={idx} 与期望 {} 不符", self.next));
        }
        // 飞控那边认为的总数与我们不同：它按自己的 count 存，多出来的点会被丢掉。
        // 这种情况继续推没有意义，直接判失败并说清原因。
        if count != self.points.len() as u8 {
            self.fail(&format!(
                "飞控回执 count={count} 与本地上传数 {} 不符",
                self.points.len()
            ));
            return Err(self.last_err.clone());
        }
        self.retries = 0;
        self.next = self.next.saturating_add(1);
        if self.next as usize >= self.points.len() {
            self.state = State::Done;
            return Ok(None);
        }
        Ok(Some(self.tx()))
    }

    pub fn on_timeout(&mut self) -> Option<RallyTx> {
        if self.state != State::Running {
            return None;
        }
        if self.retries >= MAX_RETRIES {
            self.state = State::Failed;
            self.last_err = format!("第 {} 个集结点重试 {MAX_RETRIES} 次仍无回执", self.next);
            return None;
        }
        self.retries += 1;
        Some(self.tx())
    }

    fn fail(&mut self, msg: &str) {
        self.state = State::Failed;
        self.last_err = msg.to_string();
    }
}

/// 清空集结点：一条 `count = 0` 的消息，不需要逐条删除。
pub fn clear() -> RallyTx {
    RallyTx::Clear
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pt(lat: f64, lng: f64) -> RallyPoint {
        RallyPoint::new(lat, lng, 80, 40, 9000, FLAG_FAVORABLE_WIND).unwrap()
    }

    fn pts(n: usize) -> Vec<RallyPoint> {
        (0..n).map(|i| pt(47.0 + i as f64 * 0.001, 8.0)).collect()
    }

    #[test]
    fn cdeg_wraps_negative_angles() {
        assert_eq!(cdeg(0.0), 0);
        assert_eq!(cdeg(90.0), 9000);
        assert_eq!(cdeg(-10.0), 35000, "负角度要归一到 350°，不是 35990");
        assert_eq!(cdeg(359.999), 0, "35999.9 厘度四舍五入成 36000 → 归一成 0");
        assert_eq!(cdeg(f64::NAN), 0);
        assert!((cdeg_to_deg(9000) - 90.0).abs() < 1e-9);
    }

    #[test]
    fn rejects_out_of_range_coordinates() {
        assert!(RallyPoint::new(91.0, 8.0, 80, 40, 0, 0).is_none());
        assert!(RallyPoint::new(47.0, 181.0, 80, 40, 0, 0).is_none());
        assert!(RallyPoint::new(47.0, 8.0, 80, 40, 0, 0).is_some());
    }

    #[test]
    fn download_reads_count_from_first_reply() {
        let mut d = Downloader::new();
        assert_eq!(d.start(), RallyTx::Fetch { idx: 0 });
        // 0 号回执带 count=2
        let tx = d
            .on_message(RallyMsg::Point {
                idx: 0,
                count: 2,
                point: pt(47.0, 8.0),
            })
            .unwrap();
        assert_eq!(tx, Some(RallyTx::Fetch { idx: 1 }));
        assert_eq!(d.progress(), (1, Some(2)));
        // 1 号回执是最后一条
        let tx = d
            .on_message(RallyMsg::Point {
                idx: 1,
                count: 2,
                point: pt(47.001, 8.0),
            })
            .unwrap();
        assert_eq!(tx, None);
        assert_eq!(d.state(), State::Done);
        assert_eq!(d.points().len(), 2);
    }

    #[test]
    fn download_stops_immediately_when_vehicle_has_none() {
        // 没有集结点时 count=0：必须立刻结束，不能继续问 1 号
        let mut d = Downloader::new();
        d.start();
        let tx = d
            .on_message(RallyMsg::Point {
                idx: 0,
                count: 0,
                point: pt(0.0, 0.0),
            })
            .unwrap();
        assert_eq!(tx, None);
        assert_eq!(d.state(), State::Done);
        assert!(d.points().is_empty());
    }

    #[test]
    fn download_out_of_order_reply_is_error_not_silent() {
        let mut d = Downloader::new();
        d.start();
        d.on_message(RallyMsg::Point {
            idx: 0,
            count: 3,
            point: pt(47.0, 8.0),
        })
        .unwrap();
        assert!(d
            .on_message(RallyMsg::Point {
                idx: 2,
                count: 3,
                point: pt(47.002, 8.0),
            })
            .is_err());
        // 状态没被污染：仍然在等 1 号
        assert_eq!(d.progress(), (1, Some(3)));
    }

    #[test]
    fn download_retries_then_fails() {
        let mut d = Downloader::new();
        d.start();
        for _ in 0..MAX_RETRIES {
            assert_eq!(d.on_timeout(), Some(RallyTx::Fetch { idx: 0 }));
        }
        assert_eq!(d.on_timeout(), None);
        assert_eq!(d.state(), State::Failed);
        assert!(d.error().contains("重试"));
    }

    #[test]
    fn upload_pushes_every_point_then_done() {
        let mut u = Uploader::new(pts(3));
        match u.start().unwrap() {
            RallyTx::Point { idx, count, .. } => {
                assert_eq!(idx, 0, "rally 的 idx 从 0 开始（围栏是从 1）");
                assert_eq!(count, 3);
            }
            other => panic!("期望 Point，得到 {other:?}"),
        }
        for i in 0..3u8 {
            let tx = u
                .on_message(RallyMsg::Point {
                    idx: i,
                    count: 3,
                    point: pt(47.0, 8.0),
                })
                .unwrap();
            if i < 2 {
                match tx {
                    Some(RallyTx::Point { idx, .. }) => assert_eq!(idx, i + 1),
                    other => panic!("期望继续推，得到 {other:?}"),
                }
            } else {
                assert_eq!(tx, None);
            }
        }
        assert_eq!(u.state(), State::Done);
    }

    #[test]
    fn upload_rejects_empty_and_oversized() {
        assert!(Uploader::new(vec![]).start().is_err());
        assert!(Uploader::new(pts(256)).start().is_err());
        assert!(Uploader::new(pts(255)).start().is_ok());
    }

    #[test]
    fn upload_count_mismatch_fails_loudly() {
        // 飞控认为总数是 2，我们推 3 个：第 3 个会被静默丢掉，
        // 与其"看起来成功"，不如明确失败。
        let mut u = Uploader::new(pts(3));
        u.start().unwrap();
        let r = u.on_message(RallyMsg::Point {
            idx: 0,
            count: 2,
            point: pt(47.0, 8.0),
        });
        assert!(r.is_err());
        assert_eq!(u.state(), State::Failed);
        assert!(u.error().contains("count"));
    }

    #[test]
    fn clear_is_a_single_message() {
        // count=0 一条就清空，不需要逐条删除（也就没有"删到一半"的中间态）
        assert_eq!(clear(), RallyTx::Clear);
    }
}

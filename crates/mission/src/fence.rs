//! 围栏点上传状态机（纯逻辑，不依赖 MAVLink，可完全单测）。
//!
//! **协议与任务上传完全不同，别套用任务那套**：
//!   任务：飞控逐条 `MISSION_REQUEST` 来要，我们应答；最后飞控发 `MISSION_ACK`。
//!   围栏：**我们主动逐条推** `FENCE_POINT`，飞控把收到的点**原样回一份**作为确认。
//!        没有总数字段之外的握手，也没有最终 ACK。
//!
//! 另外两点容易踩：
//!   * `idx` **从 1 开始**，0 保留给 return point（飞控文档原文）。
//!   * 点集之外还要把 `FENCE_TOTAL` 参数设成点数——那是参数通道的事，
//!     但顺序很重要：**先设参数再推点**，否则飞控会按旧的 TOTAL 拒绝多余的点。

/// 一个围栏顶点（WGS84 度）
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FencePoint {
    pub lat: f32,
    pub lng: f32,
}

/// 飞控回给我们的语义（只有一种：确认某个点）
#[derive(Debug, Clone, PartialEq)]
pub enum FenceMsg {
    /// 飞控原样回了一个点，表示 idx 这一条收到了
    Point { idx: u8 },
}

/// 我们该发什么
#[derive(Debug, Clone, PartialEq)]
pub enum FenceTx {
    /// 推第 idx 个点（1 起）
    Point {
        idx: u8,
        count: u8,
        point: FencePoint,
    },
}

/// 重传次数上限。飞控对重复的点是幂等的（覆盖同一个 idx）。
pub const MAX_RETRIES: u8 = 3;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum State {
    Idle,
    /// 正在推第 `next` 个点（1 起）
    Sending,
    Done,
    Failed,
}

pub struct Uploader {
    points: Vec<FencePoint>,
    /// 下一个要推的 idx（1 起）
    next: u8,
    retries: u8,
    state: State,
    last_err: String,
}

impl Uploader {
    pub fn new(points: Vec<FencePoint>) -> Self {
        Self {
            points,
            next: 1,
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

    /// 飞控 `FENCE_TOTAL` 是 u8，超过 255 个点无处安放——在入口就拒掉，
    /// 而不是让它推到一半才失败（那时飞控里的围栏是残缺的）。
    pub fn start(&mut self) -> Result<(u8, FenceTx), String> {
        let n = self.points.len();
        if n == 0 {
            self.fail("没有围栏点");
            return Err(self.last_err.clone());
        }
        if n > 255 {
            self.fail("围栏点最多 255 个（FENCE_TOTAL 是 u8）");
            return Err(self.last_err.clone());
        }
        self.state = State::Sending;
        self.next = 1;
        self.retries = 0;
        Ok((n as u8, self.tx()))
    }

    fn tx(&self) -> FenceTx {
        let p = self.points[(self.next - 1) as usize];
        FenceTx::Point {
            idx: self.next,
            count: self.points.len() as u8,
            point: p,
        }
    }

    /// 消化一条飞控回执。Ok(Some(tx)) = 继续推下一个点；Ok(None) = 全部推完。
    pub fn on_message(&mut self, m: FenceMsg) -> Result<Option<FenceTx>, String> {
        match m {
            FenceMsg::Point { idx } => {
                if idx != self.next {
                    // 乱序回执：不致命，按已收到处理会让状态错位，所以只记日志不推进
                    return Err(format!("回执 idx={idx} 与期望 {} 不符", self.next));
                }
                self.retries = 0;
                self.next += 1;
                if self.next as usize > self.points.len() {
                    self.state = State::Done;
                    return Ok(None);
                }
                Ok(Some(self.tx()))
            }
        }
    }

    /// 超时：重推当前点；超过上限就失败
    pub fn on_timeout(&mut self) -> Option<FenceTx> {
        if self.state != State::Sending {
            return None;
        }
        if self.retries >= MAX_RETRIES {
            self.fail(&format!(
                "第 {} 个点重试 {} 次仍无回执",
                self.next, MAX_RETRIES
            ));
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

#[cfg(test)]
mod tests {
    use super::*;

    fn pts(n: usize) -> Vec<FencePoint> {
        (0..n)
            .map(|i| FencePoint {
                lat: 47.0 + i as f32 * 0.001,
                lng: 8.0 + i as f32 * 0.001,
            })
            .collect()
    }

    #[test]
    fn sends_points_one_by_one() {
        let mut u = Uploader::new(pts(3));
        let (n, tx) = u.start().unwrap();
        assert_eq!(n, 3);
        match tx {
            FenceTx::Point { idx, count, .. } => {
                assert_eq!(idx, 1);
                assert_eq!(count, 3);
            }
        }
        let tx = u.on_message(FenceMsg::Point { idx: 1 }).unwrap().unwrap();
        match tx {
            FenceTx::Point { idx, .. } => assert_eq!(idx, 2),
        }
        assert!(u.on_message(FenceMsg::Point { idx: 2 }).unwrap().is_some());
        assert!(u.on_message(FenceMsg::Point { idx: 3 }).unwrap().is_none());
        assert_eq!(u.state(), State::Done);
    }

    #[test]
    fn rejects_empty_and_oversized() {
        assert!(Uploader::new(vec![]).start().is_err());
        assert!(Uploader::new(pts(256)).start().is_err());
        assert!(Uploader::new(pts(255)).start().is_ok());
    }

    #[test]
    fn retries_then_fails() {
        let mut u = Uploader::new(pts(2));
        u.start().unwrap();
        for _ in 0..MAX_RETRIES {
            assert!(u.on_timeout().is_some());
        }
        assert!(u.on_timeout().is_none());
        assert_eq!(u.state(), State::Failed);
    }

    #[test]
    fn out_of_order_ack_is_an_error_not_silent() {
        let mut u = Uploader::new(pts(2));
        u.start().unwrap();
        assert!(u.on_message(FenceMsg::Point { idx: 2 }).is_err());
    }
}

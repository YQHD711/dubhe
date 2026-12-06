//! 任务命令通道（阶段 3）：**只定义类型与转发**。
//!
//! 真正的协议状态机在 `gcsd`（要发 MAVLink 并等回执），server 只负责把请求排进队列。

use tokio::sync::mpsc;

#[derive(Debug, Clone)]
pub enum MissionCmd {
    /// 从飞控下载当前任务
    Download,
    /// 查询服务端缓存的任务
    Current,
}

pub type MissionTx = mpsc::Sender<MissionCmd>;

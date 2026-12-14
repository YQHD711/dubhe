//! 内置 ROS 2（Foxglove Bridge）数据源命令通道（proto/ros.md，仅拓展版可用）。

use tokio::sync::mpsc;

#[derive(Debug, Clone)]
pub enum RosCmd {
    /// 连接 `ws://HOST:PORT` 的 Foxglove Bridge；连接失败自动重连
    Configure { url: String },
    /// 断开并停止重连
    Disconnect,
    /// 订阅 / 取消订阅某个频道（按 advertise 的 channel id）
    Subscribe { channel_id: u32, enabled: bool },
    /// 请求重发状态、频道列表与已订阅频道的最新消息
    Get,
}

pub type RosTx = mpsc::Sender<RosCmd>;

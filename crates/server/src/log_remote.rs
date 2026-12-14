//! 机载日志下载的命令通道（proto/log.md §1 的 log.remote.*）。
//!
//! ## 为什么命令要绕一圈
//!
//! 下载协议（LOG_REQUEST_LIST / LOG_REQUEST_DATA）必须用**持有链路会话的那一端**
//! 发出去，因为它知道 target_system 与当前 MAVLink 版本；而接受 WS 命令的是 server。
//! 所以：server 收命令 → Hub 的 mpsc → gcsd 的链路任务 → 飞控。
//! 与 mission / command / params 一路货色，不另造轮子。

/// 一条机载日志操作。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogRemoteCmd {
    /// 请飞控报出日志列表（LOG_REQUEST_LIST）。
    List,
    /// 下载指定 id 的日志到本机日志目录。
    Download { id: u16 },
    /// 取消正在进行的下载（LOG_REQUEST_END）。
    Cancel,
    /// 删除飞控上指定 id 的日志文件（MAVFTP RemoveFile，不可撤销）。
    Erase { id: u16 },
}

/// 命令发送端；链路任务持有接收端。
pub type LogRemoteTx = tokio::sync::mpsc::Sender<LogRemoteCmd>;

/// 往 hub 里投命令时的拒绝原因（与其它通道保持同一套字符串）。
pub const ERR_NOT_SUPPORTED: &str = "not_supported";
pub const ERR_BUSY: &str = "busy";

//! MAVLink Console 命令通道（proto/console.md）。
//!
//! 守门逻辑在 `gcsd::console_link`（三档判定 + 分片），这里只做命令类型与转发。

use tokio::sync::mpsc;

#[derive(Debug, Clone)]
pub enum ConsoleCmd {
    /// 执行一条命令。`confirm=true` 表示用户在界面上已确认过。
    Exec { cmd: String, confirm: bool },
    /// 清空服务端保留的输出缓冲
    Clear,
}

pub type ConsoleTx = mpsc::Sender<ConsoleCmd>;

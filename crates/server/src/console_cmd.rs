//! MAVLink Console 命令通道（proto/console.md）。
//!
//! 排队、分片与回显处理在 `gcsd::console_link`，这里只做命令类型与转发。
//! 不做命令白名单/黑名单：所有输入原样透传，只有空命令与队列已满会被拒绝。

use tokio::sync::mpsc;

#[derive(Debug, Clone)]
pub enum ConsoleCmd {
    /// 执行一条命令（原样透传给飞控的 nsh/shell）。
    Exec { cmd: String },
    /// 清空服务端保留的输出缓冲
    Clear,
}

pub type ConsoleTx = mpsc::Sender<ConsoleCmd>;

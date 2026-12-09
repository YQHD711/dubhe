//! 阻塞式串口 —— **刷写专用**。
//!
//! ## 为什么不用 transport 的串口
//!
//! `transport::serial` 建立在 tokio-serial 上，而 tokio-serial 在 Windows 上的一次
//! 最小往返（写 2 字节 + 读 2 字节）实测 **30.25 ms**；同一个口、同一条命令，
//! pyserial（阻塞 `ReadFile`）只有 **0.99 ms**。
//!
//! 后果很直接：官方 `uploader.py` 刷 1.5 MB 用 **21.9 s**，
//! 我们走 tokio-serial 要 **205 s** —— 慢 9 倍，而每一块的协议内容完全一样。
//!
//! 所以刷写这条路单独用阻塞 I/O：整个刷写过程放在 `spawn_blocking` 里跑，
//! 与 uploader.py / Mission Planner 同构（它们本来就是阻塞的）。
//! MAVLink 那条链路继续用 tokio-serial —— 它要的是低延迟的异步读，而 30 ms
//! 的唤醒延迟对 1 Hz 心跳毫无影响，对刷写就是 9 倍。

use std::io::{Read, Write};
use std::time::Duration;

/// 打开一个阻塞串口。读超时 500 ms：bootloader 的应答通常在 1–3 ms 内到。
pub fn open(port: &str, baud: u32) -> Result<Box<dyn Port>, String> {
    let name = transport::serial::normalize_port(port);
    let sp: Box<dyn serialport::SerialPort> = serialport::new(&name, baud)
        .timeout(Duration::from_millis(500))
        .open()
        .map_err(|e| format!("打开串口 {port} 失败：{e}"))?;
    Ok(Box::new(sp))
}

/// 必须 `Send`（整个刷写在 `spawn_blocking` 线程里跑），并且能改读超时 ——
/// 擦除要等 10–20 s、握手只要 0.5 s，同一个超时值不可能两用。
pub trait Port: Read + Write + Send {
    fn set_timeout(&mut self, d: Duration);
}

impl Port for Box<dyn serialport::SerialPort> {
    fn set_timeout(&mut self, d: Duration) {
        let _ = serialport::SerialPort::set_timeout(self.as_mut(), d);
    }
}

/// 让 `Bootloader<Box<dyn Port>>` 满足约束（trait object 自己也实现了它的 trait）。
impl<T: Port + ?Sized> Port for Box<T> {
    fn set_timeout(&mut self, d: Duration) {
        (**self).set_timeout(d);
    }
}

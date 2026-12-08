//! 串口传输。
//!
//! PITFALLS E2：Windows 上 COM10 及以上必须写成 `\\.\COM10` 的**设备命名空间**形式。
//! 注意是**两个**反斜杠：写成四个会被当成 UNC 路径，`CreateFileW` 直接报「指定的路径无效」。
//! 这个 bug 只影响 COM10 及以上（COM1..9 用裸名字也能打开），所以手边只有 COM1 时测不出来。
//!
//! PITFALLS E3：Linux 上普通用户需要 `dialout` 组权限，部署文档要写。

use tracing::debug;

use crate::{Duplex, TransportError};

/// 把用户书写的端口名规范化成平台可用的形式。
pub fn normalize_port(port: &str) -> String {
    #[cfg(windows)]
    {
        let upper = port.to_ascii_uppercase();
        if upper.starts_with("COM") && !port.starts_with(r"\\") {
            // 设备命名空间：`\\.\COM10`（两个反斜杠 + 点 + 反斜杠）
            return format!(r"\\.\{}", port);
        }
    }
    port.to_string()
}

/// 打开串口的超时。
///
/// 不是可有可无的保险：Windows 上打开一个**没人应答的**虚拟串口（蓝牙 SPP 未连接、
/// 某些 USB 转串口驱动掉线）会让 `serialport` 卡在设备查询里好几秒甚至更久。
/// 没有超时的话，自动连接的一整批探测会被它拖住。
const OPEN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

pub async fn open(port: &str, baud: u32) -> Result<Box<dyn Duplex>, TransportError> {
    let normalized = normalize_port(port);
    debug!(%normalized, baud, "串口");

    // **必须丢到 blocking 线程池里开**。
    //
    // `tokio_serial::SerialStream::open` 底层是 `serialport` 的同步 open：Windows 上要
    // 走 SetupAPI 枚举设备、查注册表，实测单个口 3~5 秒（虚拟串口更慢）。
    // 直接在 async 上下文里调用，会**阻塞当前 tokio worker 线程**，于是：
    //   * 自动连接里十几个口本应并发打开，实际变成串行排队 ——
    //     实测 12 个口时 `serial:COM14` 从点下「连接」到真正开始读数据要 23 秒；
    //   * 同一进程的 WS 推送、遥测聚合都可能被这个 worker 一起卡住。
    // 用 spawn_blocking 之后，每个口各占一个 blocking 线程，真正并发。
    let open_task = {
        let normalized = normalized.clone();
        tokio::task::spawn_blocking(move || {
            let builder = tokio_serial::new(&normalized, baud);
            tokio_serial::SerialStream::open(&builder)
        })
    };

    let stream = match tokio::time::timeout(OPEN_TIMEOUT, open_task).await {
        Ok(Ok(Ok(s))) => s,
        Ok(Ok(Err(e))) => return Err(e.into()),
        // blocking 任务 panic（驱动层崩了）：当成打开失败，不要让整个探测炸掉
        Ok(Err(join_err)) => {
            return Err(TransportError::Io(std::io::Error::other(format!(
                "串口 {port} 打开任务异常：{join_err}"
            ))));
        }
        Err(_) => {
            return Err(TransportError::Io(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                format!(
                    "串口 {port} 打开超时（{} 秒）：可能是蓝牙未连接或驱动无响应",
                    OPEN_TIMEOUT.as_secs()
                ),
            )));
        }
    };
    Ok(Box::new(stream))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn non_com_port_untouched() {
        assert_eq!(normalize_port("/dev/ttyACM0"), "/dev/ttyACM0");
    }

    #[cfg(windows)]
    #[test]
    fn com_port_gets_device_namespace_prefix() {
        // 必须是两个反斜杠。写成四个时这个断言会失败 —— 那正是线上 COM10+ 打不开的原因。
        assert_eq!(normalize_port("COM11"), r"\\.\COM11");
        assert_eq!(normalize_port("com11"), r"\\.\com11", "保留用户的大小写");
        // 已经带前缀的不重复加
        assert_eq!(normalize_port(r"\\.\COM11"), r"\\.\COM11");
    }

    #[cfg(windows)]
    #[test]
    fn prefix_is_exactly_two_backslashes() {
        // 防回归：直接数反斜杠个数
        let n = normalize_port("COM12");
        let leading = n.chars().take_while(|c| *c == '\\').count();
        assert_eq!(
            leading, 2,
            "前缀必须是 2 个反斜杠，实际 {leading} 个：{n:?}"
        );
    }
}

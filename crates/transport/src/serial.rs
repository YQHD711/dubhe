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

pub async fn open(port: &str, baud: u32) -> Result<Box<dyn Duplex>, TransportError> {
    let normalized = normalize_port(port);
    debug!(%normalized, baud, "串口");
    let builder = tokio_serial::new(&normalized, baud);
    let stream = tokio_serial::SerialStream::open(&builder)?;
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

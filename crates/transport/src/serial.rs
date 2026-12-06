//! 串口传输。
//!
//! PITFALLS E2：Windows 上 COM10 及以上必须写成 `\\.\COM10`，否则
//! `CreateFile` 会去找 `COM1` 的残留符号。这里统一规范化，调用方只写 `COM10`。
//!
//! PITFALLS E3：Linux 上普通用户需要 `dialout` 组权限，部署文档要写。

use tracing::debug;

use crate::{Duplex, TransportError};

/// 把用户书写的端口名规范化成平台可用的形式。
pub fn normalize_port(port: &str) -> String {
    #[cfg(windows)]
    {
        let upper = port.to_ascii_uppercase();
        if upper.starts_with("COM") && !port.starts_with("\\\\.\\") {
            return format!("\\\\\\\\.\\{port}");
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
}

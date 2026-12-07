//! transport —— 统一的链路抽象。
//!
//! 目标：不管底下是串口、TCP、UDP 还是日志回放，上层拿到的都是
//! `Box<dyn Duplex>`（`AsyncRead + AsyncWrite`），MAVLink 会话层只认这个。
//!
//! 端点写法：
//!
//! | 字符串 | 含义 |
//! |---|---|
//! | `tcp:127.0.0.1:5760` | 连到 SITL / MAVProxy（SITL 默认是 TCP 5760） |
//! | `udpin:0.0.0.0:14550` | 监听 UDP，等第一个对端（QGC 约定端口） |
//! | `udpout:127.0.0.1:14550` | 主动发 UDP 到指定对端 |
//! | `serial:COM5:57600` | 串口（Windows 会自动补 `\\.\` 前缀，见 PITFALLS E2） |
//! | `serial:/dev/ttyACM0:115200` | Linux / Jetson |
//! | `file:data/logs/x.tlog` | 按时间戳回放 tlog |
//!
//! **注意**：`14550` 不是 SITL 的入口，是 MAVProxy/QGC 的输出口。SITL 的默认
//! 入口是 `tcp:5760`（见 docs/REVIEW.md 1.5）。

pub mod serial;
pub mod udp;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::str::FromStr;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tracing::{info, warn};

#[derive(Debug, thiserror::Error)]
pub enum TransportError {
    #[error("无法解析端点 {0:?}（支持 tcp: / udpin: / udpout: / serial: / file:）")]
    BadEndpoint(String),
    #[error("io 错误: {0}")]
    Io(#[from] std::io::Error),
    #[error("串口错误: {0}")]
    Serial(#[from] tokio_serial::Error),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Endpoint {
    Tcp(SocketAddr),
    UdpIn(SocketAddr),
    UdpOut(SocketAddr),
    Serial { port: String, baud: u32 },
    File(PathBuf),
}

impl std::fmt::Display for Endpoint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Endpoint::Tcp(a) => write!(f, "tcp:{a}"),
            Endpoint::UdpIn(a) => write!(f, "udpin:{a}"),
            Endpoint::UdpOut(a) => write!(f, "udpout:{a}"),
            Endpoint::Serial { port, baud } => write!(f, "serial:{port}:{baud}"),
            Endpoint::File(p) => write!(f, "file:{}", p.display()),
        }
    }
}

impl FromStr for Endpoint {
    type Err = TransportError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        let (scheme, rest) = s
            .split_once(':')
            .ok_or_else(|| TransportError::BadEndpoint(s.into()))?;
        match scheme.to_ascii_lowercase().as_str() {
            "tcp" => rest
                .parse()
                .map(Endpoint::Tcp)
                .map_err(|_| TransportError::BadEndpoint(s.into())),
            "udpin" | "udp" | "udp-listen" => rest
                .parse()
                .map(Endpoint::UdpIn)
                .map_err(|_| TransportError::BadEndpoint(s.into())),
            "udpout" => rest
                .parse()
                .map(Endpoint::UdpOut)
                .map_err(|_| TransportError::BadEndpoint(s.into())),
            "serial" => {
                // serial:PORT:BAUD —— PORT 本身可能含冒号（不太可能），从右侧切
                let (port, baud) = rest
                    .rsplit_once(':')
                    .ok_or_else(|| TransportError::BadEndpoint(s.into()))?;
                let baud = baud
                    .parse()
                    .map_err(|_| TransportError::BadEndpoint(s.into()))?;
                Ok(Endpoint::Serial {
                    port: port.to_string(),
                    baud,
                })
            }
            "file" => Ok(Endpoint::File(PathBuf::from(rest))),
            _ => Err(TransportError::BadEndpoint(s.into())),
        }
    }
}

///
/// 枚举本机串口。
///
/// **为什么由后端做而不是前端**：浏览器的 Web Serial API 只能在用户手势里
/// 弹选择框，拿不到「系统上有哪些串口」的列表；而 `/dev/tty*` 或 `COM*`
/// 这种信息本来就在操作系统里。Tauri 与浏览器两种宿主都能从这条 WS 帧拿到。
///
/// 返回 `(端口名, 描述)`。描述在很多平台上为空，界面要能容错。
pub fn list_serial_ports() -> Vec<(String, String)> {
    match tokio_serial::available_ports() {
        Ok(list) => list
            .into_iter()
            .map(|p| match p.port_type {
                tokio_serial::SerialPortType::UsbPort(info) => (
                    p.port_name,
                    format!("USB {:04x}:{:04x}", info.vid, info.pid),
                ),
                tokio_serial::SerialPortType::BluetoothPort => (p.port_name, "蓝牙".to_string()),
                tokio_serial::SerialPortType::PciPort => (p.port_name, "PCI".to_string()),
                tokio_serial::SerialPortType::Unknown => (p.port_name, String::new()),
            })
            .collect(),
        Err(_) => Vec::new(),
    }
}

/// 双向字节流。含 `Unpin` 是为了能被 `AsyncMavlinkReader` 直接吃下。
pub trait Duplex: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Duplex for T {}

/// 打开一个端点；TCP 会在调用方重试（见 gcsd 的 supervisor）。
pub async fn open(ep: &Endpoint) -> Result<Box<dyn Duplex>, TransportError> {
    match ep {
        Endpoint::Tcp(addr) => {
            info!(%addr, "连接 TCP");
            let s = TcpStream::connect(addr).await?;
            s.set_nodelay(true).ok();
            Ok(Box::new(s))
        }
        Endpoint::UdpIn(addr) => {
            info!(%addr, "监听 UDP");
            udp::open_listen(*addr).await
        }
        Endpoint::UdpOut(addr) => {
            info!(%addr, "UDP 主动模式");
            udp::open_connect(*addr).await
        }
        Endpoint::Serial { port, baud } => {
            info!(%port, baud, "打开串口");
            serial::open(port, *baud).await
        }
        Endpoint::File(path) => {
            info!(path = %path.display(), "回放日志");
            replay_tlog(path).await
        }
    }
}

/// 回放 `.tlog`。
///
/// tlog 格式：每条记录 = 8 字节大端 `time_usec`（Unix 微秒）+ 一个完整 MAVLink 帧。
/// 这是 QGC/MAVProxy 的 `--out=file.tlog` 产物格式，**不是** DataFlash `.bin`。
///
/// 回放策略：按 **记录内的时间戳差** 睡眠（而不是原始绝对时间），这样回放
/// 一段 3 分钟前的日志也是 3 分钟，且不受本机时钟影响。结束处 EOF，
/// 上层会看到 read 返回 0 → 视为断链，可配置 loop 由 CLI 决定（此函数不循环）。
pub async fn replay_tlog(path: &std::path::Path) -> Result<Box<dyn Duplex>, TransportError> {
    let mut f = tokio::fs::File::open(path).await?;
    let (client, mut bridge) = tokio::io::duplex(256 * 1024);

    tokio::spawn(async move {
        let mut prev_us: Option<u64> = None;
        let mut buf = Vec::with_capacity(300);
        loop {
            let mut ts = [0u8; 8];
            if f.read_exact(&mut ts).await.is_err() {
                warn!("tlog 回放结束");
                break;
            }
            let now_us = u64::from_be_bytes(ts);
            if let Some(p) = prev_us {
                if now_us > p {
                    let dt = Duration::from_micros(now_us - p);
                    // 防止时间戳跳变导致一次睡几小时
                    tokio::time::sleep(dt.min(Duration::from_secs(2))).await;
                }
            }
            prev_us = Some(now_us);

            // tlog 记录里没有长度前缀，只能靠 MAVLink 帧头自带长度
            let mut hdr = [0u8; 1];
            if f.read_exact(&mut hdr).await.is_err() {
                break;
            }
            let frame_len = frame_length_from_marker(hdr[0], &mut f).await;
            let Some(total) = frame_len else {
                warn!(marker = hdr[0], "tlog 记录里没有 MAVLink 帧头，跳过");
                continue;
            };
            buf.clear();
            buf.push(hdr[0]);
            buf.resize(total, 0);
            if f.read_exact(&mut buf[1..]).await.is_err() {
                break;
            }
            if bridge.write_all(&buf).await.is_err() {
                return;
            }
        }
    });

    Ok(Box::new(client))
}

/// 读完 v1/v2 帧头的剩余部分，返回整帧长度（含起始符）。
async fn frame_length_from_marker(marker: u8, f: &mut tokio::fs::File) -> Option<usize> {
    match marker {
        0xFE => {
            // v1: stx len seq sysid compid msgid -> 6 字节头
            let mut rest = [0u8; 5];
            f.read_exact(&mut rest).await.ok()?;
            let payload = usize::from(rest[0]);
            Some(1 + 5 + payload + 2)
        }
        0xFD => {
            // v2: stx len incompat compat seq sysid compid msgid(3) -> 10 字节头
            let mut rest = [0u8; 9];
            f.read_exact(&mut rest).await.ok()?;
            let payload = usize::from(rest[0]);
            let signed = rest[1] & 0x01 != 0;
            Some(1 + 9 + payload + 2 + if signed { 13 } else { 0 })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_tcp() {
        assert_eq!(
            Endpoint::from_str("tcp:127.0.0.1:5760").unwrap(),
            Endpoint::Tcp("127.0.0.1:5760".parse().unwrap())
        );
    }

    #[test]
    fn parse_serial_with_windows_port() {
        let ep = Endpoint::from_str("serial:COM12:115200").unwrap();
        assert_eq!(
            ep,
            Endpoint::Serial {
                port: "COM12".into(),
                baud: 115200
            }
        );
    }

    #[test]
    fn parse_udp_variants() {
        assert!(matches!(
            Endpoint::from_str("udpin:0.0.0.0:14550").unwrap(),
            Endpoint::UdpIn(_)
        ));
        assert!(matches!(
            Endpoint::from_str("udpout:127.0.0.1:14550").unwrap(),
            Endpoint::UdpOut(_)
        ));
    }

    #[test]
    fn reject_garbage() {
        assert!(Endpoint::from_str("http://example.com").is_err());
        assert!(Endpoint::from_str("nonsense").is_err());
    }
}

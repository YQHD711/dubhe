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
//! | `btle:SpeedyBee` | BLE 透传（NUS / HM-10），名字或地址 |
//! | `auto` | 自动连接：按 Mission Planner 的顺序试一遍 |
//! | `file:data/logs/x.tlog` | 按时间戳回放 tlog |
//!
//! **注意**：`14550` 不是 SITL 的入口，是 MAVProxy/QGC 的输出口。SITL 的默认
//! 入口是 `tcp:5760`（见 docs/REVIEW.md 1.5）。

pub mod ble;
pub mod serial;
pub mod udp;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::str::FromStr;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tracing::{debug, info, warn};

#[derive(Debug, thiserror::Error)]
pub enum TransportError {
    #[error("无法解析端点 {0:?}（支持 tcp: / udpin: / udpout: / serial: / btle: / auto / file:）")]
    BadEndpoint(String),
    #[error("蓝牙错误: {0}")]
    Ble(String),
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
    Serial {
        port: String,
        baud: u32,
    },
    /// BLE 透传：值是设备名或 BD 地址（见 `ble` 模块）
    Ble(String),
    /// 自动连接：按 Mission Planner 的顺序依次探测，找到第一个有 MAVLink 字节的就用
    Auto,
    File(PathBuf),
}

impl std::fmt::Display for Endpoint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Endpoint::Tcp(a) => write!(f, "tcp:{a}"),
            Endpoint::UdpIn(a) => write!(f, "udpin:{a}"),
            Endpoint::UdpOut(a) => write!(f, "udpout:{a}"),
            Endpoint::Serial { port, baud } => write!(f, "serial:{port}:{baud}"),
            Endpoint::Ble(name) => write!(f, "btle:{name}"),
            Endpoint::Auto => write!(f, "auto"),
            Endpoint::File(p) => write!(f, "file:{}", p.display()),
        }
    }
}

impl FromStr for Endpoint {
    type Err = TransportError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        let s = s.trim();
        // `auto` 没有冒号，先单独接住
        if s.eq_ignore_ascii_case("auto") {
            return Ok(Endpoint::Auto);
        }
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
            "btle" | "ble" | "bt" | "bluetooth" => {
                if rest.trim().is_empty() {
                    Err(TransportError::BadEndpoint(s.into()))
                } else {
                    Ok(Endpoint::Ble(rest.trim().to_string()))
                }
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
/// 一个本机串口。`kind` 用固定几个值而不是自由文本：
/// 界面要按类型排序（USB 在前、蓝牙单独一块），自动连接也要据此排优先级。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SerialPortInfo {
    pub name: String,
    /// 人可读描述（USB 的 VID:PID、蓝牙等）；可能为空
    pub desc: String,
    /// `usb` | `bluetooth` | `pci` | `unknown`
    pub kind: &'static str,
}

pub fn list_serial_ports() -> Vec<SerialPortInfo> {
    match tokio_serial::available_ports() {
        Ok(list) => list
            .into_iter()
            .map(|p| match p.port_type {
                tokio_serial::SerialPortType::UsbPort(info) => SerialPortInfo {
                    name: p.port_name,
                    desc: format!("USB {:04x}:{:04x}", info.vid, info.pid),
                    kind: "usb",
                },
                // 经典蓝牙 SPP：配对之后系统会造一个 COM 口出来。
                // BLE 设备不会走这条路（见 ble 模块的头注释）。
                tokio_serial::SerialPortType::BluetoothPort => SerialPortInfo {
                    name: p.port_name,
                    desc: "蓝牙 SPP".to_string(),
                    kind: "bluetooth",
                },
                tokio_serial::SerialPortType::PciPort => SerialPortInfo {
                    name: p.port_name,
                    desc: "PCI".to_string(),
                    kind: "pci",
                },
                tokio_serial::SerialPortType::Unknown => SerialPortInfo {
                    name: p.port_name,
                    desc: String::new(),
                    kind: "unknown",
                },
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
        Endpoint::Ble(name) => {
            info!(%name, "连接 BLE 设备");
            ble::open(name).await
        }
        // auto 必须在 gcsd 的链路循环里展开（要能报出"最后连上的是谁"），
        // 单独 open 一个 auto 端点没有意义。
        Endpoint::Auto => Err(TransportError::BadEndpoint(
            "auto: 由自动连接流程展开，不能直接 open".into(),
        )),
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

// ============================================================================
// 自动连接（对标 Mission Planner 的 AutoConnect）
// ============================================================================

/// 自动连接命中的结果。
pub struct AutoLink {
    pub endpoint: Endpoint,
    pub io: Box<dyn Duplex>,
}

/// 自动连接的候选表：**每个元素是一组「必须串行试」的候选**，组与组之间并行。
///
/// 为什么按组而不是平铺一张表：同一个物理串口的 115200 与 57600 **不能并行打开** ——
/// Windows 串口是独占的，第二个 open 直接失败。并发的正确粒度是「端口」，
/// 端口内部再串行换波特率。
///
/// 组的顺序即优先级（与 Mission Planner 一致）：
/// 1. TCP 127.0.0.1:5760 / 5763 / 5762 —— SITL / MAVProxy / 本机转发；
/// 2. USB 串口；3. UDP 14550（数传电台广播，QGC / MP 约定）；4. 其它串口。
///
/// UDP 排在「其它串口」之前是有意的：一台装过虚拟串口驱动的机器动不动就有
/// 七八个从没用过的 COM 口，让它们排在电台前面只是白等。
pub fn auto_groups() -> Vec<Vec<Endpoint>> {
    let mut groups: Vec<Vec<Endpoint>> = Vec::new();
    for s in ["127.0.0.1:5760", "127.0.0.1:5763", "127.0.0.1:5762"] {
        if let Ok(a) = s.parse::<SocketAddr>() {
            groups.push(vec![Endpoint::Tcp(a)]);
        }
    }

    let ports = list_serial_ports();
    let usb_n = ports.iter().filter(|p| p.kind == "usb").count();
    let mut ordered: Vec<&SerialPortInfo> = ports.iter().filter(|p| p.kind == "usb").collect();
    ordered.extend(ports.iter().filter(|p| p.kind != "usb"));

    // 同一端口的两个波特率放进同一组：组内串行，组间并行
    let serial_group = |p: &SerialPortInfo| -> Vec<Endpoint> {
        [115200u32, 57600]
            .iter()
            .map(|b| Endpoint::Serial {
                port: p.name.clone(),
                baud: *b,
            })
            .collect()
    };

    for (i, p) in ordered.iter().enumerate() {
        // USB 口之前先插一个 UDP：这样它在并发窗口里一定排得上，不排在串口堆后面
        if i == usb_n
            && let Ok(a) = "0.0.0.0:14550".parse::<SocketAddr>()
        {
            groups.push(vec![Endpoint::UdpIn(a)]);
        }
        groups.push(serial_group(p));
    }
    // 本机一个串口都没有：UDP 仍然要有机会
    if ordered.is_empty()
        && let Ok(a) = "0.0.0.0:14550".parse::<SocketAddr>()
    {
        groups.push(vec![Endpoint::UdpIn(a)]);
    }
    groups
}

/// 并发探测的上限。
///
/// **必须大于等于候选组数**，这不是「越大越好的调参」，而是正确性要求：
/// 并发槽一旦被占满，排在后面的组只能等。实测过一次反例 —— 上限 8、本机 12 组，
/// 前排几个 TCP 空口 + 一头半死的虚拟串口把 8 个槽全占住，真正要连的
/// `serial:COM14:115200` 排在第 10 组，结果并发版比串行版还慢（13 秒 vs 6 秒）。
///
/// 副作用是已知且可接受的：同一瞬间会打开多个串口，接在上面的板子会被 DTR 复位一次。
/// 这正是「自动连接」这个动作本身的含义。
const AUTO_PARALLEL: usize = 24;

/// 并发探测所有候选组，第一个「说话像 MAVLink」的胜出。
///
/// 两个关键点：
///
/// * **命中即取消其余**：剩下的 future 被 drop 时，正在 `open` 的串口句柄与已
///   bind 的 UDP 端口当场释放。不取消的话，自动连上之后 14550 会一直被自己占着，
///   用户再手动连 UDP 就是 `os error 10048`。
/// * **可被打断**：探测期间用户点了「断开 / 连别的」，`cancel` 一变立刻返回，
///   否则最长要等满整个探测窗口才理人。
pub async fn autoconnect(
    groups: &[Vec<Endpoint>],
    probe: Duration,
    mut cancel: Option<tokio::sync::watch::Receiver<bool>>,
) -> Option<AutoLink> {
    use futures::StreamExt as _;

    // buffer_unordered：最多 AUTO_PARALLEL 个组同时跑，谁先返回先收谁。
    // 这样「USB 直连」通常几十毫秒就命中，而慢的那几组（UDP 等 3 秒）
    // 根本来不及拖慢结果。
    // 每组的探测器各拿一份 cancel 的只读副本；主循环那份留着做 select，
    // 所以先 clone 出来，避免和下面的 as_mut() 抢同一个变量。
    let group_cancel = cancel.clone();
    let mut inflight = futures::stream::iter(groups.iter().cloned())
        .map(|group| {
            let c = group_cancel.clone();
            async move { probe_group(group, probe, c).await }
        })
        .buffer_unordered(AUTO_PARALLEL);

    loop {
        let next = match cancel.as_mut() {
            Some(c) => {
                tokio::select! {
                    biased;
                    // 用 wait_for(值语义) 而不是 changed(版本语义)：
                    // 每次开探测前都会 send_replace(false) 复位，而 changed() 只看
                    // 版本号有没有变 —— 复位那一瞬间就会触发，表现为「刚开探测就被
                    // 自己打断」，一次都试不成。wait_for 只在值真的变 true 时返回。
                    _ = c.wait_for(|v| *v) => {
                        info!("自动连接：被新的链路命令打断");
                        return None;
                    }
                    n = inflight.next() => n,
                }
            }
            None => inflight.next().await,
        };
        match next {
            Some(Some(link)) => {
                info!(endpoint = %link.endpoint, "并发探测命中");
                // 函数返回时 inflight 被 drop → 其余探测一并取消，句柄与端口立刻释放
                return Some(link);
            }
            Some(None) => continue,
            None => return None,
        }
    }
}

/// 试一个组：组内串行换波特率，组间由 `buffer_unordered` 并行。
async fn probe_group(
    group: Vec<Endpoint>,
    probe: Duration,
    cancel: Option<tokio::sync::watch::Receiver<bool>>,
) -> Option<AutoLink> {
    for ep in group {
        // UDP 监听要等飞控先发第一包，给长一点；其它端点一个心跳周期就够——
        // 真实链路上除了 1 Hz 心跳还有几十 Hz 的流，字节基本是立刻到的。
        // 窗口按端点类型给，不是一拍脑袋的统一值：
        // * TCP 空口：本机连不上是立刻失败的，能连上的几毫秒就有数据 ——
        //   给它整窗只是白白占着并发槽；
        // * UDP 监听：必须等飞控先发包，心跳 1 Hz，至少给一个心跳周期；
        // * 串口：数据基本立刻到，但虚拟串口本身可能开得慢，用整窗。
        let budget = match ep {
            Endpoint::UdpIn(_) => probe.max(Duration::from_secs(3)),
            Endpoint::Tcp(_) => probe.min(Duration::from_millis(800)),
            _ => probe,
        };
        if cancel.as_ref().is_some_and(|c| *c.borrow()) {
            return None;
        }
        let io = match open(&ep).await {
            Ok(io) => io,
            Err(e) => {
                debug!(endpoint = %ep, error = %e, "自动连接：打不开，跳过");
                continue;
            }
        };
        if let Some(io) = probe_mavlink(io, budget).await {
            return Some(AutoLink { endpoint: ep, io });
        }
        debug!(
            endpoint = %ep,
            ms = budget.as_millis(),
            "自动连接：窗口内没有 MAVLink 字节"
        );
    }
    None
}
/// 在 budget 内读字节，直到看见 MAVLink 起始符。
/// 命中的字节不会丢 —— 全部塞回返回的流里（见 Prefixed）。
async fn probe_mavlink(mut io: Box<dyn Duplex>, budget: Duration) -> Option<Box<dyn Duplex>> {
    let deadline = tokio::time::Instant::now() + budget;
    let mut pre: Vec<u8> = Vec::new();
    let mut buf = [0u8; 256];
    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        if left.is_zero() {
            return None;
        }
        match tokio::time::timeout(left, io.read(&mut buf)).await {
            Ok(Ok(0)) => return None,
            Ok(Ok(n)) => {
                pre.extend_from_slice(&buf[..n]);
                if pre.iter().any(|b| *b == 0xFD || *b == 0xFE) {
                    return Some(Box::new(Prefixed {
                        inner: io,
                        pre,
                        pos: 0,
                    }));
                }
                // 读到的都不像 MAVLink：继续等，直到超时
            }
            Ok(Err(_)) => return None,
            Err(_) => return None,
        }
    }
}

/// 已经读出来的字节 + 底层流。探测时读走的数据必须还给上层，
/// 否则第一条心跳的第一个字节就被吃掉了。
struct Prefixed {
    inner: Box<dyn Duplex>,
    pre: Vec<u8>,
    pos: usize,
}

impl AsyncRead for Prefixed {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        if self.pos < self.pre.len() {
            let n = buf.remaining().min(self.pre.len() - self.pos);
            let start = self.pos;
            buf.put_slice(&self.pre[start..start + n]);
            self.pos += n;
            return std::task::Poll::Ready(Ok(()));
        }
        std::pin::Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for Prefixed {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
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
    fn parse_ble_and_auto() {
        assert_eq!(
            Endpoint::from_str("btle:SpeedyBee").unwrap(),
            Endpoint::Ble("SpeedyBee".into())
        );
        // 别名：ble / bt / bluetooth 都指向同一个东西
        assert_eq!(
            Endpoint::from_str("ble:AA:BB:CC:DD:EE:FF").unwrap(),
            Endpoint::Ble("AA:BB:CC:DD:EE:FF".into())
        );
        assert_eq!(Endpoint::from_str("auto").unwrap(), Endpoint::Auto);
        assert_eq!(Endpoint::from_str("  AUTO ").unwrap(), Endpoint::Auto);
        // 冒号丢了不能当成空名字
        assert!(Endpoint::from_str("btle:").is_err());
    }

    #[test]
    fn auto_groups_are_parallel_safe() {
        let g = auto_groups();
        // 前三个必须是 TCP 本机端口（SITL / MAVProxy）
        for ep in &g[0..3] {
            assert!(matches!(ep[0], Endpoint::Tcp(_)));
        }
        // 同一串口的两个波特率必须在**同一组**里 —— 跨组并行打开同一个 COM 口
        // 会被 Windows 独占拒绝，看起来就是「自动连接随机失败」。
        let mut seen: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
        for group in &g {
            // 同一组里同一个口出现两次（两个波特率）是**对的**，
            // 这里要查的是「同一个口有没有出现在两个不同的组里」。
            let mut ports: Vec<&str> = group
                .iter()
                .filter_map(|e| match e {
                    Endpoint::Serial { port, .. } => Some(port.as_str()),
                    _ => None,
                })
                .collect();
            ports.sort_unstable();
            ports.dedup();
            for port in ports {
                *seen.entry(port).or_insert(0) += 1;
            }
        }
        for (port, n) in seen {
            assert_eq!(n, 1, "串口 {port} 出现在多个组里，会并发打开同一个口");
        }
        // UDP 14550 必须有，且不能和任何串口同组
        assert!(
            g.iter()
                .any(|grp| grp.len() == 1 && matches!(grp[0], Endpoint::UdpIn(_))),
            "候选里必须有一个独占的 UDP 14550 监听组"
        );
        println!("{:?}", g);
    }

    #[test]
    fn reject_garbage() {
        assert!(Endpoint::from_str("http://example.com").is_err());
        assert!(Endpoint::from_str("nonsense").is_err());
    }
}

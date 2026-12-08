//! BLE（低功耗蓝牙）传输。
//!
//! 为什么需要它：市面上越来越多的数传模块是 BLE 而不是经典蓝牙 SPP。
//! 经典 SPP 模块（HC-05/06、大部分 915 MHz 电台的蓝牙版）在 Windows 上
//! 配对后会变成一个 COM 口，用 `serial:` 就能连；**BLE 不会**——它没有
//! 串口，只能走 GATT 特征值读写。所以这一层不是"锦上添花"，是两类设备
//! 的分界线。
//!
//! 透传服务只认两种（按优先级）：
//!
//! | 服务 | 写特征 | 通知特征 | 常见设备 |
//! |---|---|---|---|
//! | `6E400001-B5A3-F393-E0A9-E50E24DCCA9E`（NUS） | `...0002` | `...0003` | Nordic / ESP32 透传、Holybro、部分飞控模组 |
//! | `0000FFE0-...`（HM-10 私有） | `0000FFE1-...` | 同一个 `FFE1` | HM-10 / CC2541 / AT-09 |
//!
//! 两者都不匹配时退化成"扫一遍特征值找一对可写 + 可通知的"——这就是
//! 多数透传模组的共同形状，比直接报错有用。找到的那一对会打到日志里，
//! 连不上时能一眼看出模组用的是哪套 UUID。
//!
//! 端点写法：`btle:<设备名或地址>`，名字按「忽略大小写完全相同」匹配，
//! 匹配不到再按「包含」匹配（模块广播名常带后缀，比如 `Holybro-1234`）。

use std::collections::VecDeque;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use btleplug::api::{
    Central as _, CharPropFlags, Manager as _, Peripheral as _, ScanFilter, WriteType,
};
use btleplug::platform::{Manager, Peripheral};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::mpsc;
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::{Duplex, TransportError};

/// 广播扫描的默认时长。BLE 广播间隔通常 100 ms ~ 1 s，
/// 3 秒足够扫到正在广播的模块，又不至于让"连接"按钮像卡住。
const SCAN_SECS: f32 = 3.0;

fn uuid(s: &str) -> Uuid {
    Uuid::parse_str(s).expect("内置 BLE UUID 常量写错了")
}

fn nus_service() -> Uuid {
    uuid("6e400001-b5a3-f393-e0a9-e50e24dcca9e")
}
fn nus_rx() -> Uuid {
    uuid("6e400002-b5a3-f393-e0a9-e50e24dcca9e")
}
fn nus_tx() -> Uuid {
    uuid("6e400003-b5a3-f393-e0a9-e50e24dcca9e")
}
fn hm10_service() -> Uuid {
    uuid("0000ffe0-0000-1000-8000-00805f9b34fb")
}
fn hm10_char() -> Uuid {
    uuid("0000ffe1-0000-1000-8000-00805f9b34fb")
}

/// 扫描到的一台 BLE 设备（给 UI 的设备列表用）。
#[derive(Debug, Clone)]
pub struct BleDevice {
    pub name: String,
    pub addr: String,
    pub rssi: i16,
}

async fn adapter() -> Result<btleplug::platform::Adapter, TransportError> {
    let manager = Manager::new()
        .await
        .map_err(|e| TransportError::Ble(format!("蓝牙适配器不可用：{e}")))?;
    let adapters = manager
        .adapters()
        .await
        .map_err(|e| TransportError::Ble(format!("枚举蓝牙适配器失败：{e}")))?;
    adapters
        .into_iter()
        .next()
        .ok_or_else(|| TransportError::Ble("本机没有可用的蓝牙适配器".into()))
}

/// 扫一遍附近的 BLE 设备（不连接）。
pub async fn scan(secs: f32) -> Result<Vec<BleDevice>, TransportError> {
    let ad = adapter().await?;
    ad.start_scan(ScanFilter::default())
        .await
        .map_err(|e| TransportError::Ble(format!("开始扫描失败：{e}")))?;
    // 0 或负数 = 用默认时长（调用方没指定）
    let secs = if secs > 0.0 { secs } else { SCAN_SECS };
    tokio::time::sleep(Duration::from_secs_f32(secs.clamp(0.5, 20.0))).await;
    let found = ad
        .peripherals()
        .await
        .map_err(|e| TransportError::Ble(format!("取扫描结果失败：{e}")))?;
    let mut out = Vec::new();
    for p in found {
        if let Ok(Some(props)) = p.properties().await {
            let name = props
                .local_name
                .clone()
                .unwrap_or_else(|| "(无名)".to_string());
            out.push(BleDevice {
                name,
                addr: props.address.to_string(),
                rssi: props.rssi.unwrap_or(-127),
            });
        }
    }
    // 信号强的排前面：现场通常只有一台是飞控，最强的那台几乎总是它
    out.sort_by_key(|d| std::cmp::Reverse(d.rssi));
    ad.stop_scan().await.ok();
    Ok(out)
}

/// 按名字/地址找设备并连接。
pub async fn open(target: &str) -> Result<Box<dyn Duplex>, TransportError> {
    let ad = adapter().await?;
    info!(target, "BLE 扫描中");
    ad.start_scan(ScanFilter::default())
        .await
        .map_err(|e| TransportError::Ble(format!("开始扫描失败：{e}")))?;

    let want = target.trim().to_ascii_lowercase();
    let mut picked: Option<Peripheral> = None;
    // 扫描窗口比 scan() 长：连接是用户明确点的，值得多等一会儿
    for _ in 0..30 {
        tokio::time::sleep(Duration::from_millis(300)).await;
        let list = ad
            .peripherals()
            .await
            .map_err(|e| TransportError::Ble(format!("取扫描结果失败：{e}")))?;
        // 先找完全同名的，找不到再找包含的 —— 同一轮里都扫一遍，
        // 免得"包含"先命中了一个不该选的设备。
        let mut loose: Option<Peripheral> = None;
        for p in list {
            let Ok(Some(props)) = p.properties().await else {
                continue;
            };
            let name = props
                .local_name
                .clone()
                .unwrap_or_default()
                .to_ascii_lowercase();
            let addr = props.address.to_string().to_ascii_lowercase();
            if name == want || addr == want {
                picked = Some(p);
                break;
            }
            if loose.is_none() && !name.is_empty() && name.contains(&want) {
                loose = Some(p);
            }
        }
        if picked.is_none() {
            picked = loose;
        }
        if picked.is_some() {
            break;
        }
    }
    ad.stop_scan().await.ok();
    let p = picked.ok_or_else(|| {
        TransportError::Ble(format!(
            "没扫到名为 {target} 的 BLE 设备（请确认已上电、在附近、并且没有连在手机 App 上）"
        ))
    })?;

    if !p.is_connected().await.unwrap_or(false) {
        p.connect()
            .await
            .map_err(|e| TransportError::Ble(format!("连接失败：{e}")))?;
    }
    p.discover_services()
        .await
        .map_err(|e| TransportError::Ble(format!("发现服务失败：{e}")))?;

    let chars: Vec<_> = p.characteristics().into_iter().collect();
    let name_of = |c: &btleplug::api::Characteristic| c.uuid.to_string();

    // 1) NUS（Nordic UART Service，ESP32 透传与多数飞控蓝牙模组用它）
    let has_nus = chars.iter().any(|c| c.service_uuid == nus_service());
    let mut wr = chars.iter().find(|c| c.uuid == nus_rx()).cloned();
    let mut nt = chars.iter().find(|c| c.uuid == nus_tx()).cloned();
    if has_nus {
        info!("设备提供 NUS 透传服务");
    }
    // 2) HM-10
    if wr.is_none() || nt.is_none() {
        if let Some(c) = chars
            .iter()
            .find(|c| c.uuid == hm10_char() || c.service_uuid == hm10_service())
        {
            wr = Some(c.clone());
            nt = Some(c.clone());
        }
    }
    // 3) 退化成"一对可写 + 可通知"
    if wr.is_none() {
        wr = chars
            .iter()
            .find(|c| {
                c.properties
                    .intersects(CharPropFlags::WRITE | CharPropFlags::WRITE_WITHOUT_RESPONSE)
            })
            .cloned();
    }
    if nt.is_none() {
        nt = chars
            .iter()
            .find(|c| {
                c.properties
                    .intersects(CharPropFlags::NOTIFY | CharPropFlags::INDICATE)
            })
            .cloned();
    }
    let (wr, nt) = match (wr, nt) {
        (Some(w), Some(n)) => (w, n),
        _ => {
            let list: Vec<String> = chars.iter().map(name_of).collect();
            return Err(TransportError::Ble(format!(
                "这个设备上没有透传特征值（找到的特征：{}）",
                if list.is_empty() {
                    "无".to_string()
                } else {
                    list.join(", ")
                }
            )));
        }
    };
    info!(write = %wr.uuid, notify = %nt.uuid, "BLE 透传通道已定位");

    p.subscribe(&nt)
        .await
        .map_err(|e| TransportError::Ble(format!("订阅通知失败：{e}")))?;
    let mut notes = p
        .notifications()
        .await
        .map_err(|e| TransportError::Ble(format!("取通知流失败：{e}")))?;

    // 通知 → 通道 → AsyncRead
    let (rx_tx, rx_rx) = mpsc::channel::<Vec<u8>>(64);
    tokio::spawn(async move {
        use futures::StreamExt as _;
        while let Some(n) = notes.next().await {
            if n.uuid == nt.uuid && !n.value.is_empty() && rx_tx.send(n.value).await.is_err() {
                break;
            }
        }
        debug!("BLE 通知流结束");
    });

    // AsyncWrite → 通道 → 写特征值
    let (tx_tx, mut tx_rx) = mpsc::channel::<Vec<u8>>(64);
    let wper = p.clone();
    tokio::spawn(async move {
        while let Some(buf) = tx_rx.recv().await {
            if let Err(e) = wper.write(&wr, &buf, WriteType::WithoutResponse).await {
                // 写失败基本都是链路没了：往下层报一次就够了，
                // 上层（gcsd 的链路循环）会按"链路断开"重连。
                warn!(error = %e, "BLE 写入失败，通道关闭");
                break;
            }
        }
        wper.disconnect().await.ok();
    });

    Ok(Box::new(BleStream {
        rx: rx_rx,
        pending: VecDeque::new(),
        tx: tx_tx,
    }))
}

/// BLE 的双向流。读来自通知流，写走写特征值。
struct BleStream {
    rx: mpsc::Receiver<Vec<u8>>,
    pending: VecDeque<u8>,
    tx: mpsc::Sender<Vec<u8>>,
}

impl AsyncRead for BleStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        loop {
            if !self.pending.is_empty() {
                let n = buf.remaining().min(self.pending.len());
                for _ in 0..n {
                    if let Some(b) = self.pending.pop_front() {
                        buf.put_slice(&[b]);
                    }
                }
                return Poll::Ready(Ok(()));
            }
            match self.rx.poll_recv(cx) {
                Poll::Ready(Some(v)) => self.pending.extend(v),
                Poll::Ready(None) => return Poll::Ready(Ok(())), // EOF：链路结束
                Poll::Pending => return Poll::Pending,
            }
        }
    }
}

impl AsyncWrite for BleStream {
    fn poll_write(
        self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        // BLE 单包有效载荷 20 字节（MTU 23）。这里不做分片——
        // MAVLink 帧本身就是按字节流重组的，模组会自己按 MTU 切；
        // 但一次写太多会让某些模组丢包，所以按 20 字节切片入队。
        for chunk in buf.chunks(20) {
            if self.tx.try_send(chunk.to_vec()).is_err() {
                // 队列满 = 链路堵了：返回 Pending 比"假装写成功"诚实。
                return Poll::Pending;
            }
        }
        Poll::Ready(Ok(buf.len()))
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

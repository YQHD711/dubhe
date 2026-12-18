//! PX4 MAVLink 链路电调配置桥接（SERIAL_CONTROL ESC 通道 → BLHeli bootloader）。
//!
//! PX4 没有 ArduPilot `AP_BLHeli` 那种“在 MAVLink 串口上直接截获 `/` 4way 帧”的替代协议；
//! 但 PX4 v1.18+ 的 `serialpassthrough` 驱动提供 `SERIAL_CONTROL` 设备号 20..27（ESC0..7），
//! 把收到的原始字节经 19200 baud 单线 bit-bang UART 直接送到对应 ESC 信号脚，回包再用
//! `SERIAL_CONTROL(REPLY)` 送回（见 PX4 文档 `en/uart/serial_passthrough` 的 ESC Channel Mode
//! 与 `esc_4way.cpp`：ESC 侧 bootloader 协议为 BLHeli bootloader 帧 + CRC16 0xA001）。
//!
//! 因此本模块在 GCS 侧充当 PX4 `esc_4way` 服务的“主机侧 4way 包装”：
//!   - 前端仍然只发标准 4way 请求（`0x35` Reset、`0x37` InitFlash、`0x3A` Read、
//!     `0x39` PageErase、`0x3B` Write 等），与 ArduPilot 链路 / 独立串口完全一致；
//!   - 这里把每条 4way 请求翻译成 BLHeli bootloader 帧，通过 `SERIAL_CONTROL` 设备
//!     20+channel 收发；InitFlash 的 4 字节回复按 PX4 规则生成
//!     `[sig_lo, sig_hi, input_pin, interface_mode]`（1=SiLabs、4=ARM）。
//!
//! 关键约束（照 PX4 `esc_4way.cpp` / `serialpassthrough.cpp`）：
//!   - 每个 bootloader 帧必须放在**单条** `SERIAL_CONTROL`（≤70 字节）里发出：PX4 逐条把
//!     缓冲写入 ESC 引脚，跨 MAVLink 帧的间隔超过 bootloader 的 ~260 µs 帧间隔会丢帧。
//!     所以写入按 64 字节切片（数据 + 2 字节 CRC ≤ 70）；
//!   - `SERIAL_CONTROL` 初始化帧（count=0，baudrate=19200）先发给 PX4 启动 passthrough
//!     实例，稍等实例注册完成后再发真实数据；
//!   - 同一时刻只能有一个 ESC bit-bang 通道（PX4 限制），通道由打开时的 `channel` 固定；
//!   - 需要飞控端 `CONFIG_DRIVERS_SERIALPASSTHROUGH=y`、`CONFIG_SERIALPASSTHROUGH_BITBANG=y`，
//!     且 `PASSTHRU_EN=1` 并重启（PASSTHRU_EN 重启后自动复位，输出恢复正常）；
//!   - `SERIAL_CONTROL` 是单发送者模型：本会话打开期间不要同时用串口直通/控制台占用。

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use mav_core::MavMessage;
use mav_core::mavlink::dialects::all as apm;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tracing::{debug, info, warn};

use crate::blheli_link;
use num_traits::FromPrimitive;

use server::hub::Hub;

/// PX4 `SERIAL_CONTROL_DEV_ESC0` = 20；ESC0..7 对应设备 20..27。
pub const PX4_ESC_DEVICE_BASE: u8 = 20;
/// ESC 引脚 bit-bang UART 与 BLHeli bootloader 的速率（PX4 `ESC_UART_MAX_BAUDRATE`）。
pub const PX4_ESC_BAUD: u32 = 19_200;
pub const PX4_ESC_MAX_CHANNEL: u8 = 7;

const SC_DATA_LEN: usize = 70;
/// bootloader 帧 = 数据 + 2 字节 CRC，必须 ≤ 单条 SERIAL_CONTROL 的 70 字节。
const WRITE_CHUNK: usize = 64;

const BL_RUN: u8 = 0x00;
const BL_PROG_FLASH: u8 = 0x01;
const BL_ERASE_FLASH: u8 = 0x02;
const BL_READ_FLASH: u8 = 0x03;
const BL_KEEP_ALIVE: u8 = 0xFD;
const BL_SET_BUFFER: u8 = 0xFE;
const BL_SET_ADDRESS: u8 = 0xFF;
const BL_ACK_OK: u8 = 0x30;
const BL_ACK_BAD_COMMAND: u8 = 0xC1;

const MODE_SIL_BLB: u8 = 1; // SiLabs BLHeli_S / Bluejay bootloader
const MODE_ARM_BLB: u8 = 4; // BLHeli_32 / AM32 bootloader

const ACK_OK: u8 = 0x00;
const ACK_INVALID_CMD: u8 = 0x02;
const ACK_INVALID_CHANNEL: u8 = 0x08;
const ACK_INVALID_PARAM: u8 = 0x09;
const ACK_GENERAL_ERROR: u8 = 0x0F;

/// BLHeli bootloader CRC16：多项式 0xA001（反射 0x8005），初值 0，低字节先发。
pub fn bl_crc(data: &[u8]) -> u16 {
    let mut crc: u16 = 0;
    for &byte in data {
        let mut b = u16::from(byte);
        for _ in 0..8 {
            crc = if (b ^ crc) & 1 != 0 {
                (crc >> 1) ^ 0xA001
            } else {
                crc >> 1
            };
            b >>= 1;
        }
    }
    crc
}

/// 给 bootloader 帧体追加 CRC（低字节先）。
fn bl_frame(body: &[u8]) -> Vec<u8> {
    let mut f = Vec::with_capacity(body.len() + 2);
    f.extend_from_slice(body);
    f.extend_from_slice(&bl_crc(body).to_le_bytes());
    f
}

pub fn frame_run() -> Vec<u8> {
    bl_frame(&[BL_RUN, 0])
}

pub fn frame_set_address(addr: u16) -> Vec<u8> {
    let hi = (addr >> 8) as u8;
    let lo = addr as u8;
    bl_frame(&[BL_SET_ADDRESS, 0, hi, lo])
}

pub fn frame_set_buffer(len: u16) -> Vec<u8> {
    let hi = (len >> 8) as u8;
    let lo = len as u8;
    bl_frame(&[BL_SET_BUFFER, 0, hi, lo])
}

pub fn frame_read_flash(len: u16) -> Vec<u8> {
    // 长度位低 8 位，0 表示 256（PX4 `_esc.read` 同构）
    bl_frame(&[BL_READ_FLASH, (len & 0xFF) as u8])
}

pub fn frame_prog_flash() -> Vec<u8> {
    bl_frame(&[BL_PROG_FLASH, 1])
}

pub fn frame_erase_flash() -> Vec<u8> {
    bl_frame(&[BL_ERASE_FLASH, 1])
}

pub fn frame_keep_alive() -> Vec<u8> {
    bl_frame(&[BL_KEEP_ALIVE, 0])
}

/// 引导加载器握手帧：12 个 0 + 0x0D + "BLHeli" + 固定 CRC `0xF4 0x7D`
/// （PX4 `EscBootloader::init`；该 CRC 是 bootloader 对 `"BLHeli"` 五个字节算出的值，低字节先发）。
pub fn frame_init_probe() -> Vec<u8> {
    let mut f = Vec::with_capacity(21);
    f.extend_from_slice(&[0u8; 12]);
    f.push(0x0D);
    f.extend_from_slice(b"BLHeli");
    f.extend_from_slice(&[0xF4, 0x7D]);
    f
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EscInitInfo {
    pub signature: u16,
    pub input: u8,
    pub interface_mode: u8,
}

/// 解析 bootloader 握手回复 9 字节：`471 pinCode sigHi sigLo bootVer pages ack(0x30)`。
pub fn parse_init_reply(raw: &[u8]) -> Option<EscInitInfo> {
    if raw.len() < 9 || &raw[..3] != b"471" || raw[8] != BL_ACK_OK {
        return None;
    }
    let sig = (u16::from(raw[4]) << 8) | u16::from(raw[5]);
    let interface_mode = if sig > 0xE800 && sig < 0xF900 {
        MODE_SIL_BLB
    } else if raw[4] > 0x00 && raw[4] < 0x90 && raw[5] == 0x06 {
        MODE_ARM_BLB
    } else {
        // Atmel 或未知签名：与 PX4 `esc_4way` 一致，不当作可配置设备
        return None;
    };
    Some(EscInitInfo {
        signature: sig,
        input: raw[3],
        interface_mode,
    })
}

// ============================================================================
// 与 gcsd pump 的接口
// ============================================================================

#[derive(Debug)]
pub enum Px4EscCmd {
    Open {
        channel: u8,
    },
    Close,
    Get,
    Request {
        id: u64,
        cmd: u8,
        address: u16,
        payload: Vec<u8>,
        timeout_ms: u64,
    },
}

/// 句柄：pump 用它投递命令，并读取当前是否占用会话（与串口直通 / ArduPilot 4way 互斥）。
#[derive(Clone)]
pub struct Px4EscHandle {
    tx: mpsc::Sender<Px4EscCmd>,
    open: Arc<AtomicBool>,
}

impl Px4EscHandle {
    /// 启动桥接任务，返回命令句柄与「入站 SERIAL_CONTROL 字节」的投递端
    /// `(device, bytes)`，由 pump 在收到设备号 20..27 的回包时转发。
    pub fn spawn(
        hub: Arc<Hub>,
        out_tx: mpsc::Sender<MavMessage>,
    ) -> (Self, mpsc::UnboundedSender<(u8, Vec<u8>)>) {
        let (cmd_tx, cmd_rx) = mpsc::channel(32);
        let (in_tx, in_rx) = mpsc::unbounded_channel();
        let open = Arc::new(AtomicBool::new(false));
        let open_task = open.clone();
        tokio::spawn(async move {
            let mut bridge = Bridge::new(hub, out_tx, cmd_rx, in_rx, open_task);
            bridge.run().await;
        });
        (Self { tx: cmd_tx, open }, in_tx)
    }

    pub fn is_open(&self) -> bool {
        self.open.load(Ordering::Acquire)
    }

    /// 投递命令；返回 false 表示命令队列已满 / 桥接任务已结束。
    pub fn submit(&self, cmd: Px4EscCmd) -> bool {
        self.tx.try_send(cmd).is_ok()
    }
}

pub fn error_event(id: u64, code: &str, message: impl Into<String>) -> Value {
    json!({
        "type": "blheli.error",
        "source": "px4",
        "id": id,
        "code": code,
        "message": message.into(),
    })
}

fn reply_event(id: u64, cmd: u8, address: u16, payload: &[u8], ack: u8) -> Value {
    json!({
        "type": "blheli.reply",
        "source": "px4",
        "id": id,
        "cmd": cmd,
        "address": address,
        "payloadHex": blheli_link::to_hex(payload),
        "ack": ack,
        "ackText": blheli_link::ack_text(ack),
        "ok": ack == ACK_OK,
    })
}

#[derive(Debug, Clone, Copy)]
enum StepErr {
    /// 整条 4way 请求超时
    Timeout,
    /// 单个 bootloader 交换超时（可按协议失败处理）
    StepTimeout,
    /// 会话被关闭
    Closed,
    /// MAVLink 链路写队列不可用
    LinkDown,
    /// 协议错误（CRC 不符、ACK 不对、长度非法等）
    Protocol,
}

enum ReqErr {
    Closed,
    LinkDown,
    Timeout(String),
}

enum Wake {
    Timeout,
    In(Option<(u8, Vec<u8>)>),
    Cmd(Option<Px4EscCmd>),
}

struct PendingSeen {
    id: u64,
    cmd: u8,
    address: u16,
}

struct Session {
    channel: u8,
    device: u8,
    data_started: bool,
    connected: bool,
    mode: u8,
    rx: Vec<u8>,
}

struct Bridge {
    hub: Arc<Hub>,
    tx: mpsc::Sender<MavMessage>,
    cmd_rx: mpsc::Receiver<Px4EscCmd>,
    in_rx: mpsc::UnboundedReceiver<(u8, Vec<u8>)>,
    open_flag: Arc<AtomicBool>,
    session: Option<Session>,
    pending: Option<PendingSeen>,
    req_deadline: Option<tokio::time::Instant>,
}

impl Bridge {
    fn new(
        hub: Arc<Hub>,
        tx: mpsc::Sender<MavMessage>,
        cmd_rx: mpsc::Receiver<Px4EscCmd>,
        in_rx: mpsc::UnboundedReceiver<(u8, Vec<u8>)>,
        open_flag: Arc<AtomicBool>,
    ) -> Self {
        Self {
            hub,
            tx,
            cmd_rx,
            in_rx,
            open_flag,
            session: None,
            pending: None,
            req_deadline: None,
        }
    }

    fn broadcast(&self, v: Value) {
        self.hub.broadcast_control(v.to_string());
    }

    fn state_json(&self, reason: Option<&str>) -> Value {
        let mut v = json!({
            "type": "blheli.px4.state",
            "source": "px4",
            "open": self.session.is_some(),
            "channel": self.session.as_ref().map(|s| s.channel).unwrap_or(0),
            "pending": self.pending.as_ref().map(|p| json!({
                "id": p.id, "cmd": p.cmd, "address": p.address
            })),
        });
        if let Some(r) = reason {
            v["reason"] = json!(r);
        }
        v
    }

    fn broadcast_state(&self, reason: Option<&str>) {
        self.broadcast(self.state_json(reason));
    }

    async fn run(&mut self) {
        loop {
            let Some(cmd) = self.cmd_rx.recv().await else {
                self.shutdown("disconnected");
                break;
            };
            match cmd {
                Px4EscCmd::Get => self.broadcast_state(None),
                Px4EscCmd::Open { channel } => self.handle_open(channel),
                Px4EscCmd::Close => {
                    if self.session.take().is_some() {
                        self.open_flag.store(false, Ordering::Release);
                        self.pending = None;
                        info!("PX4 链路电调直通已关闭");
                        self.broadcast_state(Some("closed"));
                    } else {
                        self.broadcast_state(Some("closed"));
                    }
                }
                Px4EscCmd::Request {
                    id,
                    cmd,
                    address,
                    payload,
                    timeout_ms,
                } => {
                    if self.session.is_none() {
                        self.broadcast(error_event(id, "not_open", "请先打开 PX4 链路电调直通"));
                        continue;
                    }
                    if self.pending.is_some() {
                        self.broadcast(error_event(id, "busy", "上一条 PX4 链路请求仍在等待回复"));
                        continue;
                    }
                    self.pending = Some(PendingSeen { id, cmd, address });
                    self.broadcast_state(None);
                    let result = self
                        .run_request(id, cmd, address, &payload, timeout_ms)
                        .await;
                    self.pending = None;
                    match result {
                        Ok((reply_payload, ack)) => {
                            self.broadcast(reply_event(id, cmd, address, &reply_payload, ack));
                        }
                        Err(ReqErr::Closed) => {
                            self.broadcast(error_event(id, "closed", "PX4 链路电调直通已关闭"));
                        }
                        Err(ReqErr::LinkDown) => {
                            self.broadcast(error_event(id, "link_down", "链路已断开"));
                        }
                        Err(ReqErr::Timeout(msg)) => {
                            self.broadcast(error_event(id, "timeout", msg));
                        }
                    }
                    self.req_deadline = None;
                    self.broadcast_state(None);
                }
            }
        }
    }

    fn handle_open(&mut self, channel: u8) {
        if channel > PX4_ESC_MAX_CHANNEL {
            self.broadcast(error_event(
                0,
                "bad_request",
                format!("ESC 通道必须是 0–{PX4_ESC_MAX_CHANNEL}（收到 {channel}）"),
            ));
            return;
        }
        if self.session.is_some() {
            self.broadcast(error_event(0, "busy", "PX4 链路电调直通已打开，请先关闭"));
            return;
        }
        let device = PX4_ESC_DEVICE_BASE + channel;
        self.session = Some(Session {
            channel,
            device,
            data_started: false,
            connected: false,
            mode: 0,
            rx: Vec::new(),
        });
        self.open_flag.store(true, Ordering::Release);
        // 先发一条零长度 SERIAL_CONTROL 初始化帧（带 baudrate=19200）让 PX4 启动
        // serialpassthrough 实例并接管 ESC 信号脚；真实数据在 ensure_started 里稍后发出。
        let msg = sc_message(device, PX4_ESC_BAUD, &[]);
        if self.tx.try_send(msg).is_err() {
            self.session = None;
            self.open_flag.store(false, Ordering::Release);
            self.broadcast(error_event(0, "link_down", "MAVLink 写队列不可用"));
            return;
        }
        info!(
            channel,
            device, "PX4 链路电调直通已打开（SERIAL_CONTROL ESC 通道）"
        );
        self.broadcast_state(None);
    }

    fn shutdown(&mut self, reason: &str) {
        if self.session.take().is_some() {
            self.open_flag.store(false, Ordering::Release);
            self.pending = None;
            warn!(reason, "PX4 链路电调直通结束");
            self.broadcast_state(Some(reason));
        }
    }

    async fn send_sc(&mut self, data: &[u8]) -> Result<(), StepErr> {
        if data.len() > SC_DATA_LEN {
            return Err(StepErr::Protocol);
        }
        // baudrate 只在 PX4 首次为该设备创建 passthrough 实例时生效；之后的帧带着同样的
        // 19200 也无害（已存在实例时 `startForDevice` 直接返回），且能避免初始化帧后实例
        // 尚未注册时下一条帧因 baud=0 起不来。
        let (device, need_wait) = match self.session.as_mut() {
            None => return Err(StepErr::Closed),
            Some(s) => {
                let need_wait = !s.data_started;
                s.data_started = true;
                (s.device, need_wait)
            }
        };
        if need_wait {
            // PX4 文档：收到初始化帧后稍等 passthrough 任务启动再发真实数据；此处给 500 ms，
            // 期间仍响应关闭/查询等命令。ESC 应用通常还要 ~2 s 才进入 bootloader，
            // InitFlash 会在自己的超时内持续重试握手。
            self.sleep_interruptible(Duration::from_millis(500)).await?;
        }
        let msg = sc_message(device, PX4_ESC_BAUD, data);
        match tokio::time::timeout(Duration::from_millis(500), self.tx.send(msg)).await {
            Ok(Ok(())) => Ok(()),
            _ => Err(StepErr::LinkDown),
        }
    }

    async fn sleep_interruptible(&mut self, dur: Duration) -> Result<(), StepErr> {
        if dur.is_zero() {
            return Ok(());
        }
        let deadline = tokio::time::Instant::now() + dur;
        loop {
            let now = tokio::time::Instant::now();
            if now >= deadline {
                return Ok(());
            }
            let wake = tokio::select! {
                _ = tokio::time::sleep(deadline - now) => Wake::Timeout,
                r = self.in_rx.recv() => Wake::In(r),
                r = self.cmd_rx.recv() => Wake::Cmd(r),
            };
            match wake {
                Wake::Timeout => return Ok(()),
                Wake::In(None) => return Err(StepErr::LinkDown),
                // 休眠期间到来的回包字节一律按陈旧数据丢弃
                Wake::In(Some(_)) => {}
                Wake::Cmd(None) => return Err(StepErr::LinkDown),
                Wake::Cmd(Some(cmd)) => self.handle_cmd_during_request(cmd)?,
            }
        }
    }

    fn handle_cmd_during_request(&mut self, cmd: Px4EscCmd) -> Result<(), StepErr> {
        match cmd {
            Px4EscCmd::Get => {
                self.broadcast_state(None);
                Ok(())
            }
            Px4EscCmd::Open { .. } => {
                self.broadcast(error_event(0, "busy", "PX4 链路电调直通已打开，请先关闭"));
                Ok(())
            }
            Px4EscCmd::Close => {
                if self.session.take().is_some() {
                    self.open_flag.store(false, Ordering::Release);
                    self.pending = None;
                    info!("PX4 链路电调直通已关闭（请求进行中）");
                    self.broadcast_state(Some("closed"));
                }
                Err(StepErr::Closed)
            }
            Px4EscCmd::Request { id, .. } => {
                self.broadcast(error_event(id, "busy", "上一条 PX4 链路请求仍在等待回复"));
                Ok(())
            }
        }
    }

    /// 发一帧 bootloader 数据并等待指定字节数。每次交换最多等 `cap`（同时受整条请求超时约束）。
    async fn exchange(
        &mut self,
        frame: &[u8],
        expect_len: usize,
        cap: Duration,
    ) -> Result<Vec<u8>, StepErr> {
        let req_deadline = self.req_deadline.ok_or(StepErr::Timeout)?;
        // 丢弃发送前的陈旧回包，避免污染本次应答
        while self.in_rx.try_recv().is_ok() {}
        match self.session.as_mut() {
            Some(s) => s.rx.clear(),
            None => return Err(StepErr::Closed),
        }
        self.send_sc(frame).await?;
        // 步超时从真正发出后开始算（首帧的 500 ms 启动等待不计入本次交换）
        let step_deadline = (tokio::time::Instant::now() + cap).min(req_deadline);
        loop {
            if let Some(s) = &self.session {
                if s.rx.len() >= expect_len {
                    return Ok(s.rx[..expect_len].to_vec());
                }
            } else {
                return Err(StepErr::Closed);
            }
            let now = tokio::time::Instant::now();
            if now >= step_deadline {
                return Err(if now >= req_deadline {
                    StepErr::Timeout
                } else {
                    StepErr::StepTimeout
                });
            }
            let wake = tokio::select! {
                _ = tokio::time::sleep(step_deadline - now) => Wake::Timeout,
                r = self.in_rx.recv() => Wake::In(r),
                r = self.cmd_rx.recv() => Wake::Cmd(r),
            };
            match wake {
                Wake::Timeout => {
                    let now = tokio::time::Instant::now();
                    return Err(if now >= req_deadline {
                        StepErr::Timeout
                    } else {
                        StepErr::StepTimeout
                    });
                }
                Wake::In(None) => return Err(StepErr::LinkDown),
                Wake::In(Some((dev, bytes))) => {
                    if let Some(s) = &mut self.session {
                        if dev == s.device {
                            s.rx.extend_from_slice(&bytes);
                        }
                    } else {
                        return Err(StepErr::Closed);
                    }
                }
                Wake::Cmd(None) => return Err(StepErr::LinkDown),
                Wake::Cmd(Some(cmd)) => self.handle_cmd_during_request(cmd)?,
            }
        }
    }

    async fn bl_set_address(&mut self, addr: u16) -> Result<(), StepErr> {
        let r = self
            .exchange(&frame_set_address(addr), 1, Duration::from_millis(400))
            .await?;
        if r.first() == Some(&BL_ACK_OK) {
            Ok(())
        } else {
            debug!(?r, addr, "bootloader set_address 未确认");
            Err(StepErr::Protocol)
        }
    }

    async fn bl_send_no_ack(&mut self, frame: &[u8]) -> Result<(), StepErr> {
        self.send_sc(frame).await?;
        // PX4 esc_4way 对 SET_BUFFER 等 2 ms 确认没有拒绝应答；这里给 5 ms 并把迟到字节留给
        // 下一次 exchange 的起始清理丢弃。
        self.sleep_interruptible(Duration::from_millis(5)).await
    }

    async fn bl_connect(&mut self) -> Result<EscInitInfo, StepErr> {
        let probe = frame_init_probe();
        loop {
            if self.req_expired() {
                return Err(StepErr::Timeout);
            }
            match self.exchange(&probe, 9, Duration::from_millis(250)).await {
                Ok(raw) => {
                    if let Some(info) = parse_init_reply(&raw) {
                        if let Some(s) = &mut self.session {
                            s.connected = true;
                            s.mode = info.interface_mode;
                        }
                        return Ok(info);
                    }
                }
                Err(StepErr::StepTimeout) => {}
                Err(e) => return Err(e),
            }
            let wait = self.remaining().min(Duration::from_millis(250));
            if wait.is_zero() {
                return Err(StepErr::Timeout);
            }
            self.sleep_interruptible(wait).await?;
        }
    }

    async fn bl_read(&mut self, addr: u16, len: usize) -> Result<Vec<u8>, StepErr> {
        if len == 0 || len > 256 {
            return Err(StepErr::Protocol);
        }
        self.bl_set_address(addr).await?;
        let raw = self
            .exchange(
                &frame_read_flash(len as u16),
                len + 3,
                Duration::from_millis(800),
            )
            .await?;
        let data = raw[..len].to_vec();
        let crc = u16::from_le_bytes([raw[len], raw[len + 1]]);
        let ack = raw[len + 2];
        if ack != BL_ACK_OK || bl_crc(&data) != crc {
            debug!(ack, crc, "bootloader 读取校验失败");
            return Err(StepErr::Protocol);
        }
        Ok(data)
    }

    async fn bl_write(&mut self, addr: u16, data: &[u8]) -> Result<(), StepErr> {
        for (i, chunk) in data.chunks(WRITE_CHUNK).enumerate() {
            let chunk_addr = u32::from(addr) + (i * WRITE_CHUNK) as u32;
            if chunk_addr > u32::from(u16::MAX) {
                return Err(StepErr::Protocol);
            }
            self.bl_set_address(chunk_addr as u16).await?;
            self.bl_send_no_ack(&frame_set_buffer(chunk.len() as u16))
                .await?;
            let payload_frame = bl_frame(chunk);
            let r = self
                .exchange(&payload_frame, 1, Duration::from_millis(500))
                .await?;
            if r.first() != Some(&BL_ACK_OK) {
                debug!(?r, "bootloader 写数据未确认");
                return Err(StepErr::Protocol);
            }
            let r = self
                .exchange(&frame_prog_flash(), 1, Duration::from_millis(1500))
                .await?;
            if r.first() != Some(&BL_ACK_OK) {
                debug!(?r, "bootloader 编程未确认");
                return Err(StepErr::Protocol);
            }
        }
        Ok(())
    }

    async fn bl_erase(&mut self, addr: u16) -> Result<(), StepErr> {
        self.bl_set_address(addr).await?;
        let r = self
            .exchange(&frame_erase_flash(), 1, Duration::from_millis(1500))
            .await?;
        if r.first() == Some(&BL_ACK_OK) {
            Ok(())
        } else {
            debug!(?r, "bootloader 擦除未确认");
            Err(StepErr::Protocol)
        }
    }

    fn req_expired(&self) -> bool {
        self.req_deadline
            .map(|d| tokio::time::Instant::now() >= d)
            .unwrap_or(true)
    }

    fn remaining(&self) -> Duration {
        match self.req_deadline {
            Some(d) => d.saturating_duration_since(tokio::time::Instant::now()),
            None => Duration::ZERO,
        }
    }

    async fn run_request(
        &mut self,
        _id: u64,
        cmd: u8,
        address: u16,
        payload: &[u8],
        timeout_ms: u64,
    ) -> Result<(Vec<u8>, u8), ReqErr> {
        let timeout_ms = if timeout_ms == 0 {
            1_000
        } else {
            timeout_ms.min(10_000)
        };
        self.req_deadline = Some(tokio::time::Instant::now() + Duration::from_millis(timeout_ms));
        let res = self.dispatch_4way(cmd, address, payload).await;
        self.req_deadline = None;
        match res {
            Ok(v) => Ok(v),
            Err(StepErr::Timeout) => Err(ReqErr::Timeout(format!(
                "等待电调回复超时（{timeout_ms} ms，cmd=0x{cmd:02X}）"
            ))),
            Err(StepErr::Closed) => Err(ReqErr::Closed),
            Err(StepErr::LinkDown) => Err(ReqErr::LinkDown),
            Err(StepErr::StepTimeout) | Err(StepErr::Protocol) => {
                Ok((Vec::new(), ACK_GENERAL_ERROR))
            }
        }
    }

    async fn dispatch_4way(
        &mut self,
        cmd: u8,
        address: u16,
        payload: &[u8],
    ) -> Result<(Vec<u8>, u8), StepErr> {
        let channel = match &self.session {
            Some(s) => s.channel,
            None => return Err(StepErr::Closed),
        };
        match cmd {
            // InterfaceTestAlive：ESC 未连接时用 keep-alive 帧探测（bootloader 回“坏命令”ACK）
            0x30 => {
                match self
                    .exchange(&frame_keep_alive(), 1, Duration::from_millis(300))
                    .await
                {
                    Ok(raw)
                        if matches!(raw.first(), Some(&BL_ACK_OK) | Some(&BL_ACK_BAD_COMMAND)) =>
                    {
                        Ok((Vec::new(), ACK_OK))
                    }
                    Ok(_) => Ok((Vec::new(), ACK_GENERAL_ERROR)),
                    Err(StepErr::StepTimeout) => Ok((Vec::new(), ACK_GENERAL_ERROR)),
                    Err(e) => Err(e),
                }
            }
            // 接口信息与 PX4 esc_4way 保持一致
            0x31 => Ok((vec![108], ACK_OK)),
            0x32 => Ok((b"PX4".to_vec(), ACK_OK)),
            0x33 => Ok((vec![200, 6], ACK_OK)),
            0x34 => Ok((Vec::new(), ACK_OK)),
            // DeviceReset：只接受打开时指定的通道；向 ESC 发 bootloader RUN 帧（无 ACK）
            0x35 => {
                if payload.first().copied() != Some(channel) {
                    return Ok((Vec::new(), ACK_INVALID_CHANNEL));
                }
                self.send_sc(&frame_run()).await?;
                if let Some(s) = &mut self.session {
                    s.connected = false;
                    s.mode = 0;
                }
                self.sleep_interruptible(Duration::from_millis(3)).await?;
                Ok((Vec::new(), ACK_OK))
            }
            // DeviceInitFlash：重试握手直到成功或整条请求超时；回复 [sig_lo, sig_hi, input, mode]
            0x37 => {
                if payload.first().copied() != Some(channel) {
                    return Ok((Vec::new(), ACK_INVALID_CHANNEL));
                }
                let info = match self.bl_connect().await {
                    Ok(info) => info,
                    Err(StepErr::StepTimeout) | Err(StepErr::Protocol) => {
                        return Ok((Vec::new(), ACK_GENERAL_ERROR));
                    }
                    Err(e) => return Err(e),
                };
                let lo = info.signature as u8;
                let hi = (info.signature >> 8) as u8;
                Ok((vec![lo, hi, info.input, info.interface_mode], ACK_OK))
            }
            // DeviceRead：读 FLASH 数据并校验 bootloader 回的 CRC
            0x3A => {
                let connected = self.session.as_ref().map(|s| s.connected).unwrap_or(false);
                if !connected {
                    return Ok((Vec::new(), ACK_GENERAL_ERROR));
                }
                let len = payload
                    .first()
                    .map(|&b| if b == 0 { 256 } else { usize::from(b) })
                    .unwrap_or(256);
                let data = match self.bl_read(address, len).await {
                    Ok(d) => d,
                    Err(StepErr::StepTimeout) | Err(StepErr::Protocol) => {
                        return Ok((Vec::new(), ACK_GENERAL_ERROR));
                    }
                    Err(e) => return Err(e),
                };
                Ok((data, ACK_OK))
            }
            // DevicePageErase：页号 → 地址（SiLabs 512 B/页，ARM 1024 B/页）
            0x39 => {
                let (connected, mode) = match &self.session {
                    Some(s) => (s.connected, s.mode),
                    None => return Err(StepErr::Closed),
                };
                if !connected {
                    return Ok((Vec::new(), ACK_GENERAL_ERROR));
                }
                let page = payload.first().copied().unwrap_or(0);
                let page_size = if mode == MODE_SIL_BLB {
                    512u32
                } else {
                    1024u32
                };
                let addr = u32::from(page) * page_size;
                if addr > u32::from(u16::MAX) {
                    return Ok((Vec::new(), ACK_INVALID_PARAM));
                }
                match self.bl_erase(addr as u16).await {
                    Ok(()) => Ok((Vec::new(), ACK_OK)),
                    Err(StepErr::StepTimeout) | Err(StepErr::Protocol) => {
                        Ok((Vec::new(), ACK_GENERAL_ERROR))
                    }
                    Err(e) => Err(e),
                }
            }
            // DeviceWrite：按 64 字节切片（每帧 + CRC ≤ 70 字节）逐块写入
            0x3B => {
                let connected = self.session.as_ref().map(|s| s.connected).unwrap_or(false);
                if !connected {
                    return Ok((Vec::new(), ACK_GENERAL_ERROR));
                }
                if payload.is_empty() {
                    return Ok((Vec::new(), ACK_INVALID_PARAM));
                }
                match self.bl_write(address, payload).await {
                    Ok(()) => Ok((Vec::new(), ACK_OK)),
                    Err(StepErr::StepTimeout) | Err(StepErr::Protocol) => {
                        Ok((Vec::new(), ACK_GENERAL_ERROR))
                    }
                    Err(e) => Err(e),
                }
            }
            // InterfaceSetMode：仅接受 SiLabs(1) / ARM(4) 引导模式
            0x3F => {
                let mode = payload.first().copied().unwrap_or(0);
                if mode == MODE_SIL_BLB || mode == MODE_ARM_BLB {
                    Ok((Vec::new(), ACK_OK))
                } else {
                    Ok((Vec::new(), ACK_INVALID_PARAM))
                }
            }
            // EEPROM 读写只适用于 Atmel，PX4 esc_4way 同样按非法命令处理
            0x3D | 0x3E => Ok((Vec::new(), ACK_INVALID_CMD)),
            _ => Ok((Vec::new(), ACK_INVALID_CMD)),
        }
    }
}

fn sc_message(device: u8, baud: u32, data: &[u8]) -> MavMessage {
    let mut arr = [0u8; SC_DATA_LEN];
    let n = data.len().min(SC_DATA_LEN);
    arr[..n].copy_from_slice(&data[..n]);
    let dev = apm::SerialControlDev::from_u16(u16::from(device))
        .unwrap_or(apm::SerialControlDev::SERIAL_CONTROL_DEV_ESC0);
    MavMessage::SERIAL_CONTROL(apm::SERIAL_CONTROL_DATA {
        baudrate: baud,
        timeout: 0,
        device: dev,
        flags: apm::SerialControlFlag::SERIAL_CONTROL_FLAG_RESPOND
            | apm::SerialControlFlag::SERIAL_CONTROL_FLAG_EXCLUSIVE,
        count: n as u8,
        data: arr,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bootloader_crc_matches_blheli_init_vector() {
        // 与 PX4 `EscBootloader::init` 一致：握手帧尾部固定为 "BLHeli" 的 CRC（0x7DF4，低字节先）
        assert_eq!(bl_crc(b"BLHeli"), 0x7DF4);
        let probe = frame_init_probe();
        assert_eq!(probe.len(), 21);
        assert_eq!(
            &probe[..13],
            &[0u8; 12].iter().copied().chain([0x0D]).collect::<Vec<_>>()[..]
        );
        assert_eq!(&probe[13..19], b"BLHeli");
        assert_eq!(&probe[19..], &[0xF4, 0x7D]);
    }

    #[test]
    fn frame_layouts_match_px4_esc_4way() {
        let set_addr = frame_set_address(0x1A00);
        assert_eq!(&set_addr[..4], &[0xFF, 0, 0x1A, 0x00]);
        assert_eq!(set_addr.len(), 6);
        let set_buf = frame_set_buffer(64);
        assert_eq!(&set_buf[..4], &[0xFE, 0, 0x00, 0x40]);
        let read = frame_read_flash(0xB0);
        assert_eq!(&read[..2], &[0x03, 0xB0]);
        assert_eq!(frame_prog_flash().len(), 4);
        assert_eq!(frame_erase_flash().len(), 4);
        assert_eq!(frame_run().len(), 4);
        assert_eq!(frame_keep_alive().len(), 4);
    }

    #[test]
    fn parse_init_reply_detects_silabs_and_arm() {
        let silabs = [b'4', b'7', b'1', 0x02, 0xE8, 0xB1, 0x12, 40, 0x30];
        let info = parse_init_reply(&silabs).expect("SiLabs");
        assert_eq!(info.signature, 0xE8B1);
        assert_eq!(info.input, 0x02);
        assert_eq!(info.interface_mode, MODE_SIL_BLB);

        let arm = [b'4', b'7', b'1', 0x14, 0x1F, 0x06, 0x06, 1, 0x30];
        let info = parse_init_reply(&arm).expect("ARM");
        assert_eq!(info.signature, 0x1F06);
        assert_eq!(info.input, 0x14);
        assert_eq!(info.interface_mode, MODE_ARM_BLB);
    }

    #[test]
    fn parse_init_reply_rejects_bad_ack_and_unsupported_mcu() {
        let bad_ack = [b'4', b'7', b'1', 0x02, 0xE8, 0xB1, 0x12, 40, 0x00];
        assert!(parse_init_reply(&bad_ack).is_none());
        let atmel = [b'4', b'7', b'1', 0x02, 0x00, 0x00, 0x12, 40, 0x30];
        assert!(parse_init_reply(&atmel).is_none());
        assert!(parse_init_reply(b"471").is_none());
    }

    #[test]
    fn sc_message_encodes_esc_device_and_limits_payload() {
        let msg = sc_message(21, PX4_ESC_BAUD, &[0x2F, 0x35, 0x01]);
        match msg {
            MavMessage::SERIAL_CONTROL(d) => {
                assert_eq!(d.device, apm::SerialControlDev::SERIAL_CONTROL_DEV_ESC1);
                assert_eq!(d.baudrate, 19_200);
                assert_eq!(d.count, 3);
                assert_eq!(&d.data[..3], &[0x2F, 0x35, 0x01]);
            }
            _ => panic!("期望 SERIAL_CONTROL"),
        }
        let big = sc_message(20, 0, &[0xAA; 80]);
        match big {
            MavMessage::SERIAL_CONTROL(d) => {
                assert_eq!(d.count, 70);
                assert_eq!(d.data.len(), 70);
            }
            _ => panic!("期望 SERIAL_CONTROL"),
        }
    }

    async fn recv_sc(rx: &mut mpsc::Receiver<MavMessage>, wait_ms: u64) -> (u8, u32, Vec<u8>) {
        let msg = tokio::time::timeout(Duration::from_millis(wait_ms), rx.recv())
            .await
            .expect("等待出站 SERIAL_CONTROL 超时")
            .expect("出站通道已关闭");
        match msg {
            MavMessage::SERIAL_CONTROL(d) => {
                let n = usize::from(d.count.min(SC_DATA_LEN as u8));
                (d.device as u8, d.baudrate, d.data[..n].to_vec())
            }
            other => panic!("期望 SERIAL_CONTROL，收到 {other:?}"),
        }
    }

    async fn wait_control(
        rx: &mut tokio::sync::broadcast::Receiver<Arc<String>>,
        pred: impl Fn(&Value) -> bool,
        wait_ms: u64,
    ) -> Value {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(wait_ms);
        loop {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            let raw = tokio::time::timeout(left, rx.recv())
                .await
                .expect("等待控制帧广播超时")
                .expect("控制帧广播通道已关闭");
            let v: Value = serde_json::from_str(&raw).expect("控制帧应为 JSON");
            if pred(&v) {
                return v;
            }
        }
    }

    /// 假 PX4 通道（bounded 出站队列 + 手工注入入站 SERIAL_CONTROL 回包）验证桥接全流程：
    /// 打开发零长度初始化帧 → InitFlash 发握手帧并解析 9 字节回复 → DeviceRead 的
    /// SET_ADDRESS / READ_FLASH 与 CRC 校验 → 关闭广播状态。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn bridge_open_init_flash_and_read_roundtrip() {
        let hub = Hub::new(64);
        let mut ctl = hub.subscribe_control();
        let (out_tx, mut out_rx) = mpsc::channel(64);
        let (handle, in_tx) = Px4EscHandle::spawn(hub.clone(), out_tx);

        assert!(handle.submit(Px4EscCmd::Open { channel: 1 }));
        let (dev, baud, data) = recv_sc(&mut out_rx, 1000).await;
        assert_eq!(dev, 21, "channel 1 → SERIAL_CONTROL ESC1 (21)");
        assert_eq!(baud, PX4_ESC_BAUD);
        assert!(data.is_empty(), "初始化帧 count=0 且带 baudrate");
        let open_state = wait_control(
            &mut ctl,
            |v| v["type"] == "blheli.px4.state" && v["open"] == true,
            1000,
        )
        .await;
        assert_eq!(open_state["channel"], 1);
        assert!(handle.is_open());

        // DeviceInitFlash(0x37)：首帧在 500 ms 启动等待之后发握手帧
        assert!(handle.submit(Px4EscCmd::Request {
            id: 7,
            cmd: 0x37,
            address: 0,
            payload: vec![1],
            timeout_ms: 4000,
        }));
        let (dev, baud, probe) = recv_sc(&mut out_rx, 2500).await;
        assert_eq!(dev, 21);
        assert_eq!(baud, PX4_ESC_BAUD);
        assert_eq!(probe, frame_init_probe());
        // 握手回复："471" pinCode=0x04 sigHi=0xE8 sigLo=0xB1 bootVer pages ack=0x30
        let mut hs = b"471".to_vec();
        hs.extend_from_slice(&[0x04, 0xE8, 0xB1, 0x00, 0x01, 0x30]);
        in_tx.send((21, hs)).unwrap();
        let reply = wait_control(
            &mut ctl,
            |v| v["type"] == "blheli.reply" && v["id"] == 7,
            2000,
        )
        .await;
        assert_eq!(reply["source"], "px4");
        assert_eq!(reply["ok"], true);
        assert_eq!(reply["ack"], 0);
        // 4way InitFlash 回复布局：[sig_lo, sig_hi, input, mode]
        assert_eq!(reply["payloadHex"], "b1e80401");

        // DeviceRead(0x3A)：地址 0x1A00 读 4 字节
        assert!(handle.submit(Px4EscCmd::Request {
            id: 8,
            cmd: 0x3A,
            address: 0x1A00,
            payload: vec![4],
            timeout_ms: 2000,
        }));
        let (dev, _, set_addr) = recv_sc(&mut out_rx, 1000).await;
        assert_eq!(dev, 21);
        assert_eq!(set_addr, frame_set_address(0x1A00));
        in_tx.send((21, vec![BL_ACK_OK])).unwrap();
        let (_, _, read_cmd) = recv_sc(&mut out_rx, 1000).await;
        assert_eq!(read_cmd, frame_read_flash(4));
        let flash = [0xAA, 0xBB, 0xCC, 0xDD];
        let mut resp = flash.to_vec();
        resp.extend_from_slice(&bl_crc(&flash).to_le_bytes());
        resp.push(BL_ACK_OK);
        in_tx.send((21, resp)).unwrap();
        let reply2 = wait_control(
            &mut ctl,
            |v| v["type"] == "blheli.reply" && v["id"] == 8,
            2000,
        )
        .await;
        assert_eq!(reply2["payloadHex"], "aabbccdd");
        assert_eq!(reply2["ack"], 0);

        // 关闭后广播 open:false / reason:"closed"，并释放互斥标志
        assert!(handle.submit(Px4EscCmd::Close));
        let closed = wait_control(
            &mut ctl,
            |v| v["type"] == "blheli.px4.state" && v["open"] == false,
            1000,
        )
        .await;
        assert_eq!(closed["reason"], "closed");
        assert!(!handle.is_open());
    }

    /// 通道不匹配：对打开通道之外的 4way 请求直接回非法通道 ACK，不发任何 SERIAL_CONTROL。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn bridge_rejects_other_channel_without_sending() {
        let hub = Hub::new(32);
        let mut ctl = hub.subscribe_control();
        let (out_tx, mut out_rx) = mpsc::channel(16);
        let (handle, _in_tx) = Px4EscHandle::spawn(hub.clone(), out_tx);
        assert!(handle.submit(Px4EscCmd::Open { channel: 0 }));
        let _init = recv_sc(&mut out_rx, 1000).await;
        assert!(handle.submit(Px4EscCmd::Request {
            id: 3,
            cmd: 0x37,
            address: 0,
            payload: vec![5],
            timeout_ms: 1000,
        }));
        let reply = wait_control(
            &mut ctl,
            |v| v["type"] == "blheli.reply" && v["id"] == 3,
            1000,
        )
        .await;
        assert_eq!(reply["ack"], 0x08, "非法通道");
        assert!(
            out_rx.try_recv().is_err(),
            "通道不匹配不应向 PX4 发任何数据帧"
        );
    }
}

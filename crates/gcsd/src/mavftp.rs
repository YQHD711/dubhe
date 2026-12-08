//! MAVFTP 客户端（`FILE_TRANSFER_PROTOCOL`）：按块读飞控上的文件。
//!
//! **为什么不用 LOG_REQUEST_DATA 下日志**：那条路是「发一包(90 B) → 等一包」，
//! 吞吐 = 90 B / RTT。手机上走 USB → UDP 桥接时只有 3–5 KB/s。
//!
//! **为什么用 `BurstReadFile`（opcode 15）而不是 `ReadFile`**：
//!   `ReadFile` 一次只带回几百字节，仍然是一问一答；`BurstReadFile` 是「一次请求、
//!   飞控连续灌 ⌈len/239⌉ 个包回来，最后一个带 burst_complete」，中间不需要我们应答。
//!   于是吞吐 = BURST_SIZE / RTT，而不是 239 / RTT。
//!   PX4 的 `MavlinkFTP::_workBurst`、ArduPilot 的 `BurstReadFile`、QGC 的
//!   `FTPManager::_burstReadFileWorker` 走的都是这条。
//!   （QGC 只敢一次要 91 字节，因为 SiK 电台一个包就 64 字节 —— 我们走 USB/UDP，能要 8 KB。）
//!
//! 协议要点（mavlink.io/en/services/ftp.html）：
//! * payload 固定 251 字节：`seq u16 | session u8 | opcode u8 | size u8 | req_opcode u8 |
//!   burst_complete u8 | padding u8 | offset u32 | data[239]`
//! * 应答 opcode 恒为 128(ACK)，`data[0]` 是错误码，`data[1..]` 才是数据；
//!   `OpenFileRO` 成功后 `data[1..5]` 是文件长度（u32 LE）

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use mav_core::mavlink::dialects::ardupilotmega::*;

pub const PACKET_LEN: usize = 251;
pub const DATA_LEN: usize = 239;

pub const OP_TERMINATE: u8 = 1;
pub const OP_RESET: u8 = 2;
pub const OP_LIST: u8 = 3;
pub const OP_OPEN_RO: u8 = 4;
pub const OP_READ: u8 = 5;
/// 一次请求、连续回多个包。读大文件必须用它。
pub const OP_BURST_READ: u8 = 15;
pub const OP_ACK: u8 = 128;

/// 一次 `BurstReadFile` 要多少字节。
///
/// 飞控会把这一段拆成 ⌈len/239⌉ 个包**连续**发回来，中间不等我们应答，
/// 所以它基本等于「一个 RTT 里能拿多少」。32 KB ≈ 137 个包：
/// USB 全速虚拟串口 12 Mbps ≈ 1.2 MB/s，本机 UDP 桥接更不是瓶颈。
/// （QGC 只敢要 91 B，是因为它要兼容 SiK 电台一包 64 B；换成 USB 链路它一样能跑几百 KB/s。）
/// 真丢包时靠 FTP_IDLE 超时从缺口重发，代价可控。
const BURST_SIZE: u16 = 32768;

/// 一条 FTP 回复。
#[derive(Debug, Clone)]
pub struct Reply<'a> {
    pub seq: u16,
    pub session: u8,
    pub opcode: u8,
    pub req_opcode: u8,
    pub offset: u32,
    /// burst 的最后一条：收到它就可以发下一段
    pub burst_complete: bool,
    /// 错误码（0 = 成功）
    pub error: u8,
    /// 错误码之后的净数据
    pub data: &'a [u8],
}

fn read_u16(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([b[at], b[at + 1]])
}

fn read_u32(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

/// 解析一条 `FILE_TRANSFER_PROTOCOL`。不是应答（opcode != ACK）就返回 None。
pub fn parse_reply(msg: &MavMessage) -> Option<Reply<'_>> {
    let MavMessage::FILE_TRANSFER_PROTOCOL(ft) = msg else {
        return None;
    };
    let p = &ft.payload;
    if p[3] != OP_ACK {
        return None;
    }
    let size = p[4] as usize;
    let end = (12 + size).min(PACKET_LEN);
    let raw = if end > 12 { &p[12..end] } else { &p[12..12] };
    let error = raw.first().copied().unwrap_or(0);
    Some(Reply {
        seq: read_u16(p, 0),
        session: p[2],
        opcode: p[3],
        req_opcode: p[5],
        offset: read_u32(p, 8),
        burst_complete: p[6] != 0,
        error,
        data: if raw.len() > 1 { &raw[1..] } else { &raw[0..0] },
    })
}

/// 构造一条请求。`data` 超过 239 字节会被截断。
fn encode(
    target: (u8, u8),
    seq: u16,
    session: u8,
    opcode: u8,
    req_opcode: u8,
    offset: u32,
    data: &[u8],
) -> MavMessage {
    let mut payload = [0u8; PACKET_LEN];
    payload[0..2].copy_from_slice(&seq.to_le_bytes());
    payload[2] = session;
    payload[3] = opcode;
    payload[4] = data.len().min(DATA_LEN) as u8;
    payload[5] = req_opcode;
    payload[8..12].copy_from_slice(&offset.to_le_bytes());
    let n = data.len().min(DATA_LEN);
    payload[12..12 + n].copy_from_slice(&data[..n]);
    MavMessage::FILE_TRANSFER_PROTOCOL(FILE_TRANSFER_PROTOCOL_DATA {
        target_network: 0,
        target_system: target.0,
        target_component: target.1,
        payload,
    })
}

/// MAVFTP 下载状态机。一次只下一个文件，由 `log_link` 驱动。
pub struct FtpDownload {
    pub path: String,
    pub size: u32,
    session: u8,
    seq: u16,
    target: (u8, u8),
    /// 已按顺序拼好的字节数
    pub ofs: u32,
    pub buf: Vec<u8>,
    /// 乱序/提前到的块：offset -> 数据（等缺口补上再拼进 buf）
    ahead: BTreeMap<u32, Vec<u8>>,
    last_rx: Instant,
    pub opened: bool,
    /// 有一段 burst 正在传输（还没收到 burst_complete）
    burst_pending: bool,
}

impl FtpDownload {
    pub fn new(path: String, target: (u8, u8)) -> Self {
        Self {
            path,
            size: 0,
            session: 1,
            seq: 0,
            target,
            ofs: 0,
            buf: Vec::new(),
            ahead: BTreeMap::new(),
            last_rx: Instant::now(),
            opened: false,
            burst_pending: false,
        }
    }

    fn next_seq(&mut self) -> u16 {
        self.seq = self.seq.wrapping_add(1);
        self.seq
    }

    /// 清掉飞控侧残留的会话（上次异常退出会留一个，导致 open 直接失败）。
    pub fn reset(&mut self) -> MavMessage {
        let seq = self.next_seq();
        encode(self.target, seq, self.session, OP_RESET, 0, 0, &[])
    }

    /// 以只读方式打开文件；应答里带文件长度。
    pub fn open(&mut self) -> MavMessage {
        let seq = self.next_seq();
        let mut data = self.path.as_bytes().to_vec();
        data.push(0); // 路径以 NUL 结尾
        encode(self.target, seq, self.session, OP_OPEN_RO, 0, 0, &data)
    }

    pub fn terminate(&mut self) -> MavMessage {
        let seq = self.next_seq();
        encode(self.target, seq, self.session, OP_TERMINATE, 0, 0, &[])
    }

    /// 发一段 burst 请求。[offset, offset+len) 会被飞控拆成多个包连续回。
    fn burst_read(&mut self, offset: u32, len: u16) -> MavMessage {
        let seq = self.next_seq();
        encode(
            self.target,
            seq,
            self.session,
            OP_BURST_READ,
            0,
            offset,
            &len.to_le_bytes(),
        )
    }

    /// 没有 burst 在途就发下一段。上层在每次收到包之后调用即可。
    pub fn pump(&mut self) -> Vec<MavMessage> {
        if !self.opened || self.burst_pending {
            return Vec::new();
        }
        let next = self.buf.len() as u32;
        if next >= self.size {
            return Vec::new();
        }
        let len = self.size.saturating_sub(next).min(u32::from(BURST_SIZE)) as u16;
        self.burst_pending = true;
        self.last_rx = Instant::now();
        vec![self.burst_read(next, len)]
    }

    /// 处理一条应答。返回 true 表示这条消息属于本下载。
    pub fn on_reply(&mut self, msg: &MavMessage) -> bool {
        let Some(r) = parse_reply(msg) else {
            return false;
        };
        if r.session != self.session {
            return false;
        }
        self.last_rx = Instant::now();
        match r.req_opcode {
            OP_OPEN_RO => {
                if r.error != 0 {
                    return true;
                }
                if r.data.len() >= 4 {
                    self.size = read_u32(r.data, 0);
                    self.buf.reserve(self.size as usize);
                }
                self.opened = true;
                true
            }
            OP_READ | OP_BURST_READ => {
                if r.error != 0 {
                    // 出错了就把 burst 放掉，上层超时后会从缺口重发
                    self.burst_pending = false;
                    return true;
                }
                if !r.data.is_empty() {
                    self.ahead.insert(r.offset, r.data.to_vec());
                }
                // 把能按顺序拼的都拼上（burst 中间丢包时，缺口之后先留在 ahead）
                while let Some(chunk) = self.ahead.remove(&(self.buf.len() as u32)) {
                    self.buf.extend_from_slice(&chunk);
                }
                self.ofs = self.buf.len() as u32;
                if r.burst_complete {
                    self.burst_pending = false;
                }
                true
            }
            OP_RESET | OP_TERMINATE => true,
            _ => false,
        }
    }

    pub fn is_done(&self) -> bool {
        self.opened && self.size > 0 && self.buf.len() as u32 >= self.size
    }

    /// 超时：放掉在途的 burst，并清掉乱序缓冲（下次 pump 会从缺口重发）。
    pub fn on_timeout(&mut self, after: Duration) -> bool {
        if self.last_rx.elapsed() < after {
            return false;
        }
        self.burst_pending = false;
        self.ahead.clear();
        self.last_rx = Instant::now();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ack(
        session: u8,
        seq: u16,
        req_opcode: u8,
        offset: u32,
        body: &[u8],
        burst_complete: bool,
    ) -> MavMessage {
        let mut payload = [0u8; PACKET_LEN];
        payload[0..2].copy_from_slice(&seq.to_le_bytes());
        payload[2] = session;
        payload[3] = OP_ACK;
        payload[4] = (body.len() + 1) as u8;
        payload[5] = req_opcode;
        payload[6] = u8::from(burst_complete);
        payload[8..12].copy_from_slice(&offset.to_le_bytes());
        payload[12] = 0; // error = 0
        payload[13..13 + body.len()].copy_from_slice(body);
        MavMessage::FILE_TRANSFER_PROTOCOL(FILE_TRANSFER_PROTOCOL_DATA {
            target_network: 0,
            target_system: 1,
            target_component: 1,
            payload,
        })
    }

    #[test]
    fn open_reads_file_size() {
        let mut d = FtpDownload::new("/APM/LOGS/00000001.BIN".into(), (1, 1));
        let _ = d.open();
        let reply = ack(1, 1, OP_OPEN_RO, 0, &512u32.to_le_bytes(), false);
        assert!(d.on_reply(&reply));
        assert_eq!(d.size, 512);
        assert!(d.opened);
    }

    #[test]
    fn pump_issues_a_single_burst_request() {
        let mut d = FtpDownload::new("/x".into(), (1, 1));
        d.size = 100_000;
        d.opened = true;
        let msgs = d.pump();
        assert_eq!(msgs.len(), 1, "burst 模式下一次只发一个请求");
        let MavMessage::FILE_TRANSFER_PROTOCOL(ft) = &msgs[0] else {
            panic!("应当是 FILE_TRANSFER_PROTOCOL");
        };
        assert_eq!(ft.payload[3], OP_BURST_READ);
        // 请求长度是 BURST_SIZE
        assert_eq!(read_u16(&ft.payload[12..], 0), BURST_SIZE);
        // 在途时不再发第二个
        assert!(d.pump().is_empty(), "上一段没收完不该再发");
    }

    #[test]
    fn burst_stream_reassembles_and_marks_complete() {
        let mut d = FtpDownload::new("/x".into(), (1, 1));
        d.size = 6;
        d.opened = true;
        let _ = d.pump();
        assert!(d.on_reply(&ack(1, 1, OP_BURST_READ, 0, &[1, 2, 3], false)));
        assert_eq!(d.buf, vec![1, 2, 3]);
        // 还在 burst 里：不应该发新请求
        assert!(d.pump().is_empty());
        assert!(d.on_reply(&ack(1, 2, OP_BURST_READ, 3, &[4, 5, 6], true)));
        assert_eq!(d.buf, vec![1, 2, 3, 4, 5, 6]);
        assert!(d.is_done());
    }

    #[test]
    fn out_of_order_chunk_waits_for_gap() {
        let mut d = FtpDownload::new("/x".into(), (1, 1));
        d.size = 6;
        d.opened = true;
        let _ = d.pump();
        assert!(d.on_reply(&ack(1, 2, OP_BURST_READ, 3, &[4, 5, 6], true)));
        assert!(d.buf.is_empty(), "缺口没补上之前不能拼");
        assert!(d.on_reply(&ack(1, 1, OP_BURST_READ, 0, &[1, 2, 3], false)));
        assert_eq!(d.buf, vec![1, 2, 3, 4, 5, 6]);
    }

    #[test]
    fn error_code_does_not_corrupt_buffer() {
        let mut d = FtpDownload::new("/x".into(), (1, 1));
        d.size = 100;
        d.opened = true;
        let mut payload = [0u8; PACKET_LEN];
        payload[2] = 1;
        payload[3] = OP_ACK;
        payload[4] = 1;
        payload[5] = OP_BURST_READ;
        payload[12] = 9; // error = 9
        let msg = MavMessage::FILE_TRANSFER_PROTOCOL(FILE_TRANSFER_PROTOCOL_DATA {
            target_network: 0,
            target_system: 1,
            target_component: 1,
            payload,
        });
        assert!(d.on_reply(&msg));
        assert!(d.buf.is_empty());
    }
}

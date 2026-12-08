//! 机载日志下载：MAVLink 的 LOG_REQUEST_LIST / LOG_ENTRY / LOG_REQUEST_DATA / LOG_DATA。
//!
//! ## 为什么用这套协议而不是厂商私有通道
//!
//! ArduPilot 与 PX4 **都实现**这套 LOG_* 传输协议（PX4 的 .ulg 也是这么传下来的，
//! QGC 和 Mission Planner 都走它）。所以一份实现同时覆盖两个固件，而且下载到的
//! 字节与 MP/QGC 下载到的**逐字节一致**（不解压、不转换、不改名）。
//!
//! ## 一条下载的生命周期
//!
//! 1. LOG_REQUEST_LIST(0, 0xffff) -> 飞控逐条回 LOG_ENTRY（id/size/time_utc/num_logs）；
//!    收齐 num_logs 条或静默 2 秒就收工（超时要报"列表不完整"，不能假装完整）。
//! 2. 用户选一条 -> LOG_REQUEST_DATA(id, ofs, 90)，飞控回 LOG_DATA（最多 90 字节）；
//!    收到就请求下一段，**一次只允许一段在飞**。
//! 3. 同一段 400 ms 没回 -> 重发（最多 8 次），仍不回就报超时并放弃。
//! 4. 落盘扩展名由**首包魔数**决定（ULog / DataFlash），不靠飞控自报。
//!
//! ## 踩过的坑（写在这里比写在 commit 里有用）
//!
//! * LOG_DATA 的 count 是 u8（最多 90），LOG_REQUEST_DATA 的 count 是 u32。
//!   请求里写 255 时，固件是截到 90 还是照给 255，版本之间不一致。
//! * ofs 必须**连续**。重传会让同一条 LOG_DATA 来两次；直接 append 会让文件里
//!   出现重复字节，总长度对不上 size，解析时报"末尾截断"（一个假故障）。
//! * size 是飞控的估计值，可能差几字节。所以用 ofs >= size 结束，而不是等
//!   count == 0（两者谁先到取决于固件）。

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use mav_core::MavMessage;
use mav_core::mavlink::dialects::ardupilotmega::*;
use server::frames::{Frame, LogEntry};
use server::hub::Hub;
use server::log_remote::LogRemoteCmd;
use tracing::{debug, info, warn};

/// 一次请求/响应的载荷长度。LOG_DATA.data 是 [u8; 90]，所以 90 是硬上限。
const CHUNK: u32 = 90;
/// 列表阶段的静默超时：飞控这么久不回新条目就收工。
const LIST_TIMEOUT: Duration = Duration::from_secs(2);
/// 单段重传超时。400 ms 是 MP 的取值量级；再短会在低速数传上疯狂重传。
const CHUNK_TIMEOUT: Duration = Duration::from_millis(400);

/// 给 MAVFTP 的开门时间：到点还没 open 成功就回退 LOG_REQUEST_DATA。
/// 飞控不支持 MAVFTP（或被别的 GCS 占着会话）时不会回 ACK，只能靠超时。
const FTP_TRY: Duration = Duration::from_millis(1500);

/// MAVFTP 的空闲超时：这么久没收到任何回包就重发当前这一段。
/// 一个 burst 是 8 KB（≈34 个包），USB 上几十毫秒就能传完；
/// 但走 SiK 电台排队会到秒级（QGC 用的是 3 s），取 1.5 s 折中。
const FTP_IDLE: Duration = Duration::from_millis(1500);
/// 同一段最多重发几次。8 次 × 400 ms ≈ 3.2 秒，够一次丢包恢复。
const MAX_RETRY: u32 = 8;
/// 单份日志的体积上限（先收在内存里再落盘）。
const MAX_LOG_BYTES: u32 = 300 * 1024 * 1024;
/// 进度帧的最小间隔：每 90 字节发一帧会把 WS 打满。
const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);

/// 飞控报的一条日志。
#[derive(Debug, Clone, Copy)]
struct Entry {
    id: u16,
    size: u32,
    time_utc: u32,
    last: bool,
}

struct Listing {
    last_msg: Instant,
    got: Vec<Entry>,
    /// 飞控在 LOG_ENTRY 里报的总条数（num_logs）。None = 还一条都没收到。
    expected: Option<u16>,
}

struct Download {
    id: u16,
    size: u32,
    time_utc: u32,
    /// 下一段要请求的偏移，也等于已收到的字节数。
    ofs: u32,
    buf: Vec<u8>,
    retries: u32,
    last_req: Instant,
    last_progress: Instant,
}

/// 机载日志传输状态机。由链路任务独占持有（不需要锁）。
pub struct LogTransfer {
    out: tokio::sync::mpsc::Sender<MavMessage>,
    hub: Arc<Hub>,
    dir: PathBuf,
    sysid: u8,
    entries: Vec<Entry>,
    listing: Option<Listing>,
    download: Option<Download>,
    /// MAVFTP 下载。**优先于** LOG_REQUEST_DATA：同一条链路上快一个数量级。
    ftp: Option<crate::mavftp::FtpDownload>,
    /// 正在试 MAVFTP 的那条日志的元数据（回退时要用来建 legacy 状态）
    ftp_meta: Option<(u16, u32, u32)>,
    /// MAVFTP 的打开超时点：到点还没 open 成功就回退
    ftp_deadline: Option<Instant>,
    ftp_last_progress: Instant,
    /// 下载开始时刻（用来在结束时打印实测吞吐，现场判断快慢用）
    ftp_started: Instant,
}

impl LogTransfer {
    pub fn new(out: tokio::sync::mpsc::Sender<MavMessage>, hub: Arc<Hub>, dir: PathBuf) -> Self {
        Self {
            out,
            hub,
            dir,
            sysid: 1,
            entries: Vec::new(),
            listing: None,
            download: None,
            ftp: None,
            ftp_meta: None,
            ftp_deadline: None,
            ftp_last_progress: Instant::now(),
            ftp_started: Instant::now(),
        }
    }

    /// 从 HEARTBEAT 学目标 sysid（与 command_link 同一套约定）。
    pub fn set_sysid(&mut self, id: u8) {
        self.sysid = id;
    }

    /// 处理一条来自 server 的命令。
    pub async fn submit(&mut self, cmd: LogRemoteCmd) {
        match cmd {
            LogRemoteCmd::List => {
                if self.download.is_some() {
                    self.log_error("busy", "正在下载日志，先取消或等它下完");
                    return;
                }
                self.entries.clear();
                self.listing = Some(Listing {
                    last_msg: Instant::now(),
                    got: Vec::new(),
                    expected: None,
                });
                let req = LOG_REQUEST_LIST_DATA {
                    start: 0,
                    end: 0xffff,
                    target_system: self.sysid,
                    target_component: 0,
                };
                let _ = self.out.send(MavMessage::LOG_REQUEST_LIST(req)).await;
                info!("请求机载日志列表");
            }
            LogRemoteCmd::Download { id } => {
                if self.download.is_some() {
                    self.log_error("busy", "已经有一份日志在下载");
                    return;
                }
                let Some(e) = self.entries.iter().find(|x| x.id == id).copied() else {
                    self.log_error("not_found", "列表里没有这个编号：先点「列出机载日志」");
                    return;
                };
                if e.size == 0 {
                    self.log_error("not_found", "飞控报这条日志大小为 0，下不了");
                    return;
                }
                if e.size > MAX_LOG_BYTES {
                    self.log_error(
                        "not_supported",
                        "这条日志超过 300 MB，本机策略不允许一次收进内存",
                    );
                    return;
                }
                self.listing = None;
                // **先试 MAVFTP**：LOG_REQUEST_DATA 是「发 90 B 等 90 B」，
                // 吞吐 = 90 B / RTT；MAVFTP 每包 239 B 而且能预发一整窗请求，
                // 同一条 USB 桥接链路上实测快一个数量级。
                //
                // ArduPilot 的日志文件就是 /APM/LOGS/<id 补 8 位>.BIN，与 LOG_ENTRY.id 一一对应。
                // PX4 的日志编号与路径对不上，open 会超时，1.5 s 后自动回退老路 ——
                // 所以这里不需要先判断固件类型。
                let mut ftp = crate::mavftp::FtpDownload::new(
                    format!("/APM/LOGS/{id:08}.BIN"),
                    (self.sysid, 1),
                );
                let reset = ftp.reset();
                let open = ftp.open();
                self.ftp = Some(ftp);
                self.ftp_meta = Some((id, e.size, e.time_utc));
                self.ftp_deadline = Some(Instant::now() + FTP_TRY);
                self.ftp_last_progress = Instant::now();
                self.ftp_started = Instant::now();
                let _ = self.out.send(reset).await;
                let _ = self.out.send(open).await;
                self.emit_progress(id, 0, e.size, "starting", String::new(), String::new());
                info!(id, size = e.size, "开始下载机载日志（MAVFTP）");
            }
            LogRemoteCmd::Cancel => {
                // MAVFTP 也要收尾：不清的话飞控那边会留着会话，下次 open 直接失败
                if let Some(ftp) = self.ftp.as_mut() {
                    let end = ftp.terminate();
                    let _ = self.out.try_send(end);
                }
                if let Some((id, _, _)) = self.ftp_meta.take() {
                    self.ftp = None;
                    self.ftp_deadline = None;
                    self.emit_progress(id, 0, 0, "cancelled", String::new(), String::new());
                    return;
                }
                if let Some(d) = self.download.take() {
                    // 告诉飞控别再发了。不发也能停（不请求就没有数据），
                    // 但飞控端可能还排着一段，主动收尾更干净。
                    let end = LOG_REQUEST_END_DATA {
                        target_system: self.sysid,
                        target_component: 0,
                    };
                    let _ = self.out.send(MavMessage::LOG_REQUEST_END(end)).await;
                    info!(id = d.id, received = d.ofs, "已取消下载");
                    self.emit_progress(
                        d.id,
                        d.ofs,
                        d.size,
                        "cancelled",
                        String::new(),
                        String::new(),
                    );
                } else if self.listing.take().is_some() {
                    self.emit_progress(0, 0, 0, "cancelled", String::new(), String::new());
                }
            }
        }
    }

    /// 消费一条入站消息。返回 true 表示这条消息属于日志传输。
    pub async fn on_message(&mut self, msg: &MavMessage) -> bool {
        // MAVFTP 优先：它一包 239 B 而且预发整窗，比 LOG_DATA 那条路快得多
        if self.ftp.is_some() {
            let mut handled = false;
            let mut done = false;
            let mut out = Vec::new();
            if let Some(ftp) = self.ftp.as_mut() {
                if ftp.on_reply(msg) {
                    handled = true;
                    if ftp.is_done() {
                        done = true;
                    } else if ftp.opened {
                        out = ftp.pump();
                    }
                }
            }
            if handled {
                for m in out {
                    let _ = self.out.send(m).await;
                }
                if done {
                    self.finish_ftp();
                } else {
                    self.maybe_ftp_progress();
                }
                return true;
            }
        }
        match msg {
            MavMessage::LOG_ENTRY(d) => {
                let Some(l) = self.listing.as_mut() else {
                    return false;
                };
                l.last_msg = Instant::now();
                l.expected = Some(d.num_logs);
                let e = Entry {
                    id: d.id,
                    size: d.size,
                    time_utc: d.time_utc,
                    last: d.id == d.last_log_num,
                };
                match l.got.iter_mut().find(|x| x.id == e.id) {
                    Some(slot) => *slot = e,
                    None => l.got.push(e),
                }
                // 收齐了就不用等超时
                if l.expected == Some(l.got.len() as u16) {
                    self.finish_listing(true);
                }
                true
            }
            MavMessage::LOG_DATA(d) => {
                let Some(dl) = self.download.as_mut() else {
                    return false;
                };
                if d.id != dl.id {
                    return false;
                }
                let n = u32::from(d.count).min(CHUNK);
                // ---- 偏移必须连续 ----
                if d.ofs < dl.ofs {
                    // 重传导致的重复包：丢掉。append 会让文件里出现重复字节，
                    // 总长度对不上 size，解析时表现成"末尾截断"这种假故障。
                    debug!(ofs = d.ofs, expected = dl.ofs, "重复的 LOG_DATA，忽略");
                    return true;
                }
                if d.ofs > dl.ofs {
                    // 中间丢了：按飞控给的偏移对齐（比我们自己猜更可信），
                    // 并把多出来的缓冲截掉，避免文件里出现空洞。
                    warn!(
                        ofs = d.ofs,
                        expected = dl.ofs,
                        "LOG_DATA 偏移跳变，按飞控偏移对齐"
                    );
                    dl.buf.truncate(d.ofs as usize);
                    dl.ofs = d.ofs;
                }
                let remaining = dl.size.saturating_sub(dl.ofs);
                let take = n.min(remaining) as usize;
                let take = take.min(d.data.len());
                dl.buf.extend_from_slice(&d.data[..take]);
                dl.ofs += take as u32;
                dl.retries = 0;

                if dl.ofs >= dl.size || n == 0 {
                    self.finish_download();
                    return true;
                }
                self.maybe_progress();
                self.request_chunk().await;
                true
            }
            _ => false,
        }
    }

    /// 1 Hz 心跳式超时检查（链路的 sec tick 调用）。
    pub async fn tick(&mut self) {
        // ---- MAVFTP ----
        if let Some(ftp) = self.ftp.as_ref() {
            let opened = ftp.opened;
            let overdue = self.ftp_deadline.is_some_and(|d| Instant::now() >= d);
            if !opened && overdue {
                warn!("MAVFTP 打开超时（飞控不支持，或路径不对），回退 LOG_REQUEST_DATA");
                self.ftp = None;
                self.ftp_deadline = None;
                self.start_legacy().await;
                return;
            }
        }
        if self.ftp.is_some() {
            let mut out = Vec::new();
            if let Some(ftp) = self.ftp.as_mut()
                && ftp.on_timeout(FTP_IDLE)
            {
                out = ftp.pump();
            }
            for m in out {
                let _ = self.out.send(m).await;
            }
            return;
        }
        if let Some(l) = self.listing.as_ref()
            && l.last_msg.elapsed() >= LIST_TIMEOUT
        {
            let complete = l.expected == Some(l.got.len() as u16);
            self.finish_listing(complete);
            return;
        }
        let Some(dl) = self.download.as_ref() else {
            return;
        };
        if dl.last_req.elapsed() < CHUNK_TIMEOUT {
            return;
        }
        if dl.retries >= MAX_RETRY {
            let (id, ofs, size) = (dl.id, dl.ofs, dl.size);
            self.download = None;
            warn!(id, ofs, "机载日志下载超时");
            let end = LOG_REQUEST_END_DATA {
                target_system: self.sysid,
                target_component: 0,
            };
            let _ = self.out.send(MavMessage::LOG_REQUEST_END(end)).await;
            self.emit_progress(
                id,
                ofs,
                size,
                "error",
                String::new(),
                "飞控没有回数据（超时）".into(),
            );
            return;
        }
        if let Some(dl) = self.download.as_mut() {
            dl.retries += 1;
            let (id, ofs, n) = (dl.id, dl.ofs, (dl.size - dl.ofs).min(CHUNK));
            dl.last_req = Instant::now();
            debug!(id, ofs, retry = dl.retries, "重发 LOG_REQUEST_DATA");
            let req = LOG_REQUEST_DATA_DATA {
                ofs,
                count: n,
                id,
                target_system: self.sysid,
                target_component: 0,
            };
            let _ = self.out.send(MavMessage::LOG_REQUEST_DATA(req)).await;
        }
    }

    // ---- 内部 ----

    /// MAVFTP 走不通（飞控不认这个路径 / 不支持 FTP）时，回退到 LOG_REQUEST_DATA。
    async fn start_legacy(&mut self) {
        let Some((id, size, time_utc)) = self.ftp_meta.take() else {
            return;
        };
        self.download = Some(Download {
            id,
            size,
            time_utc,
            ofs: 0,
            buf: Vec::with_capacity(size as usize),
            retries: 0,
            last_req: Instant::now(),
            last_progress: Instant::now(),
        });
        self.emit_progress(id, 0, size, "starting", String::new(), String::new());
        self.request_chunk().await;
        info!(id, size, "回退到 LOG_REQUEST_DATA 下载");
    }

    fn maybe_ftp_progress(&mut self) {
        if self.ftp_last_progress.elapsed() < PROGRESS_INTERVAL {
            return;
        }
        self.ftp_last_progress = Instant::now();
        let Some((id, size, _)) = self.ftp_meta else {
            return;
        };
        let got = self.ftp.as_ref().map(|f| f.buf.len() as u32).unwrap_or(0);
        let total = self
            .ftp
            .as_ref()
            .map(|f| f.size)
            .filter(|s| *s > 0)
            .unwrap_or(size);
        self.emit_progress(id, got, total, "running", String::new(), String::new());
    }

    fn finish_ftp(&mut self) {
        // 先给飞控收尾。这里不能 await（在消息处理路径里），用 try_send。
        if let Some(ftp) = self.ftp.as_mut() {
            let end = ftp.terminate();
            let _ = self.out.try_send(end);
        }
        let Some(ftp) = self.ftp.take() else {
            return;
        };
        let Some((id, size_hint, time_utc)) = self.ftp_meta.take() else {
            return;
        };
        self.ftp_deadline = None;
        let size = if ftp.size > 0 { ftp.size } else { size_hint };
        // 实测吞吐：现场判断「是链路慢还是我们的策略慢」全靠这一行
        let secs = self.ftp_started.elapsed().as_secs_f64().max(0.001);
        let kbps = (ftp.buf.len() as f64 / 1024.0) / secs;
        eprintln!(
            "[gcsd] MAVFTP 下载完成：{} KB / {:.1} s = {:.1} KB/s",
            ftp.buf.len() / 1024,
            secs,
            kbps
        );
        let buf = ftp.buf;
        let ext = sniff_ext(&buf);
        let stamp = stamp_from_unix(if time_utc == 0 {
            unix_now()
        } else {
            u64::from(time_utc)
        });
        let name = format!("remote-{stamp}-{id}.{ext}");
        let path = self.dir.join(&name);
        match std::fs::write(&path, &buf) {
            Ok(()) => {
                info!(name = %name, bytes = buf.len(), "机载日志已落盘（MAVFTP）");
                self.emit_progress(id, buf.len() as u32, size, "done", name, String::new());
            }
            Err(e) => {
                warn!(error = %e, path = %path.display(), "机载日志写盘失败");
                self.emit_progress(
                    id,
                    buf.len() as u32,
                    size,
                    "error",
                    String::new(),
                    format!("写盘失败：{e}"),
                );
            }
        }
    }

    async fn request_chunk(&mut self) {
        let Some(dl) = self.download.as_mut() else {
            return;
        };
        let n = (dl.size - dl.ofs).min(CHUNK);
        dl.last_req = Instant::now();
        let req = LOG_REQUEST_DATA_DATA {
            ofs: dl.ofs,
            count: n,
            id: dl.id,
            target_system: self.sysid,
            target_component: 0,
        };
        let _ = self.out.send(MavMessage::LOG_REQUEST_DATA(req)).await;
    }

    fn maybe_progress(&mut self) {
        let Some(dl) = self.download.as_mut() else {
            return;
        };
        if dl.last_progress.elapsed() < PROGRESS_INTERVAL {
            return;
        }
        dl.last_progress = Instant::now();
        let (id, received, total) = (dl.id, dl.ofs, dl.size);
        self.emit_progress(id, received, total, "running", String::new(), String::new());
    }

    fn finish_listing(&mut self, complete: bool) {
        let Some(l) = self.listing.take() else {
            return;
        };
        let mut got = l.got;
        // 新的在前：用户想下的几乎总是最后那次飞行
        got.sort_by_key(|a| std::cmp::Reverse(a.id));
        self.entries = got.clone();
        let entries: Vec<LogEntry> = got
            .into_iter()
            .map(|e| LogEntry {
                id: e.id,
                size: e.size,
                time_utc: e.time_utc,
                last: e.last,
            })
            .collect();
        info!(n = entries.len(), complete, "机载日志列表");
        self.hub
            .broadcast_control(Frame::LogRemoteEntries { entries, complete }.to_text());
    }

    fn finish_download(&mut self) {
        let Some(dl) = self.download.take() else {
            return;
        };
        let ext = sniff_ext(&dl.buf);
        let stamp = stamp_from_unix(if dl.time_utc == 0 {
            unix_now()
        } else {
            u64::from(dl.time_utc)
        });
        let name = format!("remote-{stamp}-{}.{ext}", dl.id);
        let path = self.dir.join(&name);
        match std::fs::write(&path, &dl.buf) {
            Ok(()) => {
                info!(name = %name, bytes = dl.buf.len(), "机载日志已落盘");
                self.emit_progress(dl.id, dl.ofs, dl.size, "done", name, String::new());
            }
            Err(e) => {
                warn!(error = %e, path = %path.display(), "机载日志写盘失败");
                self.emit_progress(
                    dl.id,
                    dl.ofs,
                    dl.size,
                    "error",
                    String::new(),
                    format!("写盘失败：{e}"),
                );
            }
        }
    }

    fn emit_progress(
        &self,
        id: u16,
        received: u32,
        total: u32,
        state: &'static str,
        name: String,
        message: String,
    ) {
        self.hub.broadcast_control(
            Frame::LogDownloadProgress {
                id,
                received: u64::from(received),
                total: u64::from(total),
                state,
                name,
                message,
            }
            .to_text(),
        );
    }

    fn log_error(&self, code: &str, message: &str) {
        self.hub.broadcast_control(
            serde_json::json!({"type":"log.error","code":code,"message":message}).to_string(),
        );
    }
}

/// 用首包魔数判断扩展名。
///
/// 为什么不信飞控：LOG_ENTRY 里**没有**文件名或格式字段（只有 id/size/time_utc），
/// 而 PX4 与 ArduPilot 都可能挂在同一条链路上。魔数是唯一可靠来源。
fn sniff_ext(buf: &[u8]) -> &'static str {
    if buf.starts_with(b"ULog\x01\x12\x35") {
        "ulg"
    } else {
        // 0xA3 0x95 是 DataFlash 记录头；认不出也按 .bin 存 ——
        // 名不副实比丢掉文件好，用户至少还能拿 MP 打开看看。
        "bin"
    }
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// Unix 秒 -> YYYYMMDD-HHMMSS（UTC）。文件名要能排序、能人工读。
fn stamp_from_unix(secs: u64) -> String {
    let secs = secs as i64;
    let days = secs.div_euclid(86_400);
    let tod = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}{m:02}{d:02}-{:02}{:02}{:02}",
        tod / 3600,
        (tod % 3600) / 60,
        tod % 60
    )
}

/// 天数（1970-01-01 起）-> 公历年月日。Howard Hinnant 的 civil_from_days。
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mav_core::mavlink::dialects::ardupilotmega::LOG_DATA_DATA;

    fn transfer(dir: &str) -> (LogTransfer, tokio::sync::mpsc::Receiver<MavMessage>) {
        let hub = Hub::new(64);
        let (tx, rx) = tokio::sync::mpsc::channel::<MavMessage>(32);
        (LogTransfer::new(tx, hub, PathBuf::from(dir)), rx)
    }

    /// 测试用的临时落盘目录。
    ///
    /// **不能写 "."**：cargo test 的 cwd 是 crate 根目录，落盘的文件会真的留在
    /// crates/gcsd/ 里（第一次跑就留下一个 remote-*.bin，被 git status 抓出来）。
    fn scratch_dir() -> PathBuf {
        let d = std::env::temp_dir().join("rgcs-log-link-test");
        let _ = std::fs::create_dir_all(&d);
        d
    }

    fn log_data(id: u16, ofs: u32, n: u8) -> MavMessage {
        let mut data = [0u8; 90];
        for (i, b) in data.iter_mut().enumerate() {
            *b = (ofs as usize + i) as u8;
        }
        MavMessage::LOG_DATA(LOG_DATA_DATA {
            ofs,
            id,
            count: n,
            data,
        })
    }

    #[test]
    fn stamp_is_human_readable() {
        assert_eq!(stamp_from_unix(1_796_724_662), "20261208-101102");
        assert_eq!(stamp_from_unix(0), "19700101-000000");
    }

    #[test]
    fn civil_days_roundtrip_known_dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(20795), (2026, 12, 8));
        assert_eq!(civil_from_days(18_321), (2020, 2, 29));
    }

    #[test]
    fn extension_comes_from_magic() {
        assert_eq!(sniff_ext(b"ULog\x01\x12\x35rest"), "ulg");
        assert_eq!(sniff_ext(&[0xA3, 0x95, 0x80]), "bin");
        assert_eq!(sniff_ext(b"garbage"), "bin");
    }

    /// 没列过表就下：必须是「列表里没有这个编号」，而不是发一串注定失败的请求。
    #[tokio::test]
    async fn download_without_listing_is_rejected() {
        let (mut t, mut rx) = transfer(".");
        t.entries.clear();
        t.submit(LogRemoteCmd::Download { id: 3 }).await;
        assert!(rx.try_recv().is_err(), "不该发出任何 MAVLink 请求");
    }

    /// 没有下载时取消：不是错误（界面上的「取消」按钮任何时刻都能点）。
    #[tokio::test]
    async fn cancel_without_download_is_noop() {
        let (mut t, mut rx) = transfer(".");
        t.submit(LogRemoteCmd::Cancel).await;
        assert!(rx.try_recv().is_err(), "没有下载时不该发 LOG_REQUEST_END");
    }

    /// 下载过程中的分片请求：偏移必须连续推进，ofs 精确对应已收字节数。
    #[tokio::test]
    async fn chunks_advance_offset_and_ignore_duplicates() {
        let dir = scratch_dir();
        let (mut t, mut rx) = transfer(dir.to_str().expect("临时目录必须是 UTF-8"));
        t.entries = vec![Entry {
            id: 7,
            size: 200,
            time_utc: 0,
            last: true,
        }];
        t.submit(LogRemoteCmd::Download { id: 7 }).await;
        // 默认先试 MAVFTP（submit 会先发 reset + open 两条 FTP 帧），
        // 这两个用例验证的是**回退后**的 LOG_REQUEST_DATA 路径：
        // 先把那两条取掉，再丢掉 FTP 状态、显式走 legacy。
        let _ = rx.recv().await;
        let _ = rx.recv().await;
        t.ftp = None;
        t.ftp_deadline = None;
        t.start_legacy().await;

        // 第一条请求必须是 ofs=0，count 取 min(90, 剩余)
        let Some(MavMessage::LOG_REQUEST_DATA(req)) = rx.recv().await else {
            panic!("没有发出 LOG_REQUEST_DATA");
        };
        assert_eq!(req.ofs, 0);
        assert_eq!(req.count, 90);
        assert_eq!(req.id, 7);

        assert!(t.on_message(&log_data(7, 0, 90)).await);
        // 重传导致的重复片：必须被丢掉，否则文件里会出现重复字节
        assert!(t.on_message(&log_data(7, 0, 90)).await);
        assert_eq!(t.download.as_ref().unwrap().buf.len(), 90);

        let Some(MavMessage::LOG_REQUEST_DATA(req)) = rx.recv().await else {
            panic!("没有请求下一段");
        };
        assert_eq!(req.ofs, 90);
        assert_eq!(req.count, 90);

        assert!(t.on_message(&log_data(7, 180, 20)).await);
        assert!(t.download.is_none(), "收满 size 必须结束");
        // 收满就会落盘：清理掉，别在临时目录里留垃圾
        for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let _ = std::fs::remove_file(e.path());
        }
    }

    /// 飞控报的偏移跳变（中间丢了）：按飞控的偏移对齐，不留空洞。
    #[tokio::test]
    async fn offset_jump_resyncs_to_vehicle() {
        let (mut t, mut rx) = transfer(".");
        t.entries = vec![Entry {
            id: 1,
            size: 400,
            time_utc: 0,
            last: false,
        }];
        t.submit(LogRemoteCmd::Download { id: 1 }).await;
        t.ftp = None;
        t.ftp_deadline = None;
        t.start_legacy().await;
        let _ = rx.recv().await;

        // 请求 ofs=0 的那一段丢了，飞控直接回了 ofs=90 的下一段
        assert!(t.on_message(&log_data(1, 90, 90)).await);
        let dl = t.download.as_ref().unwrap();
        assert_eq!(dl.ofs, 180);
        assert_eq!(dl.buf.len(), 90, "跳变处不能留下 90 字节的洞");
    }
}

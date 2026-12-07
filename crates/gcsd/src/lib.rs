//! rgcs 后端**可嵌入**入口。
//!
//! **为什么要有 lib 目标**：桌面端的原生壳可以 spawn 一个 `gcsd` 进程（sidecar），
//! 但 Android 不允许 exec 随包二进制 —— 移动端必须把后端编成库、在 UI 进程里跑。
//! 所以真正的入口是这里的 [`run`]，`main.rs` 只是 CLI 的薄壳。
//!
//! 启动仍然会 `tokio::spawn` 出链路/推送等任务，但 [`run`] 自己不返回：
//! 它 await 到 `axum::serve` 结束（也就是进程被要求退出）。

//! gcsd —— rgcs 后端守护进程。
//!
//! 职责（只有这些）：
//! 1. 用 `transport` 打开链路（TCP / UDP / 串口 / 回放 / 合成）
//! 2. 用 `mav-core` 跑 MAVLink 会话（心跳 1 Hz、v1+v2 双栈）
//! 3. 把消息喂给 `telemetry` 聚合，再交给 `server` 推给浏览器
//! 4. 断线重连

pub mod command_link;
pub mod mission_link;
pub mod param_write;
pub mod params_link;
pub mod replay;
pub mod synth;
pub mod tlog_rec;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use mav_core::MavMessage;
use server::ServerConfig;
use server::hub::Hub;
use tracing::{error, info, warn};
use tracing_subscriber::EnvFilter;

/// 启动参数（与 CLI 一一对应）。
///
/// 做成独立结构体而不是直接复用 clap 的 `Args`：
/// 库的调用方（桌面壳 / Android）不该依赖一个终端解析器的类型。
#[derive(Debug, Clone)]
pub struct RunConfig {
    pub source: String,
    pub synth: bool,
    pub listen: SocketAddr,
    pub web: PathBuf,
    pub token: Option<String>,
    pub push_hz: f32,
    pub reconnect_delay: f64,
    pub log_dir: Option<PathBuf>,
    pub record_tlog: Option<PathBuf>,
    pub record: Option<PathBuf>,
    pub foxglove_listen: Option<SocketAddr>,
    pub no_params: bool,
    pub pdef: PathBuf,
}

/// 初始化日志（只在第一次调用时生效；嵌入方可以先自己初始化）。
pub fn init_tracing() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| {
            EnvFilter::new("gcsd=info,server=info,mav_core=info,transport=info")
        }))
        .with_target(false)
        .try_init();
}

/// 启动后端。**不返回**，除非 serve 结束或出错。
pub async fn run(args: RunConfig) -> anyhow::Result<()> {
    // **最先 bind**：端口被占用时不要让后面的 pdef 加载 / 录制 / 链路任务白跑，
    // 更不能先打一堆 INFO 再失败——那会让用户以为已经启动成功了（实测过）。
    let listener = tokio::net::TcpListener::bind(args.listen)
        .await
        .map_err(|e| {
            tracing::error!(
                addr = %args.listen,
                error = %e,
                "无法监听 {0}：端口可能已被占用。换一个 --listen，或先关掉占用它的进程",
                args.listen
            );
            anyhow::anyhow!("监听 {0} 失败：{e}", args.listen)
        })?;

    let hub = Hub::new(4096);

    // ---- 参数通道（阶段 1）----
    // 元数据索引只建一次（release 约 25 ms / 5855 条），然后 clone 给链路任务与 server。
    let params = if args.no_params {
        info!("参数通道已关闭（--no-params）");
        None
    } else {
        match params::load_pdef_file(&args.pdef) {
            Ok(idx) => {
                let handle = params::ParamsHandle::new(Arc::new(idx));
                info!(
                    pdef = %args.pdef.display(),
                    meta = handle.meta_len(),
                    "参数通道已就绪（WS 帧：params.list / params.search，写参数阶段 1 一律 forbidden）"
                );
                Some(handle)
            }
            Err(e) => {
                // 默认路径是相对的（data/apm.pdef.xml），依赖进程 cwd。
                // 部署时常常不在项目根目录启动，所以要直接告诉用户怎么修，
                // 而不是只丢一条 "No such file or directory"。
                warn!(
                    error = %e,
                    pdef = %args.pdef.display(),
                    "参数元数据加载失败，参数通道关闭（遥测不受影响）。                     若不在项目根目录启动，请用 --pdef 指定路径（或 cd 到项目根）"
                );
                None
            }
        }
    };

    // ---- 录制 / Foxglove 实时数据源（可选）----
    // 必须在链路任务之前建好：链路一起来就会广播 status 控制帧，
    // 录制方要能收到第一条 "connecting"。
    let recorder = start_recorder(&args, hub.clone()).await?;

    // ---- tlog 录制（地面站视角的原始帧，给 logparse::tlog 一个真实样本来源）----
    let tlog: Option<Arc<tlog_rec::TlogRecorder>> = match &args.record_tlog {
        Some(p) => match tlog_rec::TlogRecorder::create(p).await {
            Ok(r) => {
                info!(path = %p.display(), "tlog 录制已开启");
                Some(Arc::new(r))
            }
            Err(e) => {
                warn!(error = %e, "tlog 录制打不开，跳过");
                None
            }
        },
        None => None,
    };

    // ---- 链路任务 ----
    if args.synth {
        let hub = hub.clone();
        tokio::spawn(async move { synth::run(hub).await });
    } else if let Some(path) = args.source.strip_prefix("mcap:") {
        // 回放：数据源换了，但推给前端的帧格式与 live 完全一样（docs/STUDIO.md §3）。
        // 前端不知道自己在看回放 —— 这就是"录 → 回放"闭环成立的原因。
        let clip = replay::load(std::path::Path::new(path))?;
        let duration_s = clip.duration.as_secs_f64();
        let frames = clip.frames.len();
        let ctl =
            server::replay_ctl::ReplayCtl::new(clip.duration.as_nanos() as u64, clip.frames.len());
        hub.set_replay(ctl.clone());
        hub.broadcast_control(
            serde_json::json!({
                "type": "replay.info",
                "source": path,
                "duration_s": duration_s,
                "frames": frames,
            })
            .to_string(),
        );
        hub.broadcast_control(
            serde_json::json!({"type":"status","link":"connected","endpoint":format!("mcap:{path}")})
                .to_string(),
        );
        let hub = hub.clone();
        let ctl2 = ctl.clone();
        tokio::spawn(async move { replay::run(clip, hub, ctl2).await });
    } else {
        let mut ep = transport::Endpoint::from_str(&args.source)?;
        info!(endpoint = %ep, "链路端点");
        let hub = hub.clone();
        let params = params.clone();
        let delay = Duration::from_secs_f64(args.reconnect_delay.max(0.2));
        // 运行期切换数据源：WS 的 link.connect -> Hub::switch_link -> 这里收到新 source。
        let (link_tx, mut link_rx) = tokio::sync::mpsc::channel::<String>(4);
        hub.set_link_sender(link_tx);
        tokio::spawn(async move {
            loop {
                hub.broadcast_control(
                    serde_json::json!({"type":"status","link":"connecting","endpoint":ep.to_string()})
                        .to_string(),
                );
                // 有切换请求就先处理：换端点、跳过一次 sleep，立刻重连新源。
                // 有排队中的切换请求就先消化掉（比如切换时端点是坏的）
                let mut pending: Option<String> = link_rx.try_recv().ok();
                while let Some(src) = pending {
                    match src.parse::<transport::Endpoint>() {
                        Ok(next) => {
                            info!(from = %ep, to = %next, "切换数据源");
                            ep = next;
                            hub.broadcast_control(
                                serde_json::json!({"type":"status","link":"connecting",
                                 "endpoint":ep.to_string(),"switched":true})
                                .to_string(),
                            );
                        }
                        Err(e) => {
                            warn!(error = %e, source = %src, "切换失败：端点解析不了");
                            hub.broadcast_control(
                                serde_json::json!({"type":"link.error","code":"bad_endpoint",
                                 "message":format!("端点无法解析：{e}")})
                                .to_string(),
                            );
                        }
                    }
                    pending = link_rx.try_recv().ok();
                }
                match transport::open(&ep).await {
                    Ok(io) => {
                        info!("链路已建立");
                        hub.broadcast_control(
                            serde_json::json!({"type":"status","link":"connected","endpoint":ep.to_string()})
                                .to_string(),
                        );
                        // 会话停止时 rx 会关闭，循环自然退出
                        match pump(io, hub.clone(), params.clone(), tlog.clone(), &mut link_rx)
                            .await
                        {
                            Ok(Some(next)) => {
                                // 用户要求切换：解析新端点后立刻重连，不走退避 sleep
                                match next.parse::<transport::Endpoint>() {
                                    Ok(ep2) => {
                                        info!(from = %ep, to = %ep2, "切换数据源");
                                        ep = ep2;
                                        hub.broadcast_control(
                                            serde_json::json!({"type":"status","link":"connecting",
                                             "endpoint":ep.to_string(),"switched":true})
                                            .to_string(),
                                        );
                                    }
                                    Err(e) => {
                                        warn!(error = %e, source = %next, "切换失败：端点解析不了");
                                        hub.broadcast_control(
                                            serde_json::json!({"type":"link.error","code":"bad_endpoint",
                                             "message":format!("端点无法解析：{e}")}).to_string(),
                                        );
                                    }
                                }
                                continue;
                            }
                            Ok(None) => {}
                            Err(e) => warn!(error = %e, "链路中断"),
                        }
                        hub.broadcast_control(
                            serde_json::json!({"type":"status","link":"disconnected","endpoint":ep.to_string()})
                                .to_string(),
                        );
                    }
                    Err(e) => {
                        warn!(error = %e, "连接失败，{}s 后重试", delay.as_secs_f32());
                    }
                }
                tokio::time::sleep(delay).await;
            }
        });
    }

    // ---- HTTP/WS ----
    let shutdown_notify = Arc::new(tokio::sync::Notify::new());
    let cfg = ServerConfig {
        listen: args.listen,
        token: args.token.clone(),
        web_dir: Some(args.web.clone()),
        push_hz: args.push_hz,
        // 日志分析目录：默认 data/logs（相对 cwd）。可用 --log-dir 覆盖。
        log_dir: args.log_dir.clone(),
        params: params.clone(),
        // POST /shutdown 的通知：原生壳退出前用它请我们收尾，
        // 而不是直接 kill（那会丢掉正在写的 mcap/tlog 最后一段）
        shutdown: Some(shutdown_notify.clone()),
    };
    if let Some(t) = &args.token {
        info!("已启用 token 鉴权（长度 {}）", t.len());
    }
    // Ctrl+C 必须先把录制收尾：McapWriter 的 finish 才会写 footer，
    // 少了它文件是坏的（Foxglove 打不开）。
    if let Some(rec) = recorder {
        let notify = shutdown_notify.clone();
        tokio::spawn(async move {
            // 三种收尾来源任一即可：Ctrl+C / Ctrl+Break / POST /shutdown
            tokio::select! {
                _ = wait_shutdown_signal() => {}
                _ = notify.notified() => info!("收到 POST /shutdown，开始收尾"),
            }
            {
                info!("收到中断信号，正在收尾录制文件…");
                match rec.finish() {
                    Ok(s) => info!(
                        written = s.written,
                        dropped = s.dropped,
                        bytes = s.file_bytes,
                        clamped = s.clamped_timestamps,
                        "录制已收尾"
                    ),
                    Err(e) => error!(error = %e, "录制收尾失败"),
                }
            }
            std::process::exit(0);
        });
    }

    server::serve_on(cfg, hub, listener).await?;
    Ok(())
}

/// 等到"要退出了"信号。
///
/// Windows 上 `tokio::signal::ctrl_c()` 只监听 CTRL_C_EVENT，
/// 而终端里 Ctrl+Break（以及不少自动化脚本）发的是 CTRL_BREAK_EVENT。
async fn wait_shutdown_signal() {
    #[cfg(windows)]
    {
        match tokio::signal::windows::ctrl_break() {
            Ok(mut brk) => {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = brk.recv() => {}
                }
            }
            Err(e) => {
                warn!(error = %e, "注册 Ctrl+Break 处理器失败，只监听 Ctrl+C");
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

/// 建 recorder，挂上 10 Hz 采样任务与链路状态转发任务。
///
/// 采样率 10 Hz 是**调用方的决定**，recorder 本身不内建频率：
/// * MCAP 是拿来回放/画曲线的，10 Hz 足以还原所有飞行曲线形态；
/// * 比 server 的 20 Hz 推送低一档，消息数与体积直接减半；
/// * 想更细就调这里，recorder 的接口（给一条写一条）不用变。
async fn start_recorder(
    args: &RunConfig,
    hub: Arc<Hub>,
) -> anyhow::Result<Option<recorder::Recorder>> {
    let want_ws = args.foxglove_listen.is_some();
    if args.record.is_none() && !want_ws {
        return Ok(None);
    }

    let cfg = match &args.record {
        Some(path) => recorder::RecorderConfig::new(path.clone()),
        // 只做实时可视化，不落盘
        None => recorder::RecorderConfig::live_only(),
    }
    .with_source(if args.synth {
        "synth".to_string()
    } else {
        args.source.clone()
    });

    let rec = recorder::Recorder::create(cfg)?;
    if let Some(path) = rec.path() {
        info!(path = %path.display(), "MCAP 录制已开启（10 Hz 全量快照）");
    }

    // Foxglove Studio 实时数据源
    if let Some(addr) = args.foxglove_listen {
        let port = rec
            .start_websocket(&addr.ip().to_string(), addr.port())
            .await?;
        info!(
            "Foxglove 实时数据源: ws://{}:{}/（Studio 里加 Foxglove WebSocket 连接）",
            addr.ip(),
            port
        );
    }

    // 遥测：10 Hz 全量快照
    {
        let handle = rec.handle();
        let hub = hub.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_millis(100));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticker.tick().await;
                let now = recorder::now_unix_ns();
                // 编码发生在 hub 锁内，所以采样率必须低（10 Hz × 60 字段 ≈ 微秒级）。
                // 想提高采样率就改成先在锁内拷出 (id, value)，再在锁外编码。
                hub.set_fields(|st| {
                    handle.record_aggregator(now, st);
                })
                .await;
            }
        });
    }

    // 链路状态：直接吃 server 的控制帧广播，不改动既有状态机逻辑
    {
        let handle = rec.handle();
        let mut ctl = hub.subscribe_control();
        tokio::spawn(async move {
            loop {
                match ctl.recv().await {
                    Ok(json) => {
                        handle.record_control(recorder::now_unix_ns(), &json);
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        });
    }

    Ok(Some(rec))
}

/// 把任务状态机要发的消息转成 MAVLink 并发出去。
///
/// target 用 1 / 0：飞控 sysid 从心跳学到之前，1 是 ArduPilot 的默认值；
/// component 0 = 所有组件（MISSION_* 都是广播友好的）。
fn send_mission_tx(
    session: &mav_core::MavSession,
    hub: &Arc<Hub>,
    tx: &mission::transfer::MissionTx,
    // 下载进度条的分母（MISSION_COUNT 报的条数）。上传时传 0 即可。
    total: u16,
) {
    let msg = mission_link::to_mavlink(tx, 1, 0);
    // 诊断用：把要发的东西打出来，否则"上传成功但坐标变 0"这种问题无从定位
    match &msg {
        mav_core::MavMessage::MISSION_ITEM_INT(d) => tracing::info!(
            seq = d.seq, x = d.x, y = d.y, z = d.z, cmd = ?d.command, frame = ?d.frame,
            "tx MISSION_ITEM_INT"
        ),
        mav_core::MavMessage::MISSION_COUNT(d) => {
            tracing::info!(count = d.count, "tx MISSION_COUNT")
        }
        mav_core::MavMessage::MISSION_REQUEST_INT(d) => {
            tracing::debug!(seq = d.seq, "tx MISSION_REQUEST_INT")
        }
        _ => {}
    }
    let sender = session.sender();
    let hub = hub.clone();
    let _ = sender.try_send(msg);
    // 顺手把进度推给 UI（下载时按已收到条数）
    if let mission::transfer::MissionTx::RequestItem { seq } = tx {
        let frame = serde_json::json!({
            "type":"mission.progress","dir":"download","received":seq,"total":total,"stage":"running"
        });
        hub.broadcast_control(frame.to_string());
    }
}

/// 广播完整任务列表（下载完成或 mission.current 的答复）。
fn broadcast_mission_items(hub: &Arc<Hub>, m: &mission::Mission) {
    let items: Vec<serde_json::Value> = m
        .items
        .iter()
        .map(|w| {
            serde_json::json!({
                "seq": w.seq,
                "command": w.command,
                "frame": w.frame,
                "lat": w.lat,
                "lon": w.lon,
                "alt": w.alt,
                "param1": w.param1,
                "param2": w.param2,
                "param3": w.param3,
                "param4": w.param4,
                "current": w.current,
                "autocontinue": w.autocontinue,
            })
        })
        .collect();
    hub.broadcast_control(
        serde_json::json!({
            "type":"mission.items",
            "items": items,
        })
        .to_string(),
    );
    hub.broadcast_control(
        serde_json::json!({
            "type":"mission.progress","dir":"download",
            "received": m.items.len(),"total": m.items.len(),"stage":"done"
        })
        .to_string(),
    );
}

/// 把一条链路上的消息泵进 hub，直到链路失效。
///
/// 链路失效的判定有两种：
/// * `broadcast` 关闭 —— 会话任务全部退出
/// * **5 秒没有心跳** —— 读任务死了但发送端还活着（TCP 半开、USB 拔出）
// MISSION_REQUEST 已被 MAVLink 标为 deprecated（2020-06，推荐 MISSION_REQUEST_INT），
// 但老固件仍会发它，我们必须识别 —— 所以整个函数允许 deprecated。
#[allow(deprecated)]
async fn pump(
    io: Box<dyn transport::Duplex>,
    hub: Arc<Hub>,
    params_handle: Option<params::ParamsHandle>,
    tlog: Option<Arc<tlog_rec::TlogRecorder>>,
    // 运行期切换数据源：收到新 source 就返回给它，由外层循环重建链路。
    link_rx: &mut tokio::sync::mpsc::Receiver<String>,
) -> anyhow::Result<Option<String>> {
    let (rd, wr) = tokio::io::split(io);
    let session = mav_core::MavSession::start(rd, wr, mav_core::SessionConfig::default());
    let counters = session.counters();
    let mut rx = session.subscribe();
    let mut sec = tokio::time::interval(Duration::from_secs(1));
    sec.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    // ---- 参数状态机（每条链路一份；重连即重置，值由 handle 保留到新链路覆盖）----
    //
    // ParamService 有状态（在途请求、重传计数、超时），所以它活在这里而不是 server 里；
    // server 只拿到 ParamsHandle 的只读快照。
    let mut param_svc = params_handle
        .as_ref()
        .map(|h| params::ParamService::new(h.snapshot_meta()));

    // 新链路：参数进度状态必须复位。
    // 链路断开时参数服务会从 Listing 转成 Retrying，这个状态被 handle 记住；
    // 重连后 fetching() 读的是旧缓存，自动拉取会误判成"已经在拉了"而跳过，
    // 表现为**重连后不重新拉参数**、界面停在上一次的旧值。实测过（见 handle.rs）。
    if let Some(h) = params_handle.as_ref() {
        h.reset_for_new_link();
        tracing::debug!(stage = ?h.progress().stage, "参数状态已复位");
    }

    // ---- 通用命令（proto/command.md）----
    let (ctx, crx) = tokio::sync::mpsc::channel::<server::command_cmd::CommandCmd>(4);
    hub.set_command(ctx);
    let commander = command_link::CommandSender::new(session.sender(), hub.clone());
    let mut command_rx: Option<tokio::sync::mpsc::Receiver<server::command_cmd::CommandCmd>> =
        Some(crx);

    // ---- 手动控制（虚拟摇杆）----
    // 与命令队列分开：手动控制是**高频无回执**的流，塞进命令队列会把队列打满。
    // 容量 2 就够了：满了丢当前帧，50 ms 后下一帧就到——积压反而让摇杆有延迟。
    let (mtx_manual, mrx_manual) = tokio::sync::mpsc::channel::<server::manual_cmd::ManualInput>(2);
    hub.set_manual(mtx_manual);
    let mut manual_rx: Option<tokio::sync::mpsc::Receiver<server::manual_cmd::ManualInput>> =
        Some(mrx_manual);
    let manual_sender = session.sender();

    // ---- 任务下载（阶段 3）----
    // 命令来自 server（mission.download / mission.current），状态机在 mission crate。
    let (mtx, mrx) = tokio::sync::mpsc::channel::<server::mission_cmd::MissionCmd>(4);
    hub.set_mission(mtx);
    tracing::info!("任务命令通道已就绪（mission.download / mission.current）");
    let mut mission_rx: Option<tokio::sync::mpsc::Receiver<server::mission_cmd::MissionCmd>> =
        Some(mrx);
    let mut downloader: Option<mission::transfer::Downloader> = None;
    let mut uploader: Option<mission::transfer::Uploader> = None;
    let mut mission_cached: mission::Mission = mission::Mission::new();

    // ---- 参数写入（阶段 2）----
    // 写入必须由持有会话的一方做（要发 PARAM_SET 并等 PARAM_VALUE），所以队列在这里建，
    // 把**发送端**注册到 hub 供 server 投递。链路断开后这个 sender 会变成 Closed，
    // server 就会回 not_writable —— 不需要额外清理。
    let mut writer: Option<std::sync::Arc<param_write::ParamWriter>> = None;
    let mut write_rx: Option<tokio::sync::mpsc::Receiver<server::param_write::WriteCmd>> = None;
    if params_handle.is_some() {
        let (wtx, wrx) = tokio::sync::mpsc::channel(8);
        hub.set_param_writer(wtx);
        writer = Some(param_write::ParamWriter::new(session.sender(), hub.clone()));
        write_rx = Some(wrx);
    }
    let mut param_tick = tokio::time::interval(Duration::from_millis(200));
    param_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    param_tick.tick().await; // 吃掉 tokio interval 的立即首次 tick
    // 建链后先等 1 秒（5 × 200 ms）再拉参数：别和飞控刚连上时的数据流协商抢带宽
    let mut autofetch_ticks: u32 = 5;
    // 本次拉取的起始时刻（用于"全量拉取耗时"日志）
    let mut fetch_started: Option<std::time::Instant> = None;
    let mut last_stage = params::ParamStage::Idle;
    // 任务传输的"上次有动静"时刻。Downloader/Uploader 都有 on_timeout()（重传/放弃），
    // 但**从来没人调用它** —— 丢一个包就会永久卡住，之后所有任务操作都返回 busy。
    // 这里用 sec tick（1s）做心跳：3 秒没有任何任务消息就调一次 on_timeout。
    let mut mission_idle = std::time::Instant::now();
    // tokio 的 interval 第一次 tick 立即就绪。此时还没收到任何消息，
    // counters 里 last_heartbeat 是 None（age = INFINITY），会在建链瞬间
    // 误判"5 秒无心跳"并立刻断链。先把这个立即 tick 吃掉。
    sec.tick().await;
    let established = std::time::Instant::now();

    loop {
        tokio::select! {
            frame = rx.recv() => {
                match frame {
                    Ok(f) => {
                        hub.update(&f.msg).await;
                        // Raw Messages 面板（proto/raw.md）：没人订阅时这一步直接返回，
                        // 不序列化、不付代价。
                        hub.publish_raw(&f.header, &f.msg);
                        // tlog：记录**收到的**每一帧（地面站视角）
                        if let Some(t) = tlog.as_ref() {
                            let _ = t.write(f.version, &f.header, &f.msg).await;
                        }
                        // ---- 命令回执（proto/command.md）----
                        if let mav_core::MavMessage::COMMAND_ACK(d) = &f.msg {
                            commander.on_ack(d.command as u16, d.result as u8).await;
                        }
                        // ---- 任务消息（阶段 3）：上传优先，因为只有上传时飞控才会 Request ----
                        if matches!(
                            &f.msg,
                            mav_core::MavMessage::MISSION_COUNT(_)
                                | mav_core::MavMessage::MISSION_ITEM_INT(_)
                                | mav_core::MavMessage::MISSION_REQUEST(_)
                                | mav_core::MavMessage::MISSION_REQUEST_INT(_)
                                | mav_core::MavMessage::MISSION_ACK(_)
                        ) {
                            mission_idle = std::time::Instant::now();
                        }
                        if let (Some(u), Some(m)) =
                            (uploader.as_mut(), mission_link::from_mavlink(&f.msg))
                        {
                            match u.on_message(m) {
                                Ok(Some(tx)) => send_mission_tx(&session, &hub, &tx, 0),
                                Ok(None) => {
                                    // 用**本次上传**的条数，不是下载缓存 —— 后者在上传时是 0/旧值，
                                    // 会让界面显示"上传完成 0 条"（实测踩到过）。
                                    let n = u.effective_len();
                                    tracing::debug!(n, "任务上传完成，广播 done");
                                    hub.broadcast_control(
                                        serde_json::json!({"type":"mission.progress","dir":"upload",
                                         "received":n,"total":n,
                                         "stage":"done"}).to_string());
                                    uploader = None;
                                }
                                Err(e) => {
                                    warn!(error = %e, "任务上传失败");
                                    hub.broadcast_control(
                                        serde_json::json!({"type":"mission.error","code":"rejected",
                                         "message":e}).to_string());
                                    uploader = None;
                                }
                            }
                        } else if let (Some(d), Some(m)) =
                            (downloader.as_mut(), mission_link::from_mavlink(&f.msg))
                        {
                            match d.on_message(m) {
                                Ok(Some(tx)) => {
                                    // 下载进度条的分母来自 MISSION_COUNT（downloader 记着的 total），
                                    // 不能像原来那样硬编码 0 —— 那会让 UI 显示 "8/0"。
                                    let (_, total) = d.progress();
                                    send_mission_tx(&session, &hub, &tx, total)
                                }
                                Ok(None) => {
                                    // 下载完成（或空任务）
                                    mission_cached =
                                        mission::Mission { items: d.items().to_vec() };
                                    broadcast_mission_items(&hub, &mission_cached);
                                    downloader = None;
                                }
                                Err(e) => {
                                    warn!(error = %e, "任务下载失败");
                                    hub.broadcast_control(
                                        serde_json::json!({"type":"mission.error","code":"rejected",
                                         "message":e}).to_string());
                                    downloader = None;
                                }
                            }
                        }
                        // 记住飞控 sysid：PARAM_SET 必须发给它（收到心跳才知道对面是谁）
                        if let (Some(w), MavMessage::HEARTBEAT(_)) = (writer.as_ref(), &f.msg) {
                            w.set_sysid(f.header.system_id as u8);
                            commander.set_sysid(f.header.system_id as u8);
                        }
                        // 参数：喂状态机 + 更新给 server 的快照
                        if let (Some(svc), Some(handle), MavMessage::PARAM_VALUE(d)) =
                            (param_svc.as_mut(), params_handle.as_ref(), &f.msg)
                        {
                            let incoming = params_link::incoming_from_value(d);
                            svc.on_param_value(incoming.clone());
                            // 写入回执：名字匹配 pending 才算（飞控会周期性重发全部参数）
                            if let Some(w) = writer.as_ref() {
                                w.on_value(&incoming.name, incoming.value).await;
                            }
                            handle.publish(incoming);
                            handle.set_progress(progress_of(svc, handle.progress().total));
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        warn!(skipped = n, "聚合跟不上，丢弃旧帧");
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            // ---- 手动控制（虚拟摇杆）----
            // **不 await 回执**：MANUAL_CONTROL 是流式输入，飞控不回 ACK。
            // 发不出去就丢（sender.try_send 失败返回 false，这里不处理——
            // 下一帧 50 ms 后就来，记一条日志反而会刷屏）。
            input = async { manual_rx.as_mut().expect("checked").recv().await }, if manual_rx.is_some() => {
                let Some(input) = input else { continue };
                let _ = manual_sender.try_send(mav_core::MavMessage::MANUAL_CONTROL(
                    mav_core::mavlink::dialects::ardupilotmega::MANUAL_CONTROL_DATA {
                        target: 1,
                        x: input.x as i16,
                        y: input.y as i16,
                        z: input.z as i16,
                        r: input.r as i16,
                        buttons: 0,
                    },
                ));
            }
            // ---- 通用命令（proto/command.md）----
            cmd = async { command_rx.as_mut().expect("checked").recv().await }, if command_rx.is_some() => {
                let Some(cmd) = cmd else { continue };
                commander.submit(cmd.id, cmd.command, cmd.params).await;
            }
            // ---- 任务命令（阶段 3）----
            cmd = async { mission_rx.as_mut().expect("checked").recv().await }, if mission_rx.is_some() => {
                let Some(cmd) = cmd else { continue };
                match cmd {
                    server::mission_cmd::MissionCmd::Upload(items) => {
                        // 下载与上传互斥：同一时刻只允许一个任务传输（proto/mission.md §7）
                        if downloader.is_some() || uploader.is_some() {
                            hub.broadcast_control(
                                serde_json::json!({"type":"mission.error","code":"busy",
                                 "message":"已有任务传输在进行"}).to_string());
                        } else {
                            let mut u = mission::transfer::Uploader::with_items(items);
                            let tx = u.start();
                            send_mission_tx(&session, &hub, &tx, 0);
                            uploader = Some(u);
                            hub.broadcast_control(
                                serde_json::json!({"type":"mission.progress","dir":"upload",
                                 "received":0,"total":0,"stage":"running"}).to_string());
                        }
                    }
                    server::mission_cmd::MissionCmd::Download => {
                        tracing::debug!(
                            up = uploader.is_some(),
                            down = downloader.is_some(),
                            "收到 mission.download"
                        );
                        if downloader.is_some() || uploader.is_some() {
                            hub.broadcast_control(
                                serde_json::json!({"type":"mission.error","code":"busy",
                                 "message":"已有任务传输在进行"}).to_string());
                        } else {
                            let mut d = mission::transfer::Downloader::new();
                            let tx = d.start();
                            send_mission_tx(&session, &hub, &tx, 0);
                            downloader = Some(d);
                            hub.broadcast_control(
                                serde_json::json!({"type":"mission.progress","dir":"download",
                                 "received":0,"total":0,"stage":"running"}).to_string());
                        }
                    }
                    server::mission_cmd::MissionCmd::Current => {
                        broadcast_mission_items(&hub, &mission_cached);
                    }
                }
            }
            // ---- 参数写入请求（阶段 2，串行）----
            cmd = async { write_rx.as_mut().expect("checked").recv().await }, if write_rx.is_some() => {
                let Some(cmd) = cmd else { continue };
                if let (Some(w), Some(handle)) = (writer.as_ref(), params_handle.as_ref()) {
                    w.submit(&handle.snapshot_meta(), cmd.id, cmd.name, cmd.value).await;
                }
            }
            // ---- 参数：超时重传 / 补拉 / 处理 WS 侧"重新拉全量"请求 ----
            _ = param_tick.tick(), if param_svc.is_some() => {
                let (Some(svc), Some(handle)) = (param_svc.as_mut(), params_handle.as_ref())
                else { continue };
                // 命令超时（5s 无 ACK 判失败）
                commander.tick().await;
                // 写入超时重传（3s × 3 次后判失败）
                if let Some(w) = writer.as_ref() {
                    w.tick().await;
                }
                if autofetch_ticks > 0 {
                    autofetch_ticks -= 1;
                    if autofetch_ticks == 0 {
                        // 判据用**本轮**状态机的 stage，而不是 handle 的跨轮缓存。
                        // handle.fetching() 读的是上一次链路遗留的进度（链路断开时参数服务
                        // 会转成 Retrying 并被记住），重连后会把"新链路还什么都没拉"
                        // 误判成"已经在拉了"，于是永远不拉 —— 这就是"重连后不重新拉参数"的真因。
                        // 判据：本轮状态机**已经有进展**才算"在拉"。
                        //
                        // 只看 stage 不够 —— 实测过一种情况：链路刚建立、飞控还没准备好时，
                        // 客户端（浏览器标签页会自动重连并 params.list）先触发了一次拉取，
                        // 状态机被推到 Listing，但一条 PARAM_VALUE 都没收到。
                        // 之后 autofetch 看到 Listing 就跳过 → **永远不拉**，界面上参数一直是空的。
                        // 所以额外要求 received > 0，否则视为"假在拉"，重新拉一次。
                        let (recv, _) = svc.progress();
                        if svc.stage() != params::ParamStage::Idle && recv > 0 {
                            info!(stage = ?svc.stage(), received = recv, "本轮已在拉参数，跳过自动拉取");
                        } else {
                            info!("建链已稳定，开始拉取全量参数（PARAM_REQUEST_LIST）");
                            handle.request_all();
                        }
                    }
                }
                if handle.take_fetch_request() {
                    for req in svc.request_all() {
                        send_param_request(&session, req).await;
                    }
                    fetch_started = Some(std::time::Instant::now());
                }
                for req in svc.poll() {
                    send_param_request(&session, req).await;
                }
                handle.set_progress(progress_of(svc, handle.progress().total));
                // 阶段变化打点："列表阶段"→"补发阶段"会让总耗时从 ~113 ms 跳到 ~800 ms，
                // 而这条转换在日志里原本完全看不到（只能从总耗时反推）。
                let stage_now = svc.stage();
                if stage_now != last_stage {
                    let (got, _) = svc.progress();
                    if last_stage == params::ParamStage::Listing && stage_now == params::ParamStage::Retrying {
                        warn!(
                            received = got,
                            "参数列表阶段未收齐，进入逐条补发（这会显著拉长总耗时）"
                        );
                    }
                    last_stage = stage_now;
                }
                // 收齐（或放弃）时打一条带耗时与条数的日志，方便验收时直接抄数字
                if svc.stage() == params::ParamStage::Done
                    && let Some(started) = fetch_started.take()
                {
                    let (received, total) = svc.progress();
                    info!(
                        received, total,
                        elapsed_ms = started.elapsed().as_secs_f64() * 1000.0,
                        "参数拉取结束"
                    );
                }
            }
            // 切换数据源：立刻退出当前会话，把新端点交给外层循环
            Some(src) = link_rx.recv() => {
                info!(source = %src, "收到切换请求，断开当前链路");
                return Ok(Some(src));
            }
            _ = sec.tick() => {
                // 任务传输超时：3 秒无任何任务消息 -> 重传或放弃
                if mission_idle.elapsed() > std::time::Duration::from_secs(3) {
                    if let Some(d) = downloader.as_mut() {
                        match d.on_timeout() {
                            Some(tx) => {
                                warn!("任务下载超时，重发当前请求");
                                let (_, total) = d.progress();
                                send_mission_tx(&session, &hub, &tx, total);
                                mission_idle = std::time::Instant::now();
                            }
                            None => {
                                warn!("任务下载多次超时，放弃");
                                hub.broadcast_control(
                                    serde_json::json!({"type":"mission.error","code":"timeout",
                                     "message":"任务下载超时（飞控无响应）"}).to_string());
                                downloader = None;
                            }
                        }
                    } else if let Some(u) = uploader.as_mut() {
                        match u.on_timeout() {
                            Some(tx) => {
                                warn!("任务上传超时，重发 Count");
                                send_mission_tx(&session, &hub, &tx, 0);
                                mission_idle = std::time::Instant::now();
                            }
                            None => {
                                warn!("任务上传多次超时，放弃");
                                hub.broadcast_control(
                                    serde_json::json!({"type":"mission.error","code":"timeout",
                                     "message":"任务上传超时（飞控无响应）"}).to_string());
                                uploader = None;
                            }
                        }
                    } else {
                        // 没有在传的任务：只是把计时器推后，避免空转
                        mission_idle = std::time::Instant::now();
                    }
                }
                counters.tick_second().await;
                let hb_age = counters.heartbeat_age_s().await;
                let att_age = counters.attitude_age_s().await;
                let rxps = counters.rx_last_second.load(std::sync::atomic::Ordering::Relaxed) as f32;
                hub.set_fields(|st| {
                    st.set(40, hb_age);
                    st.set(42, att_age);
                    // 期望帧率约 68 msg/s（见 docs/REVIEW.md 2.5），按此归一
                    st.set(41, (rxps / 68.0 * 100.0).min(100.0));
                }).await;
                // 只有"确实收到过消息"或"建链已超过宽限期"时，才用心跳超时判链路失效。
                // 否则 SITL 刚接上、飞控还没发第一条心跳的那几百毫秒会被误判。
                let ever_rx = counters.rx_msgs.load(std::sync::atomic::Ordering::Relaxed) > 0;
                let past_grace = established.elapsed() > Duration::from_secs(10);
                if (ever_rx || past_grace) && hb_age > 5.0 {
                    warn!(hb_age_s = hb_age, "5 秒没有心跳，判定链路失效");
                    break;
                }
            }
        }
    }
    // 链路结束：把 tlog 缓冲刷到磁盘（tokio::fs::File 有内部缓冲）
    if let Some(t) = tlog.as_ref() {
        t.flush().await;
        info!(
            records = t.written.load(std::sync::atomic::Ordering::Relaxed),
            "tlog 已收尾"
        );
    }
    Ok(None)
}

/// 把状态机的进度搬进共享句柄（server 的 1 Hz `params.progress` 就读它）。
///
/// `prev_total` 是句柄里上一次已知的总条数：飞控还没上报 `param_count` 时
/// [`params::ParamService::target_count`] 会退回 pdef 条数（5855），那个数字发到前端
/// 会让进度条先显示 0/5855 再跳回 0/1370。因此在"未知"阶段沿用上一次的真值（或 0）。
fn progress_of(svc: &params::ParamService, prev_total: usize) -> params::ParamsProgress {
    let (received, target) = svc.progress();
    let total = if svc.declared_count() > 0 || target == 0 {
        target
    } else if prev_total > 0 {
        prev_total
    } else {
        0
    };
    params::ParamsProgress {
        received,
        total,
        stage: svc.stage(),
    }
}

/// 发一条参数请求。目标 sys/comp 固定 1/1（ArduPilot 标准地址）。
async fn send_param_request(session: &mav_core::MavSession, req: params::ParamRequest) {
    let msg = params_link::request_to_msg(req, 1, 1);
    if !session.send(msg).await {
        warn!("参数请求发送失败（出站队列已关闭）");
    }
}

//! gcsd —— rgcs 后端守护进程。
//!
//! 职责（只有这些）：
//! 1. 用 `transport` 打开链路（TCP / UDP / 串口 / 回放 / 合成）
//! 2. 用 `mav-core` 跑 MAVLink 会话（心跳 1 Hz、v1+v2 双栈）
//! 3. 把消息喂给 `telemetry` 聚合，再交给 `server` 推给浏览器
//! 4. 断线重连

mod synth;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use clap::Parser;
use server::ServerConfig;
use server::hub::Hub;
use tracing::{error, info, warn};
use tracing_subscriber::EnvFilter;

#[derive(Parser, Debug)]
#[command(name = "gcsd", version, about = "rgcs 后端守护进程（只读监控器）")]
struct Args {
    /// 链路端点：tcp:HOST:PORT / udpin:ADDR / udpout:ADDR / serial:PORT:BAUD / file:path.tlog
    #[arg(long, default_value = "tcp:127.0.0.1:5760")]
    source: String,

    /// 用合成源（测试夹具，不连飞控）
    #[arg(long)]
    synth: bool,

    /// HTTP/WS 监听地址
    #[arg(long, default_value = "127.0.0.1:8080")]
    listen: SocketAddr,

    /// 前端静态目录
    #[arg(long, default_value = "web/dist")]
    web: PathBuf,

    /// 访问 token（绑定非回环地址时必须给）
    #[arg(long)]
    token: Option<String>,

    /// 数据帧推送频率 Hz
    #[arg(long, default_value_t = 20.0)]
    push_hz: f32,

    /// 断线重连间隔（秒）
    #[arg(long, default_value_t = 3.0)]
    reconnect_delay: f64,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = Args::parse();

    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| {
            EnvFilter::new("gcsd=info,server=info,mav_core=info,transport=info")
        }))
        .with_target(false)
        .init();

    // 安全闸门（docs/REVIEW.md 1.6）
    if !args.listen.ip().is_loopback() && args.token.is_none() {
        error!(
            "绑定非回环地址 {} 必须提供 --token（否则同网段任何人都能读写飞控）",
            args.listen
        );
        std::process::exit(2);
    }

    let hub = Hub::new(4096);

    // ---- 链路任务 ----
    if args.synth {
        let hub = hub.clone();
        tokio::spawn(async move { synth::run(hub).await });
    } else {
        let ep = transport::Endpoint::from_str(&args.source)?;
        info!(endpoint = %ep, "链路端点");
        let hub = hub.clone();
        let delay = Duration::from_secs_f64(args.reconnect_delay.max(0.2));
        tokio::spawn(async move {
            loop {
                hub.broadcast_control(
                    serde_json::json!({"type":"status","link":"connecting","endpoint":ep.to_string()})
                        .to_string(),
                );
                match transport::open(&ep).await {
                    Ok(io) => {
                        info!("链路已建立");
                        hub.broadcast_control(
                            serde_json::json!({"type":"status","link":"connected","endpoint":ep.to_string()})
                                .to_string(),
                        );
                        // 会话停止时 rx 会关闭，循环自然退出
                        if let Err(e) = pump(io, hub.clone()).await {
                            warn!(error = %e, "链路中断");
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
    let cfg = ServerConfig {
        listen: args.listen,
        token: args.token.clone(),
        web_dir: Some(args.web.clone()),
        push_hz: args.push_hz,
    };
    if let Some(t) = &args.token {
        info!("已启用 token 鉴权（长度 {}）", t.len());
    }
    server::serve(cfg, hub).await?;
    Ok(())
}

/// 把一条链路上的消息泵进 hub，直到链路失效。
///
/// 链路失效的判定有两种：
/// * `broadcast` 关闭 —— 会话任务全部退出
/// * **5 秒没有心跳** —— 读任务死了但发送端还活着（TCP 半开、USB 拔出）
async fn pump(io: Box<dyn transport::Duplex>, hub: Arc<Hub>) -> anyhow::Result<()> {
    let (rd, wr) = tokio::io::split(io);
    let session = mav_core::MavSession::start(rd, wr, mav_core::SessionConfig::default());
    let counters = session.counters();
    let mut rx = session.subscribe();
    let mut sec = tokio::time::interval(Duration::from_secs(1));
    sec.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    // tokio 的 interval 第一次 tick 立即就绪。此时还没收到任何消息，
    // counters 里 last_heartbeat 是 None（age = INFINITY），会在建链瞬间
    // 误判"5 秒无心跳"并立刻断链。先把这个立即 tick 吃掉。
    sec.tick().await;
    let established = std::time::Instant::now();

    loop {
        tokio::select! {
            frame = rx.recv() => {
                match frame {
                    Ok(f) => { hub.update(&f.msg).await; }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        warn!(skipped = n, "聚合跟不上，丢弃旧帧");
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            _ = sec.tick() => {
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
    Ok(())
}

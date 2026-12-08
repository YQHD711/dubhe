//! gcsd 命令行入口。逻辑在 lib.rs（Android 要求后端能编成库）。

use std::net::SocketAddr;
use std::path::PathBuf;

use clap::Parser;

use gcsd::{RunConfig, init_tracing, run};

/// gcsd 命令行参数。
///
/// 真正的实现在 lib.rs 的 `run()` —— 桌面壳和 Android 复用同一份后端。
/// 这个文件只负责把命令行参数翻译成 [`RunConfig`]。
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

    /// 日志分析目录（DataFlash .bin / tlog）
    #[arg(long)]
    log_dir: Option<PathBuf>,

    /// 录制 .tlog（地面站视角的原始 MAVLink 帧，QGC/MAVProxy 兼容）
    #[arg(long)]
    record_tlog: Option<PathBuf>,

    /// MCAP 录制输出路径（.mcap）。给了就录：10 Hz 落一帧遥测全量快照 + 链路状态。
    #[arg(long, value_name = "PATH")]
    record: Option<PathBuf>,

    /// 起 Foxglove Studio 的实时数据源（默认关闭）。例：127.0.0.1:8765
    #[arg(long, value_name = "ADDR")]
    foxglove_listen: Option<SocketAddr>,

    /// 关闭参数通道（默认开启：解析 pdef.xml 建索引，链路收到 PARAM_VALUE 就喂进去）
    #[arg(long)]
    no_params: bool,

    ///
    /// 数据目录：providers.yaml / 瓦片缓存 / 日志 / 参数表都在它下面。
    ///
    /// **为什么要显式给**：所有 data 路径默认相对进程 cwd，而 cwd 取决于谁拉起
    /// gcsd —— 命令行、Tauri sidecar、计划任务各不相同。桌面壳的 sidecar cwd 是
    /// `desktop/`，于是它会去 `desktop/data/` 找 providers.yaml：找不到就整块
    /// 瓦片代理不启用，地图直接空。给一个显式目录，这一整类问题就没了。
    #[arg(long, value_name = "DIR", default_value = "data")]
    data_dir: PathBuf,

    /// 参数元数据 pdef.xml 路径（默认 <data-dir>/apm.pdef.xml，ArduPilot 官方参数文档）
    #[arg(long, value_name = "PATH")]
    pdef: Option<PathBuf>,

    ///
    /// PX4 参数表路径（默认 data/px4-parameters.xml）。
    ///
    /// 与 `--pdef` 是两套独立的文件，两份都加载、按固件选一份用。
    /// **QGC 用的也是同样的文件**（它缓存在 `<UserData>/ParameterFactMetaData.xml`）——
    /// PX4 固件不通过 MAVLink 发送参数元数据，所以这份文件是唯一来源。
    #[arg(long, value_name = "PATH")]
    px4_meta: Option<PathBuf>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = Args::parse();
    init_tracing();

    // 安全闸门（docs/REVIEW.md 1.6）：绑定非回环必须给 token
    if !args.listen.ip().is_loopback() && args.token.is_none() {
        tracing::error!(
            "绑定非回环地址 {} 必须提供 --token（否则同网段任何人都能读写飞控）",
            args.listen
        );
        std::process::exit(2);
    }

    run(RunConfig {
        source: args.source,
        synth: args.synth,
        listen: args.listen,
        web: args.web,
        token: args.token,
        push_hz: args.push_hz,
        reconnect_delay: args.reconnect_delay,
        log_dir: args.log_dir,
        record_tlog: args.record_tlog,
        record: args.record,
        foxglove_listen: args.foxglove_listen,
        no_params: args.no_params,
        data_dir: args.data_dir,
        pdef: args.pdef,
        px4_meta: args.px4_meta,
    })
    .await
}

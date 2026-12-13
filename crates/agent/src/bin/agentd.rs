//! rgcs-agent：MCP 服务 + 站内 AI 的独立进程。
//!
//! 两种形态：
//!   agentd --stdio                      MCP over stdio（给 Claude Desktop / Codex CLI）
//!   agentd --http 127.0.0.1:8090 --log DIR
//!                                       MCP over HTTP(POST /mcp) + 站内 AI(POST /ai/ask)
//!
//! ## 为什么先做成独立进程
//!
//! gcsd 是 4.56 MB 的 sidecar，进程里同时压着飞控链路。把 HTTP 服务、
//! TLS、模型调用塞进去，一次模型超时就会拖住飞控线程。Backend 是个 trait，
//! 将来要让 gcsd 内嵌，只需要在 gcsd 里实现它，协议层一行都不用改。

use agent::{
    Backend, Ctx,
    audit::Audit,
    llm::{self, LlmCfg},
    mcp,
    policy::Policy,
};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

/// 最简数据源：从磁盘上的日志取参数与固件家族。
///
/// 接真机时换成 gcsd 的实现（它持有 Hub）。这里保留是因为
/// **离线排障也要能用**：拿着飞手发来的日志，就能出诊断与建议。
struct FileBackend {
    params: Mutex<Vec<(String, f64)>>,
    fw: Mutex<tuning::Firmware>,
    log_dir: PathBuf,
}

impl Backend for FileBackend {
    fn snapshot(&self) -> Value {
        json!({
            "note": "独立进程模式没有实时链路；要实时状态请让 gcsd 内嵌并以 Backend 注入",
            "link": { "phase": "offline" },
        })
    }
    fn params(&self) -> Vec<(String, f64)> {
        self.params.lock().unwrap().clone()
    }
    fn firmware(&self) -> tuning::Firmware {
        *self.fw.lock().unwrap()
    }
    fn link_status(&self) -> Value {
        json!({ "phase": "offline" })
    }
    fn submit_command(&self, _c: u16, _p: [f32; 7]) -> Result<u64, String> {
        Err("独立进程模式不接飞控：请在 gcsd 内嵌后使用".into())
    }
    fn armed(&self) -> bool {
        false
    }
    fn log_dir(&self) -> PathBuf {
        self.log_dir.clone()
    }
}

impl FileBackend {
    fn load(&self, path: &str) {
        let p = PathBuf::from(path);
        let Ok(lf) = logparse::parse_any_file(&p) else {
            eprintln!("[agentd] 无法解析 {path}（参数与会作为空）");
            return;
        };
        let fw = match lf.kind {
            logparse::FileKind::DataFlash => tuning::Firmware::ArduPilot,
            _ => tuning::Firmware::Px4,
        };
        *self.fw.lock().unwrap() = fw;
        *self.params.lock().unwrap() = lf.params.clone();
        eprintln!(
            "[agentd] 已载入 {path}：{} 参数，固件 {}",
            lf.params.len(),
            fw.name()
        );
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let get = |k: &str| -> Option<String> {
        args.iter()
            .position(|a| a == k)
            .and_then(|i| args.get(i + 1).cloned())
    };

    let log_dir = PathBuf::from(get("--log").unwrap_or_else(|| "data/logs".into()));
    let backend = Arc::new(FileBackend {
        params: Mutex::new(Vec::new()),
        fw: Mutex::new(tuning::Firmware::ArduPilot),
        log_dir,
    });
    if let Some(p) = get("--params-from") {
        backend.load(&p);
    }
    let ctx = Ctx {
        backend: backend.clone(),
        policy: Arc::new(Policy::default()),
        audit: Arc::new(Audit::new(&PathBuf::from("data"))),
    };

    if args.iter().any(|a| a == "--stdio") {
        eprintln!("[agentd] MCP over stdio 就绪");
        if let Err(e) = mcp::serve_stdio(ctx) {
            eprintln!("[agentd] stdio 退出：{e}");
            std::process::exit(1);
        }
        return;
    }

    let addr = get("--http").unwrap_or_else(|| "127.0.0.1:8090".into());
    serve_http(&addr, ctx, backend);
}

/// 极简 HTTP：只支持 POST /mcp 与 POST /ai/ask，够用且没有依赖。
fn serve_http(addr: &str, ctx: Ctx, backend: Arc<FileBackend>) {
    let listener = match TcpListener::bind(addr) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[agentd] 绑定 {addr} 失败：{e}");
            std::process::exit(1);
        }
    };
    eprintln!("[agentd] 监听 http://{addr}  POST /mcp  POST /ai/ask  GET /ai/status");
    for conn in listener.incoming() {
        let Ok(mut s) = conn else { continue };
        let (ctx, backend) = (ctx.clone(), backend.clone());
        std::thread::spawn(move || {
            let mut buf = vec![0u8; 1 << 20];
            let n = match s.read(&mut buf) {
                Ok(n) => n,
                Err(_) => return,
            };
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            // 请求行 + 空行 + body
            let (head, body) = req.split_once("\r\n\r\n").unwrap_or_default();
            let line = head.lines().next().unwrap_or_default();
            let mut it = line.split_whitespace();
            let method = it.next().unwrap_or_default();
            let path = it.next().unwrap_or_default();
            // content-length 更可靠：body 里可能有 \r\n\r\n
            let clen: usize = head
                .lines()
                .find(|l| l.to_ascii_lowercase().starts_with("content-length:"))
                .and_then(|l| l.split(':').nth(1))
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(body.len());
            let body = if body.len() >= clen {
                &body[..clen]
            } else {
                body
            };

            let (code, ctype, out) = match (method, path) {
                ("POST", "/mcp") => (
                    200,
                    "application/json",
                    mcp::handle_line(&ctx, body).unwrap_or_else(|| "{}".into()),
                ),
                ("GET", "/ai/status") => {
                    let cfg = LlmCfg::from_env();
                    (
                        200,
                        "application/json",
                        json!({
                            "available": cfg.is_some(),
                            "llm": cfg.map(|c| c.describe()),
                        })
                        .to_string(),
                    )
                }
                ("POST", "/ai/ask") => {
                    let v: Value = serde_json::from_str(body).unwrap_or(json!({}));
                    let q = v
                        .get("question")
                        .and_then(|x| x.as_str())
                        .unwrap_or_default();
                    let log = v.get("log").and_then(|x| x.as_str());
                    if q.is_empty() {
                        (
                            400,
                            "application/json",
                            json!({"error":"缺少 question"}).to_string(),
                        )
                    } else {
                        match LlmCfg::from_env() {
                            None => (
                                503,
                                "application/json",
                                json!({"error":"未配置模型：设置环境变量 RGCS_AI_KEY（可选 RGCS_AI_BASE / RGCS_AI_MODEL）"}).to_string(),
                            ),
                            Some(cfg) => {
                                if let Some(p) = log {
                                    backend.load(p);
                                }
                                match llm::ask(&ctx, &cfg, q, log) {
                                    Ok(a) => (
                                        200,
                                        "application/json",
                                        json!({"answer": a.text, "model": a.model, "context": a.context}).to_string(),
                                    ),
                                    Err(e) => (
                                        502,
                                        "application/json",
                                        json!({"error": e}).to_string(),
                                    ),
                                }
                            }
                        }
                    }
                }
                _ => (
                    404,
                    "application/json",
                    json!({"error":"not found"}).to_string(),
                ),
            };
            let resp = format!(
                "HTTP/1.1 {code} OK\r\ncontent-type: {ctype}\r\ncontent-length: {}\r\naccess-control-allow-origin: *\r\nconnection: close\r\n\r\n{out}",
                out.len()
            );
            let _ = s.write_all(resp.as_bytes());
        });
    }
}

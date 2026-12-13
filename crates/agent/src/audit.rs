//! 审计日志：每次工具调用一行 JSONL。
//!
//! 为什么不是 tracing：这一行要能被**事后当证据用**（谁让 agent 发的命令、
//! 参数是什么、结果如何），所以必须是结构化的、追加的、不随日志级别被过滤。

use crate::ToolResult;
use serde_json::json;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub struct Audit {
    path: PathBuf,
    lock: Mutex<()>,
}

impl Audit {
    pub fn new(dir: &Path) -> Self {
        let _ = std::fs::create_dir_all(dir);
        Self {
            path: dir.join("agent-audit.jsonl"),
            lock: Mutex::new(()),
        }
    }

    /// 只记账，不参与决策。**写失败不能让工具调用失败** ——
    /// 审计是旁路，它坏掉时应该继续干活并留下 warn。
    pub fn record(
        &self,
        tool: &str,
        args: &serde_json::Value,
        out: &ToolResult,
        d: std::time::Duration,
    ) {
        let line = json!({
            "ts": std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|x| x.as_secs_f64())
                .unwrap_or(0.0),
            "tool": tool,
            "args": args,
            "ok": !out.is_error,
            "ms": (d.as_secs_f64() * 1000.0).round(),
            "bytes": out.text.len(),
        });
        let _g = self.lock.lock();
        let res = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
            .and_then(|mut f| writeln!(f, "{line}"));
        if let Err(e) = res {
            tracing::warn!(error = %e, "审计写入失败（不影响本次调用）");
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

//! 日志分析通道（proto/log.md）：列文件、解析、取曲线。
//!
//! 两个安全/性能要点：
//!
//! 1. **路径必须是白名单内的相对路径**。这是整个后端唯一接受"用户给路径"的地方，
//!    所以 `resolve` 里先 canonicalize 再比前缀，绝对路径与 `..` 一律拒绝。
//! 2. **解析放阻塞线程**。4 MB 文件 40 ms，看起来不久，但放在 async 任务里会卡住
//!    整个 WebSocket（同一 runtime 线程上的遥测推送会停顿）。

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{Value, json};

/// 服务端缓存的日志状态。一次只开一个（用户是在分析，不是比对）。
pub struct LogState {
    dir: PathBuf,
    current: Mutex<Option<Loaded>>,
}

struct Loaded {
    log: logparse::LogFile,
    /// 打开时的文件名。删除时要用它判断「这个文件正被解析」，
    /// 所以存在这里而不是从 log 里反查（LogFile 不记路径）。
    name: String,
}

impl LogState {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            current: Mutex::new(None),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }
}

/// 把用户给的相对路径解析成真实路径，并确认它在日志目录内。
fn resolve(dir: &Path, rel: &str) -> Result<PathBuf, String> {
    // 绝对路径直接拒（连 canonicalize 都不做，避免暴露"存在性"信息）
    if Path::new(rel).is_absolute() || rel.contains("..") {
        return Err("denied".into());
    }
    let base = dir.canonicalize().map_err(|_| "not_found".to_string())?;
    let target = base.join(rel);
    let canon = target.canonicalize().map_err(|_| "not_found".to_string())?;
    if !canon.starts_with(&base) {
        return Err("denied".into());
    }
    Ok(canon)
}

/// 列出目录下的日志文件（不递归，只要一层）。
pub fn list_files(state: &LogState) -> Value {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(state.dir()) else {
        return json!({"type":"log.files","files":out});
    };
    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().to_string();
        let ext = p.extension().and_then(|x| x.to_str()).unwrap_or("");
        if !matches!(ext, "bin" | "tlog" | "mcap") {
            continue;
        }
        let Ok(md) = e.metadata() else { continue };
        let mtime = md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_secs());
        out.push(json!({"name":name,"size":md.len(),"mtime":mtime}));
    }
    out.sort_by(|a, b| {
        b["mtime"]
            .as_u64()
            .unwrap_or(0)
            .cmp(&a["mtime"].as_u64().unwrap_or(0))
    });
    json!({"type":"log.files","files":out})
}

///
/// 删除一批日志文件。
///
/// **这是整个后端唯一会真的删用户文件的地方**，所以限制写死、不做成可配置：
///
///   1. 每个名字都走 `resolve`（与读取同一条路径校验：拒绝绝对路径与 `..`）
///   2. **只允许删除这三种扩展名**——即使目录里混进了别的东西也不会被误删
///   3. 必须是普通文件（不是目录、不是符号链接指向的外部文件）
///
/// 返回成功与失败两份清单。**部分失败不整体失败**：
/// 删 100 个成功 99 个时，把失败的那个名字与原因告诉用户，比返回一个 bool 有用得多。
///
/// 正在被解析的文件不允许删除：Windows 上会因为文件被占用而失败，
/// 但与其让用户看到一句莫名其妙的「拒绝访问」，不如直接说清原因。
pub fn delete_files(state: &LogState, names: &[String]) -> Value {
    const ALLOWED_EXT: [&str; 3] = ["bin", "tlog", "mcap"];
    let mut removed: Vec<String> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();

    // 正在打开的那个文件不能删
    let open_name = {
        let cur = state.current.lock().expect("current lock");
        cur.as_ref().map(|l| l.name.clone())
    };

    for name in names {
        let ext = Path::new(name)
            .extension()
            .and_then(|x| x.to_str())
            .unwrap_or("");
        if !ALLOWED_EXT.contains(&ext) {
            failed.push(json!({"name":name,"reason":format!("不允许删除 .{ext} 文件")}));
            continue;
        }
        let path = match resolve(state.dir(), name) {
            Ok(p) => p,
            Err(code) => {
                failed.push(json!({"name":name,"reason":format!("路径不在日志目录内（{code}）")}));
                continue;
            }
        };
        // 必须是普通文件：目录删不掉也不该删
        match std::fs::symlink_metadata(&path) {
            Ok(md) if md.file_type().is_file() => {}
            Ok(_) => {
                failed.push(json!({"name":name,"reason":"不是普通文件"}));
                continue;
            }
            Err(e) => {
                failed.push(json!({"name":name,"reason":format!("stat 失败：{e}")}));
                continue;
            }
        }
        if open_name.as_deref() == Some(name.as_str()) {
            failed.push(json!({"name":name,"reason":"文件正在被解析，先关掉它再删"}));
            continue;
        }
        match std::fs::remove_file(&path) {
            Ok(()) => {
                tracing::info!(name, "已删除日志文件");
                removed.push(name.clone());
            }
            Err(e) => failed.push(json!({"name":name,"reason":format!("删除失败：{e}")})),
        }
    }

    json!({"type":"log.deleted","removed":removed,"failed":failed})
}

/// 解析并缓存。**在 spawn_blocking 里调用**。
pub fn open(state: &LogState, rel: &str) -> Value {
    let path = match resolve(state.dir(), rel) {
        Ok(p) => p,
        Err(code) => return json!({"type":"log.error","code":code,"message":"路径不在日志目录内"}),
    };

    let t0 = std::time::Instant::now();
    let log = match logparse::parse_file(&path) {
        Ok(l) => l,
        Err(e) => return json!({"type":"log.error","code":"bad_format","message":e.to_string()}),
    };
    let parse_ms = t0.elapsed().as_millis() as u64;

    let mut messages: Vec<Value> = log
        .message_counts()
        .into_iter()
        .map(|(name, count)| {
            let fields: Vec<&str> = log
                .format_by_name(&name)
                .map(|f| f.columns.iter().map(String::as_str).collect())
                .unwrap_or_default();
            json!({"name":name,"count":count,"fields":fields})
        })
        .collect();
    // 条数多的排前面：用户最关心的总是高频消息
    messages.sort_by(|a, b| {
        b["count"]
            .as_u64()
            .unwrap_or(0)
            .cmp(&a["count"].as_u64().unwrap_or(0))
    });

    let out = json!({
        "type": "log.opened",
        "path": path.file_name().map(|x| x.to_string_lossy().to_string()).unwrap_or_default(),
        "records": log.record_count(),
        "formats": log.formats.len(),
        "kinds": messages.len(),
        "parse_ms": parse_ms,
        "messages": messages,
        // 末尾截断是掉电，不是解析失败（PITFALLS A8）
        "truncated_tail": log.stats.first_desync_at.is_some(),
    });

    *state.current.lock().expect("log lock") = Some(Loaded {
        log,
        name: rel.to_string(),
    });
    out
}

/// 按像素列 min/max 抽稀：保留尖峰。**在 spawn_blocking 里调用**。
pub fn series(state: &LogState, msg: &str, fields: &[String], max_points: usize) -> Value {
    let guard = state.current.lock().expect("log lock");
    let Some(cur) = guard.as_ref() else {
        return json!({"type":"log.error","code":"not_found","message":"还没有打开日志"});
    };
    let log = &cur.log;
    if log.count_of(msg) == 0 {
        return json!({"type":"log.error","code":"not_found",
            "message":format!("日志里没有 {msg} 消息")});
    }

    let max_points = max_points.clamp(64, 20000);
    let mut series = Vec::new();
    let mut downsampled = false;
    for f in fields {
        let raw = log.series(msg, f);
        if raw.is_empty() {
            // 字段名可能大小写不一致，logparse 已做大小写不敏感；到这里就是真没有
            continue;
        }
        let pts = if raw.len() <= max_points {
            raw
        } else {
            downsampled = true;
            // 按桶取 min/max：等间隔抽样会抹平尖峰，而尖峰恰恰是调试最关心的
            let bucket = (raw.len() as f64 / (max_points as f64 / 2.0)).ceil() as usize;
            let mut out = Vec::with_capacity(max_points);
            for chunk in raw.chunks(bucket.max(1)) {
                let (mut lo, mut hi) = (chunk[0], chunk[0]);
                for &p in chunk {
                    if p.1 < lo.1 {
                        lo = p;
                    }
                    if p.1 > hi.1 {
                        hi = p;
                    }
                }
                out.push(lo);
                if hi.0 != lo.0 {
                    out.push(hi);
                }
            }
            out
        };
        series.push(json!({"field": f, "points": pts}));
    }

    json!({"type":"log.series.data","msg":msg,"series":series,"downsampled":downsampled})
}

pub fn close(state: &LogState) -> Value {
    *state.current.lock().expect("log lock") = None;
    json!({"type":"log.closed"})
}

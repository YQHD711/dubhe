//! 日志分析通道（proto/log.md）：列文件、解析、取曲线。
//!
//! 两个安全/性能要点：
//!
//! 1. **路径必须是白名单内的相对路径**。这是整个后端唯一接受"用户给路径"的地方，
//!    所以 `resolve` 里先 canonicalize 再比前缀，绝对路径与 `..` 一律拒绝。
//! 2. **解析放阻塞线程**。4 MB 文件 40 ms，看起来不久，但放在 async 任务里会卡住
//!    整个 WebSocket（同一 runtime 线程上的遥测推送会停顿）。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

/// 服务端缓存的日志状态。一次只开一个（用户是在分析，不是比对）。
pub struct LogState {
    dir: PathBuf,
    current: Mutex<Option<Loaded>>,
}

struct Loaded {
    /// 解析结果放 Arc：分析作业拿快照后释放锁，之后用户切换/关闭日志不会串数据。
    log: Arc<logparse::LogFile>,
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

    /// 当前日志的只读快照（名字 + 解析结果）；没有打开日志时 `None`。
    /// 分析作业只拿快照、不再持锁，避免数秒的分析阻塞日志列表/曲线命令。
    pub fn snapshot(&self) -> Option<(Arc<logparse::LogFile>, String)> {
        let guard = self.current.lock().ok()?;
        guard.as_ref().map(|l| (Arc::clone(&l.log), l.name.clone()))
    }
}

/// 正在解析的文件名是否就是磁盘上的这个条目。
///
/// `open` 记录的是用户传入的相对路径（可能形如 `.\old.bin`、`sub/OLD.BIN` 或 `OLD.BIN`），
/// 磁盘条目名只是 `old.bin`。统一取最后一段文件名后按 ASCII 大小写不敏感比较，
/// 避免 Windows 上因写法/大小写不同把正在解析的文件误删。
fn same_open_file(open_rel: &str, disk_name: &str) -> bool {
    let base = open_rel.rsplit(['/', '\\']).next().unwrap_or(open_rel);
    !base.is_empty() && base.eq_ignore_ascii_case(disk_name)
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
        // 扩展名白名单：**必须与 import/delete 两处一致**。少了 ulg，
        // 现象是"下载完了但列表里没有"——因为下载产物就叫 remote-*.ulg。
        if !matches!(ext, "bin" | "ulg" | "tlog" | "mcap") {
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
///   2. **只允许删除这四种扩展名**——即使目录里混进了别的东西也不会被误删
///   3. 必须是普通文件（不是目录、不是符号链接指向的外部文件）
///
/// 返回成功与失败两份清单。**部分失败不整体失败**：
/// 删 100 个成功 99 个时，把失败的那个名字与原因告诉用户，比返回一个 bool 有用得多。
///
/// 正在被解析的文件不允许删除：Windows 上会因为文件被占用而失败，
/// 但与其让用户看到一句莫名其妙的「拒绝访问」，不如直接说清原因。
pub fn delete_files(state: &LogState, names: &[String]) -> Value {
    const ALLOWED_EXT: [&str; 4] = ["bin", "ulg", "tlog", "mcap"];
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
            failed.push(json!({"name":name,"reason":format!("不允许删除 .{ext} 文件（只允许 .bin/.ulg/.tlog/.mcap）")}));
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
        if open_name
            .as_deref()
            .is_some_and(|open| same_open_file(open, name))
        {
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

/// 按修改时间清理日志。`days` = 保留最近多少天；0 不是「删全部」，而是**非法**。
///
/// 安全性比手动删除更严：
///   * 只扫日志目录一层，扩展名仍限 `.bin/.ulg/.tlog/.mcap`
///   * mtime 读不到的（0）**不删**——不知道年龄就不动它
///   * 正在解析的文件不删（`delete_files` 会给出原因）
///   * `dry_run` 只列候选，不碰磁盘（前端确认弹层用它）
///
/// 自动清理只在 `log_retention_days > 0` 时启用，默认关闭。
pub fn clean_older_than(state: &LogState, days: u32, dry_run: bool) -> Value {
    if !(1..=3650).contains(&days) {
        return json!({"type":"log.error","code":"bad_request",
            "message":"保留天数必须在 1..3650 之间（0 不是清理）"});
    }
    let cutoff = SystemTime::now()
        .checked_sub(Duration::from_secs(u64::from(days) * 86_400))
        .unwrap_or(UNIX_EPOCH);
    clean_before(state, cutoff, dry_run, days)
}

fn clean_before(state: &LogState, cutoff: SystemTime, dry_run: bool, days: u32) -> Value {
    let open_name = {
        let cur = state.current.lock().expect("current lock");
        cur.as_ref().map(|l| l.name.clone())
    };

    let mut candidates: Vec<Value> = Vec::new();
    let Ok(rd) = std::fs::read_dir(state.dir()) else {
        return json!({"type":"log.cleaned","days":days,"dry_run":dry_run,
            "candidates":[],"removed":[],"failed":[]});
    };

    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().to_string();
        let ext = p.extension().and_then(|x| x.to_str()).unwrap_or("");
        if !matches!(ext, "bin" | "ulg" | "tlog" | "mcap") {
            continue;
        }
        let Ok(md) = e.metadata() else { continue };
        if !md.file_type().is_file() {
            continue;
        }
        let Ok(modified) = md.modified() else {
            continue;
        };
        let mtime = modified
            .duration_since(UNIX_EPOCH)
            .ok()
            .map_or(0, |d| d.as_secs());
        if mtime == 0 {
            // 时间戳读不到：不知道年龄就不删。
            continue;
        }
        if modified > cutoff {
            continue;
        }
        if open_name
            .as_deref()
            .is_some_and(|open| same_open_file(open, &name))
        {
            // 正在解析的不能删；列出来让用户知道为什么它没被清掉。
            candidates.push(
                json!({"name":name,"size":md.len(),"mtime":mtime,"reason":"正在被解析，跳过"}),
            );
            continue;
        }
        candidates.push(json!({"name":name,"size":md.len(),"mtime":mtime}));
    }

    candidates.sort_by(|a, b| {
        a["mtime"]
            .as_u64()
            .unwrap_or(0)
            .cmp(&b["mtime"].as_u64().unwrap_or(0))
    });

    if dry_run {
        return json!({"type":"log.cleaned","days":days,"dry_run":true,
            "candidates":candidates,"removed":[],"failed":[]});
    }

    let names: Vec<String> = candidates
        .iter()
        .filter(|c| c.get("reason").is_none())
        .filter_map(|c| c["name"].as_str().map(str::to_owned))
        .collect();
    let deleted = delete_files(state, &names);
    let removed: Vec<String> = deleted["removed"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let freed_bytes: u64 = candidates
        .iter()
        .filter(|c| {
            c["name"]
                .as_str()
                .is_some_and(|n| removed.iter().any(|r| r == n))
        })
        .filter_map(|c| c["size"].as_u64())
        .sum();

    json!({
        "type":"log.cleaned",
        "days":days,
        "dry_run":false,
        "candidates":candidates,
        "removed":removed,
        "failed":deleted["failed"].clone(),
        "freed_bytes":freed_bytes,
    })
}

/// 解析并缓存。**在 spawn_blocking 里调用**。
///
/// 格式按**魔数**识别（logparse::parse_any_file），不看扩展名：
/// 用户会把 .bin 改名成 .ulg，下载到一半的文件扩展名也会撒谎。
pub fn open(state: &LogState, rel: &str) -> Value {
    let path = match resolve(state.dir(), rel) {
        Ok(p) => p,
        Err(code) => return json!({"type":"log.error","code":code,"message":"路径不在日志目录内"}),
    };

    let t0 = std::time::Instant::now();
    let log = match logparse::parse_any_file(&path) {
        Ok(l) => l,
        Err(e) => {
            return json!({"type":"log.error","code":"bad_format","message":friendly_parse_error(&e)});
        }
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
        "kind": log.kind.as_str(),
        // tlog 的"谁写的"不在格式里，要从固件横幅认（见 logparse::analysis）
        "autopilot": logparse::analysis::autopilot_name(&log),
        "records": log.record_count(),
        "formats": log.formats.len(),
        "kinds": messages.len(),
        "params": log.params.len(),
        "duration_s": (log.duration_s() * 100.0).round() / 100.0,
        "parse_ms": parse_ms,
        "messages": messages,
        // 末尾截断是掉电，不是解析失败（PITFALLS A8）
        "truncated_tail": log.stats.first_desync_at.is_some(),
    });

    *state.current.lock().expect("log lock") = Some(Loaded {
        log: Arc::new(log),
        name: rel.to_string(),
    });
    out
}

/// 把解析器的错误翻成人能看懂的一句话。
///
/// 解析器的错误串是给开发者看的（带字节数、魔数），而用户看到的应该是
/// "这个文件是什么、我们能读什么"——否则他会以为日志功能坏了。
fn friendly_parse_error(e: &logparse::LogError) -> String {
    match e {
        logparse::LogError::NotAnyLog { scanned } => format!(
            "认不出这个文件（前 {scanned} 字节既不是 ArduPilot DataFlash 记录头、\
             也不是 PX4 ULog 魔数、也不是 tlog 帧）。支持 .bin / .ulg / .tlog；\
             .mcap 是飞行录制的回放文件，不是飞控日志，不能在这里打开"
        ),
        logparse::LogError::NotUlog { .. } => {
            "文件头不是 ULog 魔数：这可能是被别的工具改过的日志，或下载只下了一半".to_string()
        }
        other => other.to_string(),
    }
}

/// 飞行概要。**在 spawn_blocking 里调用**（要遍历几万条记录）。
pub fn analysis(state: &LogState) -> Result<crate::frames::Frame, Value> {
    let guard = state.current.lock().expect("log lock");
    let Some(cur) = guard.as_ref() else {
        return Err(json!({"type":"log.error","code":"not_found","message":"还没有打开日志"}));
    };
    Ok(crate::frames::Frame::log_analysis(&logparse::analyze(
        &cur.log,
    )))
}

/// 把外部文件写进日志目录（HTTP POST /logs/import）。
///
/// 这是整个后端**第二个**写文件的入口（第一个是删除），所以四条限制写死：
///   1. 名字只取最后一段（剥掉目录分隔符与 ..），扩展名白名单；
///   2. 大小上限 512 MB；
///   3. 先写 .part 再改名：中途失败不会在列表里留下一个"看起来完整"的半文件；
///   4. 只写不读：写完由前端自己发 log.list。
pub fn import_file(state: &LogState, name: &str, body: &[u8]) -> Result<Value, (u16, String)> {
    const ALLOWED_EXT: [&str; 4] = ["bin", "ulg", "tlog", "mcap"];
    const MAX_BYTES: usize = 512 * 1024 * 1024;

    if body.is_empty() {
        return Err((400, "请求体是空的".to_string()));
    }
    if body.len() > MAX_BYTES {
        return Err((413, format!("文件太大（{} 字节，上限 512 MB）", body.len())));
    }

    // 只取最后一段：/ 与 \ 都要剥（Windows 用户会用反斜杠），再挡 ..
    let base = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    if base.is_empty() || base.contains("..") {
        return Err((400, "文件名不合法".to_string()));
    }
    let ext = std::path::Path::new(&base)
        .extension()
        .and_then(|x| x.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !ALLOWED_EXT.contains(&ext.as_str()) {
        return Err((
            400,
            format!("不支持的扩展名 .{ext}（只收 .bin / .ulg / .tlog / .mcap）"),
        ));
    }

    let dir = state.dir();
    let target = dir.join(&base);
    // 目录必须存在且是目录：日志目录被删掉时给一句人话，而不是 io 错误
    if !dir.is_dir() {
        return Err((
            500,
            format!("日志目录不存在：{}（用 --log-dir 指定）", dir.display()),
        ));
    }
    let part = dir.join(format!(".{base}.part"));
    std::fs::write(&part, body).map_err(|e| (500, format!("写文件失败：{e}")))?;
    std::fs::rename(&part, &target).map_err(|e| {
        let _ = std::fs::remove_file(&part);
        (500, format!("改名失败：{e}"))
    })?;
    tracing::info!(name = %base, bytes = body.len(), "已导入日志文件");
    Ok(json!({"ok": true, "name": base, "size": body.len()}))
}

/// 取曲线。**按视口取数**：给定时间窗口就只返回这一段，窗口内点数不超过
/// max_points 时原样返回（一个点都不抽）。**在 spawn_blocking 里调用**。
///
/// 为什么要窗口：抽稀一旦做成"打开文件时一次性做掉"，放大后就再也拿不回原始采样——
/// 用户看到的是"点越放越稀、变成阶梯"（这个坑踩过，见 proto/log.md 的说明）。
pub fn series_window(
    state: &LogState,
    msg: &str,
    fields: &[String],
    max_points: usize,
    window: Option<(u64, u64)>,
) -> Value {
    let guard = state.current.lock().expect("log lock");
    let Some(cur) = guard.as_ref() else {
        return json!({"type":"log.error","code":"not_found","message":"还没有打开日志"});
    };
    let log = &cur.log;
    if log.count_of(msg) == 0 {
        return json!({"type":"log.error","code":"not_found",
            "message":format!("日志里没有 {msg} 消息")});
    }

    let max_points = max_points.clamp(64, 40000);
    let mut series = Vec::new();
    let mut downsampled = false;
    // total 是**窗口内**的原始点数（抽稀前）：界面据此判断"还能不能再放大"
    let mut total: usize = 0;
    for f in fields {
        let raw = log.series(msg, f);
        if raw.is_empty() {
            // 字段名可能大小写不一致，logparse 已做大小写不敏感；到这里就是真没有
            continue;
        }
        // 1) 先裁窗口（只拷贝这一段，不整段复制）
        let sliced = slice_window(&raw, window);
        let n = sliced.len();
        total = total.max(n);
        // 2) 窗口内点数不超过预算就不抽稀 —— **这就是"放大后看到原始采样"**
        let pts = if n <= max_points {
            sliced
        } else {
            downsampled = true;
            downsample(&sliced, max_points)
        };
        series.push(json!({"field": f, "points": pts}));
    }

    json!({"type":"log.series.data","msg":msg,"series":series,
        "downsampled":downsampled,"total":total,
        "t0":window.map(|w| w.0),"t1":window.map(|w| w.1)})
}

/// 裁出时间窗口内的点。
///
/// 两端各多带一个点：否则窗口起点落在两个采样之间时，曲线的第一段会缺一截
/// （放大后"左边那条线短一截"看起来就像渲染 bug）。
fn slice_window(raw: &[(u64, f64)], window: Option<(u64, u64)>) -> Vec<(u64, f64)> {
    match window {
        Some((t0, t1)) if t1 > t0 => {
            let start = lower_bound(raw, t0);
            let end = lower_bound(raw, t1);
            // 窗口整个落在数据之前/之后：返回空，不要"多带一个点"带出一个孤零零的端点
            if start >= raw.len() || (end == 0 && start == 0 && raw[0].0 > t1) {
                return Vec::new();
            }
            let a = start.saturating_sub(1);
            let b = (end + 1).min(raw.len());
            if b > a {
                raw[a..b].to_vec()
            } else {
                Vec::new()
            }
        }
        _ => raw.to_vec(),
    }
}

/// 二分：第一个 t >= target 的下标。
fn lower_bound(raw: &[(u64, f64)], target: u64) -> usize {
    let (mut lo, mut hi) = (0usize, raw.len());
    while lo < hi {
        let mid = (lo + hi) / 2;
        if raw[mid].0 < target {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    lo
}

/// 按桶取 min/max 抽稀。**输出必须仍然按时间升序**。
///
/// ## 这里曾经埋了一个"放大后曲线变成阶梯/空白"的 bug
///
/// 第一版把每桶的 min 和 max **按值的顺序** push 出去（先最小值、后最大值）。
/// 同一个桶里 max 的时刻可能早于 min，于是输出的时间戳在局部是倒序的：
///
/// * 前端按时间做二分查找（lowerBound）会直接失效——框选放大后窗口里"一个点都没有"；
/// * 按数组顺序连线会画出折返的锯齿/阶梯，看起来像抽稀把数据弄坏了。
///
/// 修法：同一桶内按**时间**顺序输出两个极值。桶之间本来就是时间递增的
/// （原始记录按文件顺序、即时间顺序），所以整体仍单调。
fn downsample(raw: &[(u64, f64)], max_points: usize) -> Vec<(u64, f64)> {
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
        if lo.0 == hi.0 {
            out.push(lo);
        } else if lo.0 < hi.0 {
            out.push(lo);
            out.push(hi);
        } else {
            out.push(hi);
            out.push(lo);
        }
    }
    out
}

/// 日志航迹（`log.track` 的应答）：**抽稀到 max_points 的 [{lat,lon,alt,t}]**。
///
/// 为什么要单独一帧而不是让前端自己拼：三种格式的位置消息名字、单位、
/// 甚至坐标缩放都不一样（DataFlash 的 L 类型是 deg*1e7、tlog 是 int32 deg*1e7、
/// ULog 直接是 double 度）。让前端各写一份等于把三套坑搬到三处。
///
/// 抽稀用**等间隔取点**（不是 min/max）：航迹要的是形状，不是极值。
/// `window`：可选的绝对时间窗口（微秒）。给了就只返回这一段——
/// 日志面板框选放大后地图只显示那一段航迹（时间联动）。
pub fn track(state: &LogState, max_points: usize, window: Option<(u64, u64)>) -> Value {
    let guard = state.current.lock().expect("log lock");
    let Some(cur) = guard.as_ref() else {
        return json!({"type":"log.error","code":"not_found","message":"还没有打开日志"});
    };
    let log = &cur.log;
    // 三种格式的位置来源（lat, lon, alt；alt 缺失时给 NaN）
    let (lat, lon, alt) = match log.kind {
        logparse::FileKind::Ulog => (
            log.series("vehicle_global_position", "lat"),
            log.series("vehicle_global_position", "lon"),
            log.series("vehicle_global_position", "alt"),
        ),
        logparse::FileKind::Tlog => {
            let conv = |v: Vec<(u64, f64)>| -> Vec<(u64, f64)> {
                v.into_iter().map(|(t, x)| (t, x / 1e7)).collect()
            };
            (
                conv(log.series("GLOBAL_POSITION_INT", "lat")),
                conv(log.series("GLOBAL_POSITION_INT", "lon")),
                log.series("GLOBAL_POSITION_INT", "relative_alt")
                    .into_iter()
                    .map(|(t, v)| (t, v / 1000.0))
                    .collect(),
            )
        }
        logparse::FileKind::DataFlash => (
            log.series("GPS", "Lat"),
            log.series("GPS", "Lng"),
            log.series("GPS", "Alt"),
        ),
    };
    let n = lat.len().min(lon.len());
    if n == 0 {
        return json!({"type":"log.track","points":[],"total":0,"downsampled":false,
            "note":"这份日志没有定位数据（GPS / GLOBAL_POSITION_INT / vehicle_global_position 都是空）"});
    }
    // (0,0) 是"还没定位"的占位值，算进航迹会拉出一条横跨整个地球的线；
    // 给了窗口就同时按时间裁（时间联动用）
    let valid: Vec<usize> = (0..n)
        .filter(|&i| {
            let (la, lo) = (lat[i].1, lon[i].1);
            let t = lat[i].0;
            la.is_finite()
                && lo.is_finite()
                && (la.abs() > 1e-6 || lo.abs() > 1e-6)
                && window.is_none_or(|(t0, t1)| t >= t0 && t <= t1)
        })
        .collect();
    let total = valid.len();
    if total == 0 {
        return json!({"type":"log.track","points":[],"total":0,"downsampled":false,
            "note":"日志里的定位全是 (0,0)：当时没有拿到 GPS 定位"});
    }
    let max_points = max_points.clamp(64, 20000);
    let stride = total.div_ceil(max_points).max(1);
    let mut points: Vec<[f64; 4]> = Vec::with_capacity((total / stride) + 1);
    for (k, &i) in valid.iter().enumerate() {
        // 末尾那个点一定保留：航迹的最后位置是"飞机停在哪儿"，最难被抽掉
        if k % stride != 0 && k + 1 != total {
            continue;
        }
        let a = alt.get(i).map_or(f64::NAN, |p| p.1);
        points.push([lat[i].1, lon[i].1, a, lat[i].0 as f64 / 1e6]);
    }
    json!({"type":"log.track","points":points,"total":total,
        "downsampled":stride > 1,
        // 回显窗口：前端据此判断这份航迹对应哪一段（窗口外的旧数据不能拿来画）
        "t0":window.map(|w| w.0),"t1":window.map(|w| w.1)})
}

/// 日志里的参数变化历史（`log.params` 的应答）。
///
/// 输出按参数名升序：`[{ name, changed, points: [[t_s, value], ...] }]`。
/// 时间换算成**相对日志起点**的秒：tlog 的时间是墙钟微秒，直接给绝对秒
/// 是 1.7e9 这种对界面没意义的数；DataFlash 的开机时间也统一成从 0 起。
/// 没有参数记录时 `params` 为空并在 `note` 里说明原因（不假装"参数是空的"）。
pub fn params(state: &LogState) -> Value {
    let guard = state.current.lock().expect("log lock");
    let Some(cur) = guard.as_ref() else {
        return json!({"type":"log.error","code":"not_found","message":"还没有打开日志"});
    };
    let log = &cur.log;
    let history = logparse::params::history(log);
    // 时间零点：日志起始时间；日志没有带时间的记录时退到最早的参数样本。
    let t0 = log
        .time_range_us()
        .map(|(lo, _)| lo)
        .or_else(|| {
            history
                .iter()
                .flat_map(|h| h.points.iter().map(|p| p.0))
                .min()
        })
        .unwrap_or(0);
    let total = history.len();
    let mut changed = 0usize;
    let out: Vec<Value> = history
        .iter()
        .map(|h| {
            if h.changed() {
                changed += 1;
            }
            let points: Vec<Value> = h
                .points
                .iter()
                .map(|(t, v)| json!([t.saturating_sub(t0) as f64 / 1e6, v]))
                .collect();
            json!({"name": h.name, "changed": h.changed(), "points": points})
        })
        .collect();
    let note = if total == 0 {
        match log.kind {
            logparse::FileKind::Ulog => "这份 ULog 里没有参数记录（P 记录为空）",
            _ => "这份日志里没有参数记录（没有 PARM / PARAM_VALUE 消息）",
        }
    } else if log.kind == logparse::FileKind::Ulog {
        "ULog 的参数只有初始快照（P 记录），没有改参时间"
    } else {
        ""
    };
    json!({"type":"log.params.data","params": out,"total": total,"changed": changed,"note": note})
}

pub fn close(state: &LogState) -> Value {
    *state.current.lock().expect("log lock") = None;
    json!({"type":"log.closed"})
}

#[cfg(test)]
mod tests {
    use super::{
        Loaded, LogState, clean_before, clean_older_than, delete_files, downsample, same_open_file,
        slice_window,
    };
    use std::sync::Arc;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("rgcs-{tag}-{}-{n}", std::process::id()))
    }

    #[test]
    fn clean_requires_a_positive_retention() {
        let dir = temp_dir("clean-zero");
        let state = LogState::new(dir);
        let out = clean_older_than(&state, 0, true);
        assert_eq!(out["type"], "log.error");
        assert_eq!(out["code"], "bad_request");
    }

    #[test]
    fn clean_dry_run_lists_candidates_without_deleting() {
        let dir = temp_dir("clean-dry");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("old.bin"), b"old").unwrap();
        std::fs::write(dir.join("old.ulg"), b"old").unwrap();
        std::fs::write(dir.join("keep.txt"), b"not a log").unwrap();

        let state = LogState::new(dir.clone());
        // cutoff 放到未来：当前所有文件都算「更早」，不用依赖 set_mtime。
        let cutoff = SystemTime::now() + Duration::from_secs(3600);
        let out = clean_before(&state, cutoff, true, 30);
        assert_eq!(out["dry_run"], true);
        let cand = out["candidates"].as_array().unwrap();
        assert_eq!(cand.len(), 2, "只列 .bin/.ulg，不列 .txt");
        assert!(dir.join("old.bin").exists(), "dry_run 不能删文件");
        assert!(dir.join("old.ulg").exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn clean_deletes_only_whitelisted_logs() {
        let dir = temp_dir("clean-real");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("old.bin"), b"old").unwrap();
        std::fs::write(dir.join("old.ulg"), b"old").unwrap();
        std::fs::write(dir.join("keep.txt"), b"not a log").unwrap();

        let state = LogState::new(dir.clone());
        let cutoff = SystemTime::now() + Duration::from_secs(3600);
        let out = clean_before(&state, cutoff, false, 30);
        assert_eq!(out["removed"].as_array().unwrap().len(), 2);
        assert!(!dir.join("old.bin").exists());
        assert!(!dir.join("old.ulg").exists());
        assert!(dir.join("keep.txt").exists(), "非白名单扩展名绝不能被删");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 抽稀后的点必须按时间升序（前端靠这个做二分查找与连线）。
    #[test]
    fn downsample_keeps_time_order() {
        // 造一个"桶内最大值出现得比最小值早"的序列：这样第一版会输出倒序
        let mut raw: Vec<(u64, f64)> = Vec::new();
        for i in 0..1000u64 {
            // 每 10 个点里，第 1 个是最小、第 9 个是最大
            let v = if i % 10 == 1 {
                -1.0
            } else if i % 10 == 9 {
                1.0
            } else {
                0.0
            };
            raw.push((i * 1000, v));
        }
        let out = downsample(&raw, 100);
        assert!(out.len() <= 101, "点数应受 max_points 约束：{}", out.len());
        for w in out.windows(2) {
            assert!(w[0].0 <= w[1].0, "时间戳倒序：{:?} -> {:?}", w[0], w[1]);
        }
        // 极值必须保住（抽稀的意义就在这里）
        assert!(out.iter().any(|p| p.1 == -1.0));
        assert!(out.iter().any(|p| p.1 == 1.0));
    }

    /// 窗口裁剪：只留区间内的点，两端各多带一个（接边），且不给窗口就整段返回。
    #[test]
    fn slice_window_keeps_endpoints_for_continuity() {
        let raw: Vec<(u64, f64)> = (0..10u64).map(|i| (i * 100, i as f64)).collect();
        let w = slice_window(&raw, Some((250, 450)));
        // 250..450 内的点是 300/400；两端各多带 200 与 500
        let ts: Vec<u64> = w.iter().map(|p| p.0).collect();
        assert_eq!(ts, vec![200, 300, 400, 500]);
        // 不给窗口：原样
        assert_eq!(slice_window(&raw, None).len(), raw.len());
        // 空窗口（区间外）：返回空，而不是 panic
        assert!(slice_window(&raw, Some((10_000, 20_000))).is_empty());
    }

    #[test]
    fn downsample_handles_single_sample_buckets() {
        let raw: Vec<(u64, f64)> = (0..10u64).map(|i| (i, i as f64)).collect();
        let out = downsample(&raw, 1000);
        assert_eq!(out.len(), raw.len());
        for w in out.windows(2) {
            assert!(w[0].0 < w[1].0);
        }
    }

    #[test]
    fn same_open_file_matches_basename_case_insensitively() {
        assert!(same_open_file(".\\old.bin", "old.bin"));
        assert!(same_open_file("OLD.BIN", "old.bin"));
        assert!(same_open_file("sub/old.BIN", "old.bin"));
        assert!(same_open_file("sub\\old.bin", "old.bin"));
        assert!(!same_open_file("other.bin", "old.bin"));
        assert!(!same_open_file("", "old.bin"));
    }

    /// 正在解析的文件用规范化文件名比较：open 记录 `\.\old.bin` / `OLD.BIN` 时，
    /// 磁盘上的 old.bin 必须判为「正在被解析」：dry-run 列入候选并带 reason，真实清理不删除。
    #[test]
    fn clean_before_protects_open_file_with_normalized_name() {
        for recorded in [".\\old.bin", "OLD.BIN", "old.bin"] {
            let dir = temp_dir("clean-open");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("old.bin"), b"old").unwrap();
            let state = LogState::new(dir.clone());
            *state.current.lock().expect("current lock") = Some(Loaded {
                log: Arc::new(logparse::LogFile::default()),
                name: recorded.to_string(),
            });

            let cutoff = SystemTime::now() + Duration::from_secs(3600);
            // dry-run：列入候选，带「正在被解析」原因
            let out = clean_before(&state, cutoff, true, 30);
            let cand = out["candidates"].as_array().unwrap();
            assert_eq!(cand.len(), 1, "{recorded}: 应列入候选");
            assert_eq!(cand[0]["name"], "old.bin");
            assert_eq!(cand[0]["reason"], "正在被解析，跳过");
            assert!(dir.join("old.bin").exists());

            // 真实清理：不得删除正在解析的文件
            let out = clean_before(&state, cutoff, false, 30);
            assert_eq!(
                out["removed"].as_array().unwrap().len(),
                0,
                "{recorded}: 不能删正在解析的文件"
            );
            assert!(dir.join("old.bin").exists());
            let cand = out["candidates"].as_array().unwrap();
            assert_eq!(cand.len(), 1);
            assert_eq!(cand[0]["reason"], "正在被解析，跳过");

            // 手动删除同样拒绝并说明原因
            let del = delete_files(&state, &["old.bin".to_string()]);
            assert_eq!(del["removed"].as_array().unwrap().len(), 0);
            assert_eq!(del["failed"][0]["reason"], "文件正在被解析，先关掉它再删");
            assert!(dir.join("old.bin").exists());

            std::fs::remove_dir_all(&dir).ok();
        }
    }
}

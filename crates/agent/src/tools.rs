//! 工具实现。
//!
//! 每个工具只做一件事：把某个 crate 的确定性输出转成 JSON。
//! **这里不写业务判据** —— 判据在 logparse::analysis / tuning::analyze /
//! server::command_cmd，复制一份就会漂移。

use crate::{Ctx, Level, ToolResult, policy::Policy};
use serde_json::{Value, json};
use std::path::PathBuf;
use tuning::{Firmware, LogSlices};

/// 工具 -> 权限级。未列出的工具一律按 Dangerous 处理（失败即关闭）。
pub fn level_of(name: &str) -> Level {
    match name {
        "state.snapshot" | "link.status" | "vehicle.info" | "log.list" | "log.brief"
        | "log.series" | "tuning.analyze" | "param.search" | "param.get" => Level::Read,
        // 原生分析工具：15 个全部只读，不写飞控（判据在 logtools，这里只是分类）。
        n if crate::analysis::TOOL_IDS
            .iter()
            .any(|id| crate::analysis::mcp_name(id) == n) =>
        {
            Level::Read
        }
        "param.set" | "link.connect" | "link.disconnect" => Level::Write,
        // 会动执行器 / 让飞机移动 / 触发飞控动作
        "command.send" | "guided.goto" | "actuator.test" => Level::Dangerous,
        _ => Level::Dangerous,
    }
}

pub fn dispatch(ctx: &Ctx, name: &str, args: &Value) -> ToolResult {
    match name {
        "state.snapshot" => ToolResult::ok(&ctx.backend.snapshot()),
        "link.status" => ToolResult::ok(&ctx.backend.link_status()),
        "vehicle.info" => vehicle_info(ctx),
        "param.search" => param_search(ctx, args),
        "param.get" => param_get(ctx, args),
        "param.set" => param_set(ctx, args),
        "link.connect" => link_connect(ctx, args),
        "link.disconnect" => match ctx.backend.disconnect_link() {
            Ok(()) => ToolResult::ok(&json!({"status":"disconnecting"})),
            Err(e) => ToolResult::err(e),
        },
        "log.list" => log_list(ctx),
        "log.brief" => log_brief(args),
        "log.series" => log_series(args),
        "tuning.analyze" => tuning_analyze(ctx, args),
        "guided.goto" => guided_goto(ctx, args),
        "actuator.test" => actuator_test(ctx, args),
        "command.send" => command_send(ctx, args),
        // 15 个原生分析工具：统一交给 analysis::run，判据只在 logtools 一处。
        n if n.starts_with("analysis.") && crate::analysis::TOOL_IDS.contains(&&n[9..]) => {
            crate::analysis::run(ctx, &n[9..], args)
        }
        other => ToolResult::err(format!("未知工具 {other}")),
    }
}

// ---------------------------------------------------------------- 身份 / 参数

fn vehicle_info(ctx: &Ctx) -> ToolResult {
    let snap = ctx.backend.snapshot();
    match snap.get("vehicle") {
        Some(v) if !v.is_null() => ToolResult::ok(v),
        _ => ToolResult::ok(&json!({
            "available": false,
            "note": "还没收到 AUTOPILOT_VERSION（链路未连接或刚连上）。vehicle.info 每条链路只请求一次。"
        })),
    }
}

fn param_search(ctx: &Ctx, args: &Value) -> ToolResult {
    let Some(q) = args.get("query").and_then(|v| v.as_str()) else {
        return ToolResult::err("缺少参数 query");
    };
    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(20)
        .min(100) as usize;

    // 元数据优先（带单位与说明）；后端没有元数据时退化成「名字子串 + 当前值」
    let metas = ctx.backend.param_search_meta(q, limit);
    let values: std::collections::HashMap<String, f64> = ctx.backend.params().into_iter().collect();

    if !metas.is_empty() {
        let items: Vec<Value> = metas
            .into_iter()
            .map(|mut m| {
                if let Some(name) = m.get("name").and_then(|n| n.as_str()) {
                    if let Some(v) = values.get(name) {
                        m["value"] = json!(v);
                    }
                }
                m
            })
            .collect();
        return ToolResult::ok(&json!({ "count": items.len(), "params": items, "source": "meta" }));
    }

    let ql = q.to_lowercase();
    let all = ctx.backend.params();
    let mut hits: Vec<(&String, &f64)> = all
        .iter()
        .map(|(n, v)| (n, v))
        .filter(|(n, _)| n.to_lowercase().contains(&ql))
        .collect();
    hits.truncate(limit);
    let items: Vec<Value> = hits
        .into_iter()
        .map(|(n, v)| json!({"name": n, "value": v}))
        .collect();
    ToolResult::ok(&json!({
        "count": items.len(), "params": items, "source": "value-only",
        "note": "没有参数元数据（pdef 未加载）：只有名字与当前值"
    }))
}

fn param_get(ctx: &Ctx, args: &Value) -> ToolResult {
    let Some(names) = args.get("names").and_then(|v| v.as_array()) else {
        return ToolResult::err("缺少参数 names（字符串数组）");
    };
    let all: std::collections::HashMap<String, f64> = ctx.backend.params().into_iter().collect();
    let mut out = Vec::new();
    let mut missing = Vec::new();
    for n in names {
        let Some(name) = n.as_str() else { continue };
        let meta = ctx.backend.param_meta(name);
        match (all.get(name), meta) {
            (Some(v), Some(m)) => {
                let mut o = m;
                o["value"] = json!(v);
                out.push(o);
            }
            (Some(v), None) => out.push(json!({"name": name, "value": v})),
            (None, Some(m)) => out.push(m),
            (None, None) => missing.push(name.to_string()),
        }
    }
    ToolResult::ok(&json!({ "found": out, "missing": missing }))
}

fn param_set(ctx: &Ctx, args: &Value) -> ToolResult {
    let Some(name) = args.get("name").and_then(|v| v.as_str()) else {
        return ToolResult::err("缺少参数 name");
    };
    let Some(value) = args.get("value").and_then(|v| v.as_f64()) else {
        return ToolResult::err("缺少参数 value");
    };
    match ctx.backend.set_param(name, value as f32) {
        Ok(id) => ToolResult::ok(&json!({
            "status": "queued", "id": id, "name": name, "value": value,
            "next": "写入是异步的：用 param.get 回读确认，飞控说的话才算数"
        })),
        Err(e) => ToolResult::err(e),
    }
}

fn link_connect(ctx: &Ctx, args: &Value) -> ToolResult {
    let Some(src) = args.get("source").and_then(|v| v.as_str()) else {
        return ToolResult::err("缺少参数 source（tcp:/udp:/serial:）");
    };
    match ctx.backend.connect_link(src) {
        Ok(()) => ToolResult::ok(&json!({"status": "connecting", "source": src})),
        Err(e) => ToolResult::err(e),
    }
}

// ---------------------------------------------------------------- 曲线

fn log_series(args: &Value) -> ToolResult {
    let (Some(p), Some(msg), Some(field)) = (
        args.get("path").and_then(|v| v.as_str()),
        args.get("msg").and_then(|v| v.as_str()),
        args.get("field").and_then(|v| v.as_str()),
    ) else {
        return ToolResult::err("需要 path / msg / field 三个参数");
    };
    let path = resolve(p);
    let lf = match logparse::parse_any_file(&path) {
        Ok(l) => l,
        Err(e) => return ToolResult::err(format!("解析失败：{e}")),
    };
    let raw = lf.series(msg, field);
    if raw.is_empty() {
        // 给出候选，省一轮猜名字
        let names: Vec<String> = lf
            .message_counts()
            .into_iter()
            .filter(|(_, c)| *c > 0)
            .map(|(n, _)| n)
            .take(40)
            .collect();
        return ToolResult::err(format!(
            "日志里没有 {msg}.{field}。这份日志有的消息名（前 40 个）：{}",
            names.join(", ")
        ));
    }
    // 用 min() 而不是 first()：飞控重启会让 TimeUS 归零，文件顺序的首条
    // 未必是最小时间戳；用 first() 当基准会得到负的相对时间（被 saturating 成 0），
    // 于是任何 t0>0 的区间都查不到采样（实测踩过）。
    let t0 = raw.iter().map(|p| p.0).min().unwrap_or(0);
    let t0s = args.get("t0").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let t1s = args.get("t1").and_then(|v| v.as_f64()).unwrap_or(f64::MAX);
    let all: Vec<(f64, f64)> = raw
        .into_iter()
        .map(|(t, v)| (t.saturating_sub(t0) as f64 / 1e6, v))
        .collect();
    let t_end = all.iter().map(|p| p.0).fold(0.0f64, f64::max);
    let pts: Vec<(f64, f64)> = all
        .into_iter()
        .filter(|(t, _)| *t >= t0s && *t <= t1s)
        .collect();
    if pts.is_empty() {
        return ToolResult::err(format!(
            "区间 [{t0s}, {t1s}] 内没有采样；{msg}.{field} 实际覆盖 0..{t_end:.1} s"
        ));
    }
    // 降采样到 <=500 点：模型看形状够用，而且上下文不会爆
    let step = (pts.len() / 500).max(1);
    let sampled: Vec<Value> = pts
        .iter()
        .step_by(step)
        .map(|(t, v)| json!([(t * 100.0).round() / 100.0, (v * 1e4).round() / 1e4]))
        .collect();
    ToolResult::ok(&json!({
        "msg": msg, "field": field,
        "n_raw": pts.len(), "step": step,
        "t_unit": "s（相对该消息第一条）", "format": "[t, value]",
        "points": sampled,
    }))
}

// ---------------------------------------------------------------- 危险动作

fn guided_goto(ctx: &Ctx, args: &Value) -> ToolResult {
    let (Some(lat), Some(lon), Some(alt)) = (
        args.get("lat").and_then(|v| v.as_f64()),
        args.get("lon").and_then(|v| v.as_f64()),
        args.get("alt_m").and_then(|v| v.as_f64()),
    ) else {
        return ToolResult::err("需要 lat / lon / alt_m");
    };
    if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
        return ToolResult::err(format!("经纬度越界：{lat},{lon}"));
    }
    if !ctx.policy.dangerous_allowed() {
        match args.get("confirm_token").and_then(|v| v.as_str()) {
            Some(t) => {
                if let Err(e) = ctx.policy.consume(t, "guided.goto", args) {
                    return ToolResult::err(e);
                }
            }
            None => {
                let tok = match ctx.policy.issue("guided.goto", args) {
                    Ok(t) => t,
                    Err(e) => return ToolResult::err(e),
                };
                return ToolResult::ok(&json!({
                    "status": "confirm_required", "confirm_token": tok, "ttl_s": 60,
                    "target": {"lat": lat, "lon": lon, "alt_m": alt},
                    "message": "飞机会真的移动。确认目标坐标与高度后带回 confirm_token。"
                }));
            }
        }
    }
    match ctx.backend.guided_goto(lat, lon, alt as f32) {
        Ok(id) => ToolResult::ok(&json!({"status": "sent", "id": id})),
        Err(e) => ToolResult::err(e),
    }
}

fn actuator_test(ctx: &Ctx, args: &Value) -> ToolResult {
    let (Some(func), Some(val), Some(tmo)) = (
        args.get("function").and_then(|v| v.as_f64()),
        args.get("value").and_then(|v| v.as_f64()),
        args.get("timeout_s").and_then(|v| v.as_f64()),
    ) else {
        return ToolResult::err("需要 function / value / timeout_s");
    };
    if !(1000.0..=1200.0).contains(&func) {
        return ToolResult::err(format!(
            "function 必须在 1000..1200（1000 + 输出功能号），收到 {func}"
        ));
    }
    if !tmo.is_finite() || tmo <= 0.0 || tmo > 10.0 {
        return ToolResult::err(format!("timeout_s 必须在 (0, 10] 秒，收到 {tmo}"));
    }
    if ctx.backend.armed() {
        return ToolResult::err("已解锁：执行器测试必须在未解锁状态，先上锁");
    }
    if !ctx.policy.dangerous_allowed() {
        match args.get("confirm_token").and_then(|v| v.as_str()) {
            Some(t) => {
                if let Err(e) = ctx.policy.consume(t, "actuator.test", args) {
                    return ToolResult::err(e);
                }
            }
            None => {
                let tok = match ctx.policy.issue("actuator.test", args) {
                    Ok(t) => t,
                    Err(e) => return ToolResult::err(e),
                };
                return ToolResult::ok(&json!({
                    "status": "confirm_required", "confirm_token": tok, "ttl_s": 60,
                    "message": "会真的让电机转动。确认桨已拆、function 与 value 无误后带回 confirm_token。"
                }));
            }
        }
    }
    match ctx.backend.actuator(func as f32, val as f32, tmo as f32) {
        Ok(()) => ToolResult::ok(&json!({"status": "sent", "auto_stop_s": tmo})),
        Err(e) => ToolResult::err(e),
    }
}

// ---------------------------------------------------------------- 日志

fn resolve(p: &str) -> PathBuf {
    let pb = PathBuf::from(p);
    if pb.is_absolute() {
        pb
    } else {
        std::env::current_dir().unwrap_or_default().join(pb)
    }
}

fn log_list(ctx: &Ctx) -> ToolResult {
    let dir = ctx.backend.log_dir();
    let Ok(rd) = std::fs::read_dir(&dir) else {
        return ToolResult::err(format!("日志目录不存在：{}", dir.display()));
    };
    let mut items: Vec<Value> = Vec::new();
    for e in rd.flatten() {
        let p = e.path();
        let name = p
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        let ext = p
            .extension()
            .map(|s| s.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if !matches!(ext.as_str(), "bin" | "tlog" | "ulg" | "mcap") {
            continue;
        }
        let meta = e.metadata().ok();
        items.push(json!({
            "name": name,
            "mb": meta.as_ref().map(|m| (m.len() as f64 / 1_048_576.0 * 100.0).round() / 100.0),
            "path": p.display().to_string(),
        }));
    }
    items.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    ToolResult::ok(&json!({ "dir": dir.display().to_string(), "files": items }))
}

fn log_brief(args: &Value) -> ToolResult {
    let Some(p) = args.get("path").and_then(|v| v.as_str()) else {
        return ToolResult::err("缺少参数 path");
    };
    let path = resolve(p);
    let lf = match logparse::parse_any_file(&path) {
        Ok(l) => l,
        Err(e) => return ToolResult::err(format!("解析失败 {}：{e}", path.display())),
    };
    let b = logparse::brief(&lf, logparse::Budget::default());
    ToolResult::ok(&b.to_json())
}

/// 从日志切出姿态环与角速度环的 setpoint/actual 两对序列。
///
/// 单位与量纲的差异（DataFlash 是度、PX4 是四元数）由 logparse::mapping 负责，
/// 这里只挑字段名。
fn slices_from(lf: &logparse::LogFile, fw: Firmware) -> LogSlices {
    let roll_src = logparse::mapping::MAPPINGS
        .iter()
        .find(|m| m.target == "roll");
    let att_pv = roll_src
        .map(|m| logparse::mapping::series_of(lf, logparse::mapping::sources_for(lf, m)[0]))
        .unwrap_or_default();
    let att_sp: Vec<(u64, f64)> = match fw {
        Firmware::ArduPilot => lf.series("ATT", "DesRoll"),
        Firmware::Px4 => lf.series("vehicle_attitude_setpoint", "roll_body"),
    };
    let (rate_sp, rate_pv) = match fw {
        Firmware::ArduPilot => (lf.series("RATE", "RDes"), lf.series("RATE", "R")),
        Firmware::Px4 => (
            lf.series("vehicle_rates_setpoint", "roll"),
            lf.series("vehicle_angular_velocity", "xyz[0]"),
        ),
    };
    let shift = att_sp
        .first()
        .map(|p| p.0)
        .or_else(|| att_pv.first().map(|p| p.0))
        .unwrap_or(0);
    let to_s = |v: Vec<(u64, f64)>| -> Vec<(f64, f64)> {
        v.into_iter()
            .map(|(t, x)| (t.saturating_sub(shift) as f64 / 1e6, x))
            .collect()
    };
    LogSlices {
        att_sp: to_s(att_sp),
        att_pv: to_s(att_pv),
        rate_sp: to_s(rate_sp),
        rate_pv: to_s(rate_pv),
        axis: "roll",
    }
}

fn tuning_analyze(ctx: &Ctx, args: &Value) -> ToolResult {
    let fw = match args.get("firmware").and_then(|v| v.as_str()) {
        Some("px4") => Firmware::Px4,
        Some("ardupilot") => Firmware::ArduPilot,
        _ => ctx.backend.firmware(),
    };
    let live = ctx.backend.params();
    match args.get("log").and_then(|v| v.as_str()) {
        Some(p) => {
            let path = resolve(p);
            let lf = match logparse::parse_any_file(&path) {
                Ok(l) => l,
                Err(e) => return ToolResult::err(format!("解析失败 {}：{e}", path.display())),
            };
            /*
             * 参数优先用实时的，没有就用**日志里的 PARM 快照**。
             *
             * 这条回退很关键：飞后复盘时链路早断了，但日志里带着当时的参数表
             * （DataFlash 的 PARM / ULog 的 P 记录）。没有它，离线分析永远只能
             * 回一句「没有参数」—— 而那正是最需要调参建议的时候。
             */
            let params = if live.is_empty() {
                lf.params.clone()
            } else {
                live
            };
            if params.is_empty() {
                return ToolResult::err(
                    "参数为空：实时的没连上，这份日志里也没有参数快照（PARM / P 记录）",
                );
            }
            let s = slices_from(&lf, fw);
            let mut rep = tuning::analyze(fw, &params, Some(&s));
            if lf.params.len() == params.len() && !params.is_empty() {
                rep.warnings.push(format!(
                    "参数取自日志快照（{} 条），不是实时值",
                    params.len()
                ));
            }
            ToolResult::ok(&rep.to_json())
        }
        None => {
            if live.is_empty() {
                return ToolResult::err(
                    "没有参数：链路未连接或参数还没拉完。可以传 log 参数，用日志里的参数快照离线分析",
                );
            }
            let rep = tuning::analyze(fw, &live, None);
            ToolResult::ok(&rep.to_json())
        }
    }
}

// ---------------------------------------------------------------- 动作

fn command_send(ctx: &Ctx, args: &Value) -> ToolResult {
    let Some(cmd) = args.get("command").and_then(|v| v.as_u64()) else {
        return ToolResult::err("缺少参数 command");
    };
    let cmd = cmd as u16;
    let mut p = [0f32; 7];
    for (i, pv) in p.iter_mut().enumerate() {
        if let Some(v) = args.get(format!("param{}", i + 1)).and_then(|v| v.as_f64()) {
            *pv = v as f32;
        }
    }

    // 1) 已解锁时拒绝一切会改变推力/姿态的命令（最容易被忽略的一步）
    if ctx.backend.armed() && matches!(cmd, 209 | 241 | 42424 | 246) {
        return ToolResult::err(format!(
            "已解锁状态下拒绝执行 {cmd}（电机测试/校准/重启必须在未解锁时）"
        ));
    }

    // 2) 危险命令要令牌
    if Policy::needs_confirm(cmd) && !ctx.policy.dangerous_allowed() {
        match args.get("confirm_token").and_then(|v| v.as_str()) {
            Some(t) => {
                if let Err(e) = ctx.policy.consume(t, "command.send", args) {
                    return ToolResult::err(e);
                }
            }
            None => {
                let tok = match ctx.policy.issue("command.send", args) {
                    Ok(t) => t,
                    Err(e) => return ToolResult::err(e),
                };
                return ToolResult::ok(&json!({
                    "status": "confirm_required",
                    "confirm_token": tok,
                    "ttl_s": 60,
                    "message": "这条命令需要人工确认。把 confirm_token 原样带回并附上完全相同的参数才能执行。"
                }));
            }
        }
    }

    // 3) 白名单与串行约束由 Backend 负责（它持有 Hub）
    match ctx.backend.submit_command(cmd, p) {
        Ok(id) => ToolResult::ok(&json!({ "status": "queued", "id": id, "command": cmd })),
        Err(e) => ToolResult::err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_tools_are_dangerous() {
        assert_eq!(level_of("nope"), Level::Dangerous);
        assert_eq!(level_of("state.snapshot"), Level::Read);
        assert_eq!(level_of("command.send"), Level::Dangerous);
    }

    #[test]
    fn relative_path_resolves() {
        let p = resolve("data/logs/x.bin");
        assert!(p.is_absolute());
    }
}

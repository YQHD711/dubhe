//! 真实样本体检工具：打印消息种类/条数、前 3 条 ATT、解析耗时与异常统计。
//!
//! 用法：`cargo run -p logparse --example report -- <file.bin> [more.bin ...]`

use std::path::Path;

use logparse::{FieldValue, parse_file};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        eprintln!("用法: report <file.bin> [more.bin ...]");
        std::process::exit(2);
    }
    for path in &args {
        report(Path::new(path));
        println!();
    }
}

fn report(path: &Path) {
    println!("=== {} ===", path.display());
    let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let log = match parse_file(path) {
        Ok(l) => l,
        Err(e) => {
            println!("解析失败: {e}");
            return;
        }
    };

    let elapsed = log.elapsed.unwrap_or_default();
    let secs = elapsed.as_secs_f64().max(1e-9);
    println!(
        "文件大小: {:.2} MB ({} 字节)",
        size as f64 / 1_048_576.0,
        size
    );
    println!(
        "解析耗时: {:.3} ms  ({:.1} MB/s，{:.2} M 条记录/s)",
        elapsed.as_secs_f64() * 1000.0,
        size as f64 / secs / 1_048_576.0,
        log.record_count() as f64 / secs / 1e6
    );
    println!(
        "消息种类: FMT 定义 {} 种，实际有记录 {} 种",
        log.formats.len(),
        log.message_counts().len()
    );
    println!(
        "总记录数: {} (FMT {} + 数据 {})",
        log.record_count(),
        log.stats.fmt_records,
        log.stats.data_records
    );

    // DataFlash 里没有 "MOD"：模式切换消息的真名是 "MODE"。两个都列出来，
    // 免得报告里出现一个凭空消失的字段。（MAVLink 侧才叫 MOD 字段名 mode。）
    for name in ["ATT", "IMU", "GPS", "BAT", "MODE", "POS", "BARO", "RCIN"] {
        match log.format_by_name(name) {
            Some(f) => println!(
                "  {name:<5} {:>8} 条   type=0x{:02X}  格式串 {:<18} 长度 {:>3} 字段 {}",
                log.count_of(name),
                f.type_id,
                f.format,
                f.length,
                f.fields.len()
            ),
            None => println!("  {name:<5} (本文件没有这个 FMT)"),
        }
    }

    // 特殊消息的真实 type 号：任务书里写的 0x80/0x81/0x82 只是"约定俗成"，
    // 实际固件里 FMTU/PARM/UNIT/MULT 都是由 FMT 定义出来的，号段并不固定。
    let specials: Vec<String> = ["FMT", "FMTU", "PARM", "UNIT", "MULT", "MSG"]
        .iter()
        .filter_map(|n| log.format_by_name(n))
        .map(|f| format!("{}={:#04X}", f.name, f.type_id))
        .collect();
    println!("特殊消息 type: {}", specials.join(" "));

    // 每种消息的条数（全量，一行 4 列）
    println!("每种消息条数:");
    let counts = log.message_counts();
    for chunk in counts.chunks(4) {
        let line: Vec<String> = chunk.iter().map(|(n, c)| format!("{n:<6}{c:>7}")).collect();
        println!("  {}", line.join("   "));
    }

    // 前 3 条 ATT
    println!("前 3 条 ATT:");
    let att_id = log.format_by_name("ATT").map(|f| f.type_id);
    if let Some(id) = att_id {
        let rows: Vec<_> = log
            .messages
            .iter()
            .filter(|m| m.type_id == id)
            .take(3)
            .collect();
        for m in rows {
            let t_ms = m.time_us / 1000;
            let get = |n: &str| match log.field(m, n) {
                Some(FieldValue::F64(v)) => format!("{v:.2}"),
                Some(FieldValue::I64(v)) => format!("{v}"),
                Some(FieldValue::Bytes(_)) => "<bytes>".to_string(),
                None => "-".to_string(),
            };
            println!(
                "  time_boot_ms={:<8} Roll={:<10} Pitch={:<10} Yaw={:<10} (DesRoll={} DesPitch={} DesYaw={})",
                t_ms,
                get("Roll"),
                get("Pitch"),
                get("Yaw"),
                get("DesRoll"),
                get("DesPitch"),
                get("DesYaw")
            );
        }
    }

    // 字段名/列顺序抽查：证明字段名全部来自 FMT 的 Columns，而不是硬编码。
    // 三个样本里 ATT 的字段集合并不一样，正好检验"按 FMT 动态解析"。
    for name in ["ATT", "GPS", "BAT"] {
        if let Some(f) = log.format_by_name(name) {
            println!("{name} 列: {:?}", f.columns);
        }
    }
    // 数值合理性抽查：GPS 的 L 类型是 int32/1e7，若缩放错了这里会看到天文数字
    if let Some(m) = log
        .messages
        .iter()
        .find(|m| log.format_by_name("GPS").map(|f| f.type_id) == Some(m.type_id))
    {
        let g = |n: &str| log.field(m, n).and_then(|v| v.as_f64());
        println!(
            "GPS 首条: Lat={:?} Lng={:?} Alt={:?} NSats={:?} HDop={:?}",
            g("Lat"),
            g("Lng"),
            g("Alt"),
            g("NSats"),
            g("HDop")
        );
    }
    if let Some(m) = log
        .messages
        .iter()
        .find(|m| log.format_by_name("BAT").map(|f| f.type_id) == Some(m.type_id))
    {
        let g = |n: &str| log.field(m, n).and_then(|v| v.as_f64());
        println!(
            "BAT 首条: Volt={:?} Curr={:?} RemPct={:?}",
            g("Volt"),
            g("Curr"),
            g("RemPct")
        );
    }

    // 末条 ATT：用来看整段飞行姿态的量级（首条可能落在初始化阶段）
    if let Some(id) = att_id {
        if let Some(m) = log.messages.iter().rev().find(|m| m.type_id == id) {
            let g = |n: &str| log.field(m, n).and_then(|v| v.as_f64()).unwrap_or(f64::NAN);
            println!(
                "末条 ATT: time_boot_ms={} Roll={:.2} Pitch={:.2} Yaw={:.2}",
                m.time_us / 1000,
                g("Roll"),
                g("Pitch"),
                g("Yaw")
            );
        }
    }

    // 含 'Z'（char[64]）的格式：用来交叉验证 Z 的宽度确实是 64 而不是 32，
    // 因为宽度错了 length 就对不上，会被 has_problems() 抓出来
    let z_formats: Vec<&str> = log
        .formats
        .iter()
        .filter(|f| f.format.contains('Z'))
        .map(|f| f.name.as_str())
        .collect();
    if !z_formats.is_empty() {
        println!(
            "含 Z 的格式({} 个): {:?}",
            z_formats.len(),
            &z_formats[..z_formats.len().min(8)]
        );
    }

    // 时间序列抽查
    let roll = log.series("ATT", "Roll");
    if let Some((t, v)) = roll.first() {
        println!(
            "series(ATT, Roll): {} 点，首点 ({t} us, {v:.2})",
            roll.len()
        );
    }

    // 异常统计
    let s = &log.stats;
    println!(
        "异常统计: 失步丢弃 {} 字节(首次 @{} 字节 / 文件共 {} 字节), 未知 type {} 次, 截断 {} 次, 坏 FMT {} 次, 长度不一致 {} 条",
        s.resync_bytes,
        s.first_desync_at
            .map(|v| v.to_string())
            .unwrap_or_else(|| "-".into()),
        size,
        s.unknown_type,
        s.truncated,
        s.malformed_fmt,
        s.length_mismatch
    );
    let bad: Vec<&str> = log
        .formats
        .iter()
        .filter(|f| !f.length_is_consistent())
        .map(|f| f.name.as_str())
        .collect();
    if !bad.is_empty() {
        println!("长度不一致的格式: {bad:?}");
    }
    let unsupported: Vec<String> = log
        .formats
        .iter()
        .filter_map(|f| f.unsupported.map(|c| format!("{}('{}')", f.name, c)))
        .collect();
    if !unsupported.is_empty() {
        println!("含未知类型字符的格式: {unsupported:?}");
    }
}

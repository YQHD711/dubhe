//! .tlog 体检：cargo run -p logparse --example tlog_report -- <file.tlog>

use std::path::Path;

fn main() {
    let Some(path) = std::env::args().nth(1) else {
        eprintln!("用法: tlog_report <file.tlog>");
        std::process::exit(2);
    };
    let p = Path::new(&path);
    let t0 = std::time::Instant::now();
    let t = match logparse::tlog::parse_file(p) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("解析失败: {e}");
            std::process::exit(1);
        }
    };
    let dt = t0.elapsed();

    println!("=== {path} ===");
    println!(
        "文件大小: {} KB ({} 字节)",
        std::fs::metadata(p).map(|m| m.len() / 1024).unwrap_or(0),
        std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
    );
    println!("解析耗时: {:.2} ms", dt.as_secs_f64() * 1e3);
    println!("记录数: {}", t.entries.len());
    println!("尾部残留字节: {}（掉电截断是正常现象）", t.trailing_bytes);

    let counts = t.counts();
    println!("消息种类: {}", counts.len());
    for (name, n) in counts.iter().take(12) {
        println!("  {name:<20} {n} 条");
    }

    // 时间范围（Unix 微秒 → 相对秒）
    if let (Some(first), Some(last)) = (t.entries.first(), t.entries.last()) {
        let span = (last.time_us.saturating_sub(first.time_us)) as f64 / 1e6;
        println!("时间跨度: {:.2} s", span);
    }

    // 抽一条 ATTITUDE 看字段
    if let Some(e) = t.entries.iter().find(|e| e.name == "ATTITUDE") {
        println!(
            "ATTITUDE 字段: {:?}",
            e.fields.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>()
        );
        if let Some(roll) = e.fields.iter().find(|(k, _)| k == "roll") {
            println!("  首条 roll = {}（弧度，原始单位）", roll.1);
        }
    }
}

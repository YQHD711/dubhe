//! 打印日志里实际存在的消息与字段（写映射表之前先看事实）。
//!
//! 用法：cargo run -p logparse --example schema -- <file> [--msg=NAME]

use std::path::Path;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let only = args
        .iter()
        .position(|a| a.starts_with("--msg="))
        .map(|i| args[i].trim_start_matches("--msg=").to_string());
    for path in args.iter().filter(|a| !a.starts_with("--")) {
        let lf = match logparse::parse_any_file(Path::new(path)) {
            Ok(l) => l,
            Err(e) => {
                println!("{path}: {e}");
                continue;
            }
        };
        println!("=== {path} ===");
        for (name, count) in lf.message_counts() {
            let cols: Vec<String> = lf
                .format_by_name(&name)
                .map(|f| f.fields.iter().map(|x| x.name.clone()).collect())
                .unwrap_or_default();
            if let Some(m) = &only {
                if &name != m {
                    continue;
                }
            }
            println!("{name} x{count}: {}", cols.join(","));
        }
    }
}

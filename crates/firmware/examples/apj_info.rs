//! 打印一份 `.apj` 的摘要，并可选地与设备 `board_id` 对照。
//!
//! ```text
//! cargo run -p firmware --example apj_info -- <file.apj> [--expect-board 56]
//! ```
//!
//! 刷写前要看的三件事都在这里：board_id（会不会刷错板）、镜像大小（超过 flash 会失败）、
//! pad 之后的 CRC（刷完要和设备算的对上）。

use firmware::Apj;
use firmware::crc::flash_crc;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let path = args.first().cloned().unwrap_or_else(|| {
        eprintln!("用法: apj_info <file.apj> [--expect-board N] [--flash-size N]");
        std::process::exit(2);
    });
    let apj = Apj::from_path(std::path::Path::new(&path))?;
    let board = apj.board_id();
    println!("文件        : {path}");
    println!("board_id    : {board:?}");
    println!("format      : {}", apj.format());
    println!("版本/摘要   : {}", apj.summary());
    println!(
        "镜像大小    : {} 字节（{:.1} KB）",
        apj.image_len(),
        apj.image_len() as f64 / 1024.0
    );
    println!("USB VID:PID : {:?}", apj.usb_ids());
    if let Some(fs) = arg_num(&args, "--flash-size") {
        println!(
            "flash CRC   : 0x{:08x}（按 {fs} 字节补齐 0xFF）",
            flash_crc(&apj.image, fs as u32)
        );
    }
    if let Some(expect) = arg_num(&args, "--expect-board") {
        match board {
            Some(b) if b as u64 == expect => println!("校验        : OK（设备 board_id={expect}）"),
            Some(b) => {
                println!(
                    "校验        : **不匹配**！固件是 {b}，设备是 {expect} —— 这块板子不能刷这个固件"
                );
                std::process::exit(1);
            }
            None => println!("校验        : 固件没写 board_id（裸 bin），无法自动核对"),
        }
    }
    Ok(())
}

fn arg_num(args: &[String], key: &str) -> Option<u64> {
    let i = args.iter().position(|a| a == key)?;
    args.get(i + 1)?.parse().ok()
}

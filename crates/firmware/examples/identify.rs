//! 只读识别：在**不擦除、不写入**的前提下问 bootloader 它是谁。
//!
//! ```text
//! cargo run -p firmware --example identify -- COM9 [115200]
//! ```
//!
//! 做的事只有 `GET_SYNC` + `GET_DEVICE(1..4)`（+ 可选 `GET_VERSION` / `GET_CRC`），
//! 都是只读命令，**不会碰 flash**。

use std::time::Duration;

use firmware::{Bootloader, port};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let port_name = args.next().unwrap_or_else(|| {
        eprintln!("用法: identify <PORT> [BAUD] [--read-flash]");
        std::process::exit(2);
    });
    let baud: u32 = args.next().and_then(|s| s.parse().ok()).unwrap_or(115200);
    let read_flash = std::env::args().any(|a| a == "--read-flash");

    println!("打开 {port_name} @ {baud}");
    let io = port::open(&port_name, baud)?;
    let mut bl = Bootloader::new(io);

    println!("GET_SYNC（最多 20 次）…");
    if let Err(e) = bl.sync(20) {
        println!("  没有 bootloader 应答：{e}");
        println!("  说明：设备可能正常运行着固件（bootloader 只在重启瞬间/按 BOOT 时存在），");
        println!("        或者这个串口根本不是飞控。");
        return Ok(());
    }
    println!("  同步成功：设备在 bootloader 里");

    let info = bl.identify()?;
    println!("---- bootloader 自报 ----");
    println!("  bl_rev      : {}", info.bl_rev);
    println!("  board_id    : {}", info.board_id);
    println!("  board_rev   : {}", info.board_rev);
    println!(
        "  flash_size  : {} 字节（{:.1} KB）",
        info.flash_size,
        info.flash_size as f64 / 1024.0
    );
    if let Some(v) = bl.version_string() {
        println!("  BL 版本字符串: {v:?}");
    }

    // READ_MULTI 默认不发：PX4 的 bootloader 没有实现它，
    // 实测发过去设备会复位、USB 重新枚举。
    if read_flash {
        println!("---- 试探 flash 头部（显式开启）----");
        match bl.read_multi(252) {
            Ok(head) => {
                if head.iter().all(|b| *b == 0xFF) {
                    println!("  头部全是 0xFF：flash 已擦除，无法判断原机型");
                } else {
                    let txt: String = head
                        .iter()
                        .map(|b| {
                            if (0x20..0x7f).contains(b) {
                                *b as char
                            } else {
                                '.'
                            }
                        })
                        .collect();
                    println!("  头部 ASCII: {txt}");
                }
            }
            Err(e) => println!("  读不回来（{e}）"),
        }
    }

    let blank = firmware::crc::flash_crc(&[], info.flash_size);
    println!("---- 现有 flash 指纹（只读）----");
    println!("  空白片 CRC  : 0x{blank:08x}");
    match bl.read_crc(Duration::from_secs(30)) {
        Ok(c) if c == blank => println!("  设备 CRC    : 0x{c:08x} → **flash 是空的**"),
        Ok(c) => println!("  设备 CRC    : 0x{c:08x} → 里面已经有一份固件"),
        Err(e) => println!("  读 CRC 失败：{e}"),
    }
    println!("---- 以上皆为只读，flash 未被改动 ----");
    Ok(())
}

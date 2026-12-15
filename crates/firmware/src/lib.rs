//! firmware —— ArduPilot / PX4 固件的**获取**与**刷写**。
//!
//! 这个 crate 之前是 README 的「硬边界」：固件刷写交给 Mission Planner。
//! 现在的取舍变了（见 docs/DECISIONS.md D-014），但边界仍然要写清楚：
//!
//! | 做 | 不做 |
//! |---|---|
//! | ArduPilot / PX4 的 `apj`、`.px4`、裸 `.bin`（指定起始地址） | 各厂家的私有 DFU 工具链 |
//! | 经典 bootloader 协议（`opcode/data/EOC`，AP_Bootloader 与 PX4 BL 共用） | SWD / JTAG 烧写 |
//! | 直连串口（USB CDC / UART），可先重启进 BL；原生 USB DFU / STM32 DfuSe（`dfu*` 模块，nusb，不依赖浏览器 WebUSB） | 通过 libusb 的 DFU、浏览器 WebUSB、各厂家的私有 DFU 工具链 |
//! | 先备份、后校验 CRC、可取消 | 「恢复出厂」这类没有回滚路径的操作 |
//!
//! ## 协议来源
//!
//! 协议不是猜的，逐条对过上游源码：
//!
//! * `ArduPilot/Tools/AP_Bootloader/bl_protocol.cpp` —— 帧格式与状态码
//! * `ArduPilot/Tools/scripts/uploader.py` —— 主机侧擦/写/CRC 顺序与 APJ 解析
//! * `PX4/PX4-Autopilot/platforms/nuttx/src/bootloader/common/bl.c` —— 同一套协议
//!
//! 关键事实（`bl.rs` 与 `apj.rs` 的测试里有断言）：
//!
//! * 命令帧 `[opcode][<data>]0x20(EOC)`，应答帧 `[<data>]0x12(INSYNC)0x10(OK)`
//! * `PROG_MULTI` 的长度是 **1 字节**，协议上限 `PROTO_PROG_MULTI_MAX = 64`
//! * `GET_CRC` 返回 `crc32_small(image, state=0)`，镜像按 **flash 总大小** 用 `0xFF`
//!   补齐到 4 字节边界（不是按镜像长度补齐）
//! * APJ 的 `image` 是 `base64(zlib(binary))`，**不是** hex 文本
//!
//! ## 为什么下载器自己写
//!
//! 见 `source.rs` 的头注释：国内的失败模式不是「下不动」，而是
//! 「单连接 30–80 KB/s，换一个源立刻快十倍」。所以是**多源竞速 + Range 分片并发**，
//! 而不是一次 `GET` 到底。

pub mod apj;
pub mod bl;
pub mod crc;
pub mod dfu;
pub mod dfu_image;
pub mod dfu_service;
// nusb 0.2.9 没有 Android 的 list_devices（usbfs/WinUSB 后端只在桌面）：Android 目标只用协议层/模拟。
#[cfg(all(feature = "usb", not(target_os = "android")))]
pub mod dfu_usb;
pub mod dfuse;
pub mod manifest;
pub mod mock;
pub mod port;
pub mod px4_index;
pub mod service;
pub mod source;

pub use apj::{Apj, ApjError};
pub use bl::{BlError, BlInfo, Bootloader};
pub use dfu::{
    DfuCancel, DfuDevice, DfuError, DfuOptions, DfuProgress, DfuState, DfuStatus,
    DfuStatusResponse, DfuTransport, ManifestOutcome, TransportError,
};
pub use dfu_service::{DfuFlashRequest, DfuManager, DfuReport};
pub use dfuse::{DfuSe, MemoryInfo, MemorySegment};
pub use manifest::{Manifest, ManifestEntry};
pub use service::{FirmwareService, FirmwareState, FlashRequest, FlashStage, StageEvent};
pub use source::{DlError, Downloaded, Downloader, Mirror};

/// 全局任务号计数器：串口刷写（`service.rs`）与 USB DFU（`dfu_service.rs`）共用，
/// 保证 `firmware.progress` 的 `execution` 单调递增（前端据此丢弃迟到帧）。
pub(crate) fn next_execution() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

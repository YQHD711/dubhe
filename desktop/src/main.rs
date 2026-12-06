//! 桌面入口。逻辑在 lib.rs（Android 要求 crate 有 lib 目标）。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    rgcs_desktop_lib::run()
}

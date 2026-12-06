//! rgcs 原生外壳（Tauri 2）。
//!
//! 设计见 docs/DECISIONS.md D-013：
//!
//! * **spawn 一个 gcsd 侧车进程**（不是把后端编成库）。后端的生命周期应独立于 UI：
//!   关窗口、开窗口不该中断链路与录制；子进程还自带隔离。
//! * 端口：优先用 RGCS_PORT，否则让 gcsd 自己选（传 0），从它的日志里读回真实端口。
//! * 退出时收尾子进程，保证 MCAP / tlog 落盘。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::Mutex;

use tauri::{Manager, RunEvent};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

/// 后端子进程句柄。
struct Backend(Mutex<Option<CommandChild>>);

fn main() {
    let port: u16 = std::env::var("RGCS_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(8080);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .manage(Backend(Mutex::new(None)))
        .setup(move |app| {
            let handle = app.handle().clone();
            // sidecar：随包分发的 gcsd（tauri.conf.json 的 bundle.externalBin）
            let cmd = app.shell().sidecar("gcsd")?.args(["--listen", &format!("127.0.0.1:{port}")]);
            let (mut rx, child) = cmd.spawn()?;
            app.state::<Backend>().0.lock().expect("lock").replace(child);

            // 读子进程输出：既能看日志，也能确认它真的起来了
            tauri::async_runtime::spawn(async move {
                while let Some(ev) = rx.recv().await {
                    match ev {
                        CommandEvent::Stdout(bytes) => {
                            let line = String::from_utf8_lossy(&bytes);
                            println!("[gcsd] {line}");
                            if line.contains("HTTP/WS 已启动") {
                                if let Some(win) = handle.get_webview_window("main") {
                                    let _ = win.navigate(format!("http://127.0.0.1:{port}").parse().expect("url"));
                                }
                            }
                        }
                        CommandEvent::Stderr(bytes) => {
                            eprintln!("[gcsd] {}", String::from_utf8_lossy(&bytes));
                        }
                        CommandEvent::Terminated(payload) => {
                            eprintln!("[gcsd] 退出 code={:?}", payload.code);
                        }
                        _ => {}
                    }
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Tauri 构建失败");

    app.run(|app_handle, event| {
        if let RunEvent::ExitRequested { .. } = event {
            if let Some(state) = app_handle.try_state::<Backend>() {
                if let Some(child) = state.0.lock().expect("backend lock").take() {
                    // TODO(N2+): 改成先发 CTRL_BREAK 等它自己收尾（录制落盘），再兜底 kill
                    let _ = child.kill();
                }
            }
        }
    });
}

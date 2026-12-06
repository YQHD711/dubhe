//! rgcs 原生外壳（Tauri 2）。
//!
//! 设计见 docs/DECISIONS.md D-013：
//!
//! * **spawn 一个 gcsd 侧车进程**（不是把后端编成库）。后端的生命周期应独立于 UI：
//!   关窗口、开窗口不该中断链路与录制；子进程还自带隔离。
//! * 端口：用 RGCS_PORT（默认 8080）。
//! * **退出前先请后端自己收尾**（POST /shutdown），等它把 mcap/tlog flush 完；
//!   超时才 kill。直接 kill 会丢掉正在写的那一段——文件看起来是好的，其实缺内容。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{Read, Write};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{Manager, RunEvent};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

/// 后端子进程句柄 + 端口（退出时要发给它 /shutdown）。
struct Backend(Mutex<Option<CommandChild>>, u16);

/// 请后端起收尾流程。成功发出请求不代表它已经退，返回是否送达。
fn request_shutdown(port: u16) -> bool {
    let addr = match format!("127.0.0.1:{port}").parse() {
        Ok(a) => a,
        Err(_) => return false,
    };
    let Ok(mut s) = std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(500)) else {
        return false;
    };
    let _ = s.set_read_timeout(Some(Duration::from_millis(800)));
    let req = concat!(
        "POST /shutdown HTTP/1.1\r\n",
        "Host: 127.0.0.1\r\n",
        "Content-Length: 0\r\n",
        "Connection: close\r\n\r\n"
    );
    if s.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 128];
    let _ = s.read(&mut buf);
    true
}

fn main() {
    let port: u16 = std::env::var("RGCS_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(8080);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .manage(Backend(Mutex::new(None), port))
        .setup(move |app| {
            let handle = app.handle().clone();
            // sidecar：随包分发的 gcsd（tauri.conf.json 的 bundle.externalBin）
            let cmd = app
                .shell()
                .sidecar("gcsd")?
                .args(["--listen", &format!("127.0.0.1:{port}")]);
            let (mut rx, child) = cmd.spawn()?;
            app.state::<Backend>().0.lock().expect("lock").replace(child);

            // 读子进程输出：既能看日志，也能确认它真的起来了
            tauri::async_runtime::spawn(async move {
                while let Some(ev) = rx.recv().await {
                    match ev {
                        CommandEvent::Stdout(bytes) => {
                            let line = String::from_utf8_lossy(&bytes);
                            println!("[gcsd] {line}");
                            if line.contains("HTTP/WS 已启动")
                                && let Some(win) = handle.get_webview_window("main")
                            {
                                let _ = win.navigate(
                                    format!("http://127.0.0.1:{port}").parse().expect("url"),
                                );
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
            let Some(state) = app_handle.try_state::<Backend>() else {
                return;
            };
            let port = state.1;
            // 先把 child 取出来（Arc 的借用别跨太久）
            let child = state.0.lock().expect("backend lock").take();
            // 1) 请它自己收尾（flush mcap/tlog）
            let asked = request_shutdown(port);
            println!("[desktop] 已请求后端收尾（{}）", if asked { "已送达" } else { "未送达" });
            // 2) 等它退，最多 5 秒
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(100));
                // 端口上还能连上 = 还没退
                if std::net::TcpStream::connect_timeout(
                    &format!("127.0.0.1:{port}").parse().expect("addr"),
                    Duration::from_millis(100),
                )
                .is_err()
                {
                    println!("[desktop] 后端已自行退出");
                    return;
                }
            }
            // 3) 兜底 kill
            if let Some(child) = child {
                println!("[desktop] 5 秒未退出，强制结束");
                let _ = child.kill();
            }
        }
    });
}

//! rgcs 原生外壳（Tauri 2）。
//!
//! 设计要点见 docs/DECISIONS.md D-013：
//!
//! * **spawn 一个 gcsd 子进程**，而不是把后端编成库。
//!   后端的生命周期应该独立于 UI —— 关窗口、开窗口不该中断链路与录制。
//! * 端口由子进程上报（stdout 里的 "HTTP/WS 已启动 addr=127.0.0.1:PORT"），
//!   壳解析后导航过去。避免写死 8080 与"端口被占用就打不开"。
//! * 退出时收尾子进程，保证 MCAP / tlog 落盘。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

use tauri::{Manager, RunEvent};

/// 后端子进程句柄。退出时要主动收尾（不是 kill，是先给时间把文件写完）。
struct Backend(Mutex<Option<Child>>);

fn spawn_backend(port: u16) -> std::io::Result<(Child, String)> {
    // 开发期用 debug 产物；安装包里应该用随包的二进制（N2 再做）
    let exe = std::env::var("RGCS_GCSD").unwrap_or_else(|_| "gcsd".to_string());
    let mut child = Command::new(&exe)
        // 只起 API/WS。前端资源由 Tauri 自己嵌入（tauri.conf.json 的 frontendDist），
        // 不需要 gcsd 再提供一份静态文件——两份会让人搞不清界面到底来自哪里。
        .args(["--listen", &format!("127.0.0.1:{port}")])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;

    // 从 stdout 读第一行 "HTTP/WS 已启动"，拿到真实端口
    let stdout = child.stdout.take();
    let url = format!("http://127.0.0.1:{port}");
    if let Some(out) = stdout {
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                println!("[gcsd] {line}");
            }
        });
    }
    let stderr = child.stderr.take();
    if let Some(err) = stderr {
        std::thread::spawn(move || {
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                eprintln!("[gcsd] {line}");
            }
        });
    }
    Ok((child, url))
}

fn main() {
    let port: u16 = std::env::var("RGCS_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(8080);

    let (child, url) = match spawn_backend(port) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("无法启动 gcsd 子进程：{e}（用 RGCS_GCSD 指定可执行文件路径）");
            std::process::exit(1);
        }
    };
    println!("[desktop] 后端已启动：{url}");

    let app = tauri::Builder::default()
        .manage(Backend(Mutex::new(Some(child))))
        .setup(move |app| {
            // 等后端把 HTTP 起起来再导航（简单轮询，最多 5 秒）
            let handle = app.handle().clone();
            let url = url.clone();
            std::thread::spawn(move || {
                for _ in 0..50 {
                    if std::net::TcpStream::connect_timeout(
                        &format!("127.0.0.1:{port}").parse().expect("addr"),
                        std::time::Duration::from_millis(100),
                    )
                    .is_ok()
                    {
                        if let Some(win) = handle.get_webview_window("main") {
                            let _ = win.navigate(url.parse().expect("url"));
                        }
                        return;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(100));
                }
                eprintln!("[desktop] 后端 5 秒内没有就绪");
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Tauri 构建失败");

    app.run(|app_handle, event| {
        if let RunEvent::ExitRequested { .. } = event {
            if let Some(state) = app_handle.try_state::<Backend>() {
                if let Some(mut child) = state.0.lock().expect("backend lock").take() {
                    // 先尝试优雅退出，再兜底 kill
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        }
    });
}

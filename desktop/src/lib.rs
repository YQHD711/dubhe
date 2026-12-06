//! rgcs 外壳的核心逻辑。
//!
//! **为什么要有 lib 目标**：Tauri 的 Android 构建要求 crate 有 `[lib]`
//! （Android 通过 JNI 加载 .so，没有 bin 的概念）。所以逻辑放这里，
//! `main.rs` 只是薄薄一层调用。

use std::sync::Mutex;

use tauri::{Manager, RunEvent};

#[cfg(desktop)]
use std::io::{Read, Write};
#[cfg(desktop)]
use std::time::{Duration, Instant};
#[cfg(desktop)]
use tauri_plugin_shell::process::CommandEvent;
#[cfg(desktop)]
use tauri_plugin_shell::ShellExt;

/// 后端子进程句柄（仅桌面）。
pub struct Backend(Mutex<Option<BackendChild>>, u16);

#[cfg(desktop)]
type BackendChild = tauri_plugin_shell::process::CommandChild;
#[cfg(mobile)]
type BackendChild = ();

/// 请后端起收尾流程（仅桌面）。
#[cfg(desktop)]
fn request_shutdown(port: u16) -> bool {
    let Ok(addr) = format!("127.0.0.1:{port}").parse() else {
        return false;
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

/// 启动外壳。桌面与移动端共用。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let port: u16 = std::env::var("RGCS_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(8080);

    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_shell::init());

    let app = builder
        .manage(Backend(Mutex::new(None), port))
        .setup(move |app| {
            #[cfg(desktop)]
            {
                let handle = app.handle().clone();
                let cmd = app
                    .shell()
                    .sidecar("gcsd")?
                    .args(["--listen", &format!("127.0.0.1:{port}")]);
                let (mut rx, child) = cmd.spawn()?;
                app.state::<Backend>().0.lock().expect("lock").replace(child);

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
            }
            #[cfg(mobile)]
            {
                // TODO(N3.1): 移动端不能 exec 二进制，必须把 gcsd 编成库同进程运行。
                // 现在先让外壳能编译、能装、能显示 UI，数据层留空并明确提示。
                let _ = app;
                eprintln!("[mobile] 后端尚未集成（N3.1）：界面可显示，但没有数据源");
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Tauri 构建失败");

    app.run(|app_handle, event| {
        #[cfg(desktop)]
        if let RunEvent::ExitRequested { .. } = event {
            let Some(state) = app_handle.try_state::<Backend>() else {
                return;
            };
            let port = state.1;
            let child = state.0.lock().expect("lock").take();
            let asked = request_shutdown(port);
            println!("[desktop] 已请求后端收尾（{}）", if asked { "已送达" } else { "未送达" });
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(100));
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
            if let Some(child) = child {
                println!("[desktop] 5 秒未退出，强制结束");
                let _ = child.kill();
            }
        }
        #[cfg(mobile)]
        let _ = (&app_handle, &event);
    });
}

//! rgcs 外壳的核心逻辑。
//!
//! **为什么要有 lib 目标**：Tauri 的 Android 构建要求 crate 有 `[lib]`
//! （Android 通过 JNI 加载 .so，没有 bin 的概念）。所以逻辑放这里，
//! `main.rs` 只是薄薄一层调用。

use std::sync::Mutex;

use tauri::Manager;
#[cfg(desktop)]
use tauri::RunEvent;

#[cfg(desktop)]
use std::io::{Read, Write};
#[cfg(desktop)]
use std::time::{Duration, Instant};
#[cfg(desktop)]
use tauri_plugin_shell::ShellExt;
#[cfg(desktop)]
use tauri_plugin_shell::process::CommandEvent;

/// 后端子进程句柄（仅桌面）。
///
/// 移动端后端同进程运行，这两个字段用不上——但结构体本身还要 manage 进 Tauri 状态，
/// 所以保留并用 allow(dead_code) 说明原因。
#[cfg_attr(mobile, allow(dead_code))]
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
                //
                // **必须显式传 `--web` 的绝对路径。**
                //
                // gcsd 的默认值是相对路径 `web/dist`，它相对的是 **gcsd 进程的 cwd**——
                // 而 sidecar 的 cwd 是 desktop/ 目录，于是它去找 `desktop/web/dist`，
                // 那里什么都没有，Tauri 窗口拿到 HTTP 404「找不到此 127.0.0.1 页」。
                //
                // 开发模式下仓库根就是 `desktop/..`；打包后资源被复制到 Tauri 的
                // resource 目录（见 tauri.conf.json 的 bundle.resources）。
                let web_dir = std::env::var("RGCS_WEB_DIR").ok().or_else(|| {
                    for cand in ["../web/dist", "web/dist"] {
                        if let Ok(abs) = std::fs::canonicalize(cand) {
                            if abs.is_dir() {
                                return Some(abs.to_string_lossy().to_string());
                            }
                        }
                    }
                    app.path()
                        .resolve("web", tauri::path::BaseDirectory::Resource)
                        .ok()
                        .filter(|p| p.is_dir())
                        .map(|p| p.to_string_lossy().to_string())
                });

                //
                // **数据目录也必须显式传。**
                //
                // gcsd 里所有 data 路径（providers.yaml / tiles 缓存 / 日志 / 参数表）
                // 原本都相对进程 cwd，而 sidecar 的 cwd 是 `desktop/`：于是它去
                // `desktop/data/` 找 providers.yaml —— 找不到就整块瓦片代理不启用，
                // 地图直接空白；瓦片缓存也落在另一个目录，跟命令行版互不相干。
                //
                // 解析顺序：环境变量 > 仓库根的 data/（开发模式，与命令行版共享同一份
                // 缓存）> 用户数据目录（打包后）。
                let data_dir = std::env::var("RGCS_DATA_DIR").ok().or_else(|| {
                    for cand in ["../data", "data"] {
                        if let Ok(abs) = std::fs::canonicalize(cand) {
                            if abs.join("providers.yaml").is_file() {
                                return Some(abs.to_string_lossy().to_string());
                            }
                        }
                    }
                    app.path()
                        .app_data_dir()
                        .ok()
                        .map(|p| p.join("data").to_string_lossy().to_string())
                });

                let mut cmd = app
                    .shell()
                    .sidecar("gcsd")?
                    .args(["--listen", &format!("127.0.0.1:{port}")]);
                if let Some(dir) = &data_dir {
                    println!("[tauri] 数据目录 {dir}");
                    cmd = cmd.args(["--data-dir", dir]);
                }
                if let Some(dir) = web_dir {
                    cmd = cmd.args(["--web", &dir]);
                } else {
                    eprintln!("[tauri] 找不到 web/dist，界面会是 404");
                }
                let (mut rx, child) = cmd.spawn()?;
                app.state::<Backend>()
                    .0
                    .lock()
                    .expect("lock")
                    .replace(child);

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
                // 移动端不能 exec 二进制，后端**同进程**跑。
                // 用独立线程 + 自己的 runtime：gcsd::run 是长驻的，会一直 await serve，
                // 不能占用 Tauri 主线程。
                let data_dir = app
                    .path()
                    .app_data_dir()
                    .unwrap_or_else(|_| std::path::PathBuf::from("."));
                let _ = std::fs::create_dir_all(&data_dir);
                let cfg = gcsd::RunConfig {
                    source: std::env::var("RGCS_SOURCE")
                        .unwrap_or_else(|_| "udpin:0.0.0.0:14550".to_string()),
                    synth: std::env::var("RGCS_SYNTH").is_ok(),
                    listen: format!("127.0.0.1:{port}").parse()?,
                    web: data_dir.join("web"),
                    token: None,
                    push_hz: 20.0,
                    reconnect_delay: 3.0,
                    log_dir: Some(data_dir.join("logs")),
                    record_tlog: None,
                    record: None,
                    foxglove_listen: None,
                    // pdef 在移动端需要有地方放；先允许缺失（遥测不受影响）
                    no_params: std::env::var("RGCS_NO_PARAMS").is_ok(),
                    // 数据目录：Android 上就是 app_data_dir 下面（tiles / logs / pdef 都在里头）
                    data_dir: data_dir.clone(),
                    // None = 用 <data_dir>/apm.pdef.xml
                    pdef: None,
                    px4_meta: None,
                };
                let nav = format!("http://127.0.0.1:{port}");
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    let rt = match tokio::runtime::Builder::new_multi_thread()
                        .enable_all()
                        .build()
                    {
                        Ok(rt) => rt,
                        Err(e) => {
                            eprintln!("[mobile] 无法创建 tokio runtime: {e}");
                            return;
                        }
                    };
                    // 等端口起来再导航（gcsd::run 不返回，所以另起一个线程探测）
                    let nav_handle = handle.clone();
                    std::thread::spawn(move || {
                        for _ in 0..100 {
                            if std::net::TcpStream::connect_timeout(
                                &format!("127.0.0.1:{port}").parse().expect("addr"),
                                std::time::Duration::from_millis(100),
                            )
                            .is_ok()
                            {
                                if let Some(win) = nav_handle.get_webview_window("main")
                                    && win
                                        .eval(&format!("window.location.replace('{nav}')"))
                                        .is_ok()
                                {
                                    return;
                                }
                                return;
                            }
                            std::thread::sleep(std::time::Duration::from_millis(100));
                        }
                        eprintln!("[mobile] 后端 10 秒内没起来");
                    });
                    if let Err(e) = rt.block_on(gcsd::run(cfg)) {
                        eprintln!("[mobile] 后端退出：{e}");
                    }
                });
                let _ = handle;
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
            println!(
                "[desktop] 已请求后端收尾（{}）",
                if asked { "已送达" } else { "未送达" }
            );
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

//! 把 server 的 Hub 接成 agent::Backend。
//!
//! ## 为什么要缓存
//!
//! agent::Backend 是**同步** trait（工具调用是普通函数，不是 async），
//! 而 Hub 的快照与解锁状态是 async（要拿 tokio Mutex）。在 async 上下文里
//! block_on 会直接死锁，所以这里起一个 100 ms 的后台任务把两个值刷新进
//! 普通 Mutex / Atomic，工具侧只读缓存。
//!
//! 100 ms 的依据：遥测帧本来就是 10 Hz 推的，比这更快的快照没有意义，
//! 而工具是给人提问用的，延迟 100 ms 无感。

use agent::Backend;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tuning::Firmware;

struct Cache {
    snap: Mutex<Value>,
    link: Mutex<Value>,
    armed: AtomicBool,
}

pub struct HubBackend {
    hub: Arc<server::hub::Hub>,
    params: Option<params::ParamsHandle>,
    log_dir: PathBuf,
    cache: Arc<Cache>,
}

impl Backend for HubBackend {
    fn snapshot(&self) -> Value {
        self.cache
            .snap
            .lock()
            .map(|v| v.clone())
            .unwrap_or_else(|e| e.into_inner().clone())
    }

    fn params(&self) -> Vec<(String, f64)> {
        match &self.params {
            None => Vec::new(),
            Some(h) => h
                .snapshot_values()
                .into_iter()
                .map(|p| (p.name, p.value as f64))
                .collect(),
        }
    }

    /// 从参数名反推固件家族：两家的角速度环 P 参数名互斥。
    fn firmware(&self) -> Firmware {
        let names: Vec<String> = match &self.params {
            None => Vec::new(),
            Some(h) => h.snapshot_values().into_iter().map(|p| p.name).collect(),
        };
        if names.iter().any(|n| n == "ATC_ANG_RLL_P") {
            Firmware::ArduPilot
        } else if names.iter().any(|n| n == "MC_ROLL_P") {
            Firmware::Px4
        } else {
            Firmware::ArduPilot
        }
    }

    fn link_status(&self) -> Value {
        self.cache
            .link
            .lock()
            .map(|v| v.clone())
            .unwrap_or_else(|e| e.into_inner().clone())
    }

    /// 白名单与串行约束全在 Hub（command_cmd::ALLOWED）里，这里只转发。
    fn submit_command(&self, command: u16, params: [f32; 7]) -> Result<u64, String> {
        self.hub.submit_command(command, params)
    }

    fn armed(&self) -> bool {
        self.cache.armed.load(Ordering::Relaxed)
    }

    fn log_dir(&self) -> PathBuf {
        self.log_dir.clone()
    }

    /// 写参数：Hub 里有串行队列（一次一条在途），这里只转发。
    fn set_param(&self, name: &str, value: f32) -> Result<u64, String> {
        self.hub.submit_param_write(name.to_string(), value)
    }

    fn param_meta(&self, name: &str) -> Option<Value> {
        let idx = self.params.as_ref()?.snapshot_meta();
        idx.get(name).map(meta_json)
    }

    fn param_search_meta(&self, q: &str, limit: usize) -> Vec<Value> {
        let Some(idx) = self.params.as_ref().map(|h| h.snapshot_meta()) else {
            return Vec::new();
        };
        idx.search(q, limit).into_iter().map(meta_json).collect()
    }

    fn connect_link(&self, source: &str) -> Result<(), String> {
        self.hub
            .switch_link(source.to_string())
            .map_err(|e| e.to_string())
    }

    fn disconnect_link(&self) -> Result<(), String> {
        self.hub.disconnect_link().map_err(|e| e.to_string())
    }

    fn guided_goto(&self, lat: f64, lon: f64, alt_m: f32) -> Result<u64, String> {
        // 模式校验在 Hub 里（guided_cmd 判定哪些模式接受位置目标）：
        // 非 GUIDED 下飞控会静默忽略，这里不能假装成功。
        self.hub
            .submit_guided(server::guided_cmd::GotoTarget {
                lat_deg: lat,
                lon_deg: lon,
                alt_m,
            })
            .map(|_| 0u64)
    }

    fn actuator(&self, function: f32, value: f32, timeout_s: f32) -> Result<(), String> {
        self.hub
            .submit_actuator(server::actuator_cmd::ActuatorTest {
                function,
                value,
                timeout_s,
            })
    }
}

/// ParamMeta -> JSON。只挑对模型有用、且不会让它误读的字段：
/// 位掩码与枚举一起给，否则「EK3_ENABLE=5」这种值它没法解释。
fn meta_json(m: &params::ParamMeta) -> Value {
    let range = m.range.map(|r| json!({"min": r.min, "max": r.max}));
    json!({
        "name": m.name,
        "human": m.human_name,
        "doc": m.documentation,
        "unit": m.units,
        "range": range,
        "increment": m.increment,
        "bitmask": m.bitmask.iter().map(|(b, t)| json!({"bit": b, "text": t})).collect::<Vec<_>>(),
        "values": m.values.iter().map(|(v, t)| json!({"v": v, "text": t})).collect::<Vec<_>>(),
    })
}

/// 造一个 agent::Ctx 并启动缓存刷新任务。
pub fn make(
    hub: Arc<server::hub::Hub>,
    params: Option<params::ParamsHandle>,
    log_dir: PathBuf,
    data_dir: &std::path::Path,
) -> Arc<agent::Ctx> {
    let cache = Arc::new(Cache {
        snap: Mutex::new(json!({"link": {"phase": "starting"}})),
        link: Mutex::new(json!({"phase": "starting"})),
        armed: AtomicBool::new(false),
    });

    {
        let (hub, cache) = (hub.clone(), cache.clone());
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(std::time::Duration::from_millis(100));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tick.tick().await;
                let snap = hub.snapshot_json().await;
                let armed = hub.is_armed().await;
                let link = snap.get("link").cloned().unwrap_or(Value::Null);
                if let Ok(mut g) = cache.snap.lock() {
                    *g = snap;
                }
                if let Ok(mut g) = cache.link.lock() {
                    *g = link;
                }
                cache.armed.store(armed, Ordering::Relaxed);
            }
        });
    }

    let backend = Arc::new(HubBackend {
        hub,
        params,
        log_dir,
        cache,
    });

    Arc::new(agent::Ctx {
        backend,
        // allow_dangerous 默认 false：危险命令要令牌
        policy: Arc::new(agent::policy::Policy::default()),
        audit: Arc::new(agent::audit::Audit::new(data_dir)),
    })
}

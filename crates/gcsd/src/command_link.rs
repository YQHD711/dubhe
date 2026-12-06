//! 通用命令发送（proto/command.md）：发 `COMMAND_LONG`，等 `COMMAND_ACK`。
//!
//! 与参数写入同样的约束：**串行**、**必须等回执**、**超时有限**。
//! 唯一不同的是 `IN_PROGRESS` 不能结束等待——校准类命令可能跑几十秒。

use std::sync::Arc;
use std::time::{Duration, Instant};

use mav_core::MavMessage;
use mav_core::mavlink::dialects::ardupilotmega::*;
use server::hub::Hub;
use tokio::sync::Mutex;
use tracing::{info, warn};

const ACK_TIMEOUT: Duration = Duration::from_secs(5);
/// MAV_RESULT_IN_PROGRESS：校准类命令会先回它，**不能当成结束**。
const RESULT_IN_PROGRESS: u8 = 5;

struct Pending {
    id: u64,
    command: u16,
    sent_at: Instant,
}

pub struct CommandSender {
    inner: Mutex<Option<Pending>>,
    out: tokio::sync::mpsc::Sender<MavMessage>,
    hub: Arc<Hub>,
    sysid: std::sync::atomic::AtomicU8,
}

impl CommandSender {
    pub fn new(out: tokio::sync::mpsc::Sender<MavMessage>, hub: Arc<Hub>) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(None),
            out,
            hub,
            sysid: std::sync::atomic::AtomicU8::new(1),
        })
    }

    pub fn set_sysid(&self, id: u8) {
        self.sysid.store(id, std::sync::atomic::Ordering::Relaxed);
    }

    async fn send(&self, command: u16, params: &[f32; 7]) {
        let d = COMMAND_LONG_DATA {
            param1: params[0],
            param2: params[1],
            param3: params[2],
            param4: params[3],
            param5: params[4],
            param6: params[5],
            param7: params[6],
            command: mav_cmd_of(command),
            target_system: self.sysid.load(std::sync::atomic::Ordering::Relaxed),
            target_component: 0,
            ..Default::default()
        };
        let _ = self.out.send(MavMessage::COMMAND_LONG(d)).await;
    }

    pub async fn submit(&self, id: u64, command: u16, params: [f32; 7]) {
        {
            let mut g = self.inner.lock().await;
            if let Some(p) = g.as_ref() {
                let busy = p.command;
                drop(g);
                self.fail(id, command, &format!("上一条命令（{busy}）还没回执"));
                return;
            }
            *g = Some(Pending {
                id,
                command,
                sent_at: Instant::now(),
            });
        }
        info!(id, command, "发 COMMAND_LONG");
        self.send(command, &params).await;
    }

    /// 收到 `COMMAND_ACK`。`IN_PROGRESS` 继续等，其它结果收尾。
    pub async fn on_ack(&self, command: u16, result: u8) {
        if result == RESULT_IN_PROGRESS {
            info!(command, "命令进行中（继续等）");
            return;
        }
        let done = {
            let mut g = self.inner.lock().await;
            match g.as_ref() {
                Some(p) if p.command == command => g.take(),
                _ => None,
            }
        };
        if let Some(p) = done {
            info!(id = p.id, command, result, "命令回执");
            self.hub.broadcast_control(
                serde_json::json!({"type":"command.ack","id":p.id,"command":command,"result":result})
                    .to_string(),
            );
        }
    }

    pub async fn tick(&self) {
        let expired = {
            let mut g = self.inner.lock().await;
            match g.as_ref() {
                Some(p) if p.sent_at.elapsed() >= ACK_TIMEOUT => g.take(),
                _ => None,
            }
        };
        if let Some(p) = expired {
            warn!(id = p.id, command = p.command, "命令超时");
            self.fail(p.id, p.command, "飞控未回执（超时）");
        }
    }

    fn fail(&self, id: u64, command: u16, msg: &str) {
        self.hub.broadcast_control(
            serde_json::json!({"type":"command.error","id":id,"command":command,
             "code":"timeout","message":msg})
            .to_string(),
        );
    }
}

/// `MAV_CMD` → 枚举。白名单里的命令必须都能映射，否则发出去是错的。
///
/// `MavCmd` 的未知值不能 transmute（UB），所以只能显式映射。
fn mav_cmd_of(v: u16) -> MavCmd {
    match v {
        21 => MavCmd::MAV_CMD_NAV_LAND,
        22 => MavCmd::MAV_CMD_NAV_TAKEOFF,
        176 => MavCmd::MAV_CMD_DO_SET_MODE,
        179 => MavCmd::MAV_CMD_DO_SET_HOME,
        209 => MavCmd::MAV_CMD_DO_MOTOR_TEST,
        241 => MavCmd::MAV_CMD_PREFLIGHT_CALIBRATION,
        246 => MavCmd::MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN,
        300 => MavCmd::MAV_CMD_MISSION_START,
        400 => MavCmd::MAV_CMD_COMPONENT_ARM_DISARM,
        42424 => MavCmd::MAV_CMD_DO_START_MAG_CAL,
        // 白名单校验在 server 侧做过，这里兜底：未知命令发 Command 0 会被飞控拒绝，
        // 比让它静默"成功"好。
        _ => MavCmd::MAV_CMD_NAV_WAYPOINT,
    }
}

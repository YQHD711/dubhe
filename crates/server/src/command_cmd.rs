//! 通用命令通道（proto/command.md）：**只做白名单校验与转发**。
//!
//! 白名单必须在这里（服务端）而不是前端：前端隐藏按钮不算安全措施——
//! 有些 MAV_CMD 会让飞机立刻掉下来。

use serde_json::Value;
use tokio::sync::mpsc;

#[derive(Debug, Clone)]
pub struct CommandCmd {
    pub id: u64,
    pub command: u16,
    pub params: [f32; 7],
}

pub type CommandTx = mpsc::Sender<CommandCmd>;

/// 允许从浏览器发起的 `MAV_CMD`。不在表里的一律拒绝，**包括看起来无害的**。
///
/// 选这些的理由：都是"地面调试"动作，且失败时不会让飞机进入危险状态。
/// 刻意**不包含** `DO_SET_MODE` 之外的模式相关命令、不含任何 `NAV_*` 编队命令。
pub const ALLOWED: &[u16] = &[
    209,   // DO_MOTOR_TEST      电机测试（拆桨后）
    241,   // PREFLIGHT_CALIBRATION 校准
    42424, // DO_START_MAG_CAL  ArduPilot 罗盘校准
    246,   // PREFLIGHT_REBOOT_SHUTDOWN（参数受限，见 check_extra）
    400,   // COMPONENT_ARM_DISARM 解锁/上锁
    179,   // DO_SET_HOME
    300,   // MISSION_START
    21,    // NAV_LAND
    22,    // NAV_TAKEOFF
];

fn check_extra(command: u16, params: &[f32; 7]) -> Result<(), String> {
    // 重启/关机：只允许"重启飞控"（param1=1）与"啥也不做"（param1=0），
    // 不允许关机、不允许重启外设（param2..4 != 0 会重启传感器/IO 板）
    if command == 246 {
        if params[0] != 0.0 && params[0] != 1.0 {
            return Err("PREFLIGHT_REBOOT_SHUTDOWN 只允许 param1=0 或 1".into());
        }
        if params[1] != 0.0 || params[2] != 0.0 || params[3] != 0.0 {
            return Err("不允许重启外设（param2..4 必须为 0）".into());
        }
    }
    Ok(())
}

/// 解析并校验 `command.send`。
pub fn parse(v: &Value) -> Result<(u16, [f32; 7]), String> {
    let command = v
        .get("command")
        .and_then(|x| x.as_u64())
        .ok_or("缺 command")? as u16;

    if !ALLOWED.contains(&command) {
        return Err(format!("命令 {command} 不在白名单里"));
    }

    let mut params = [0f32; 7];
    for (i, p) in params.iter_mut().enumerate() {
        let key = format!("param{}", i + 1);
        *p = v.get(&key).and_then(|x| x.as_f64()).unwrap_or(0.0) as f32;
        if !p.is_finite() {
            return Err(format!("{key} 不是有限数"));
        }
    }
    check_extra(command, &params)?;
    Ok((command, params))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_motor_test() {
        let (c, p) = parse(&json!({"command": 209, "param1": 1, "param7": 0.05})).unwrap();
        assert_eq!(c, 209);
        assert_eq!(p[0], 1.0);
        assert!((p[6] - 0.05).abs() < 1e-6);
    }

    #[test]
    fn rejects_non_whitelisted() {
        // 例如 DO_FLIGHTTERMINATION(185)，绝不能让浏览器发出来
        assert!(parse(&json!({"command": 185})).is_err());
        // 看起来无害的也不行
        assert!(parse(&json!({"command": 178})).is_err());
    }

    #[test]
    fn restricts_reboot_command() {
        // 关机（param1=3）不允许
        assert!(parse(&json!({"command": 246, "param1": 3})).is_err());
        // 重启飞控允许
        assert!(parse(&json!({"command": 246, "param1": 1})).is_ok());
        // 重启外设不允许
        assert!(parse(&json!({"command": 246, "param1": 1, "param2": 1})).is_err());
    }

    #[test]
    fn rejects_missing_command() {
        assert!(parse(&json!({})).is_err());
    }
}

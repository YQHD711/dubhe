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
/// 选这些的理由：都是地面站日常必需动作，且每一条都有明确的"停止条件"——
/// 要么失败时飞机保持当前状态（Arm/Land），要么由飞控自身的模式逻辑兜底（SetMode）。
/// 不包含任何 `NAV_*` 编队/航点命令：那些应该走任务上传，而不是一条条发命令。
pub const ALLOWED: &[u16] = &[
    209,   // DO_MOTOR_TEST      电机测试（拆桨后）
    241,   // PREFLIGHT_CALIBRATION 校准
    42424, // DO_START_MAG_CAL  ArduPilot 罗盘校准
    246,   // PREFLIGHT_REBOOT_SHUTDOWN（参数受限，见 check_extra）
    400,   // COMPONENT_ARM_DISARM 解锁/上锁
    176,   // DO_SET_MODE        切换飞行模式（param1=1, param2=custom_mode）
    179,   // DO_SET_HOME
    300,   // MISSION_START
    21,    // NAV_LAND
    22,    // NAV_TAKEOFF
    200,   // DO_DIGICAM_CONTROL   触发拍照（相机快门）
    205,   // DO_MOUNT_CONTROL     云台角度（pitch/roll/yaw）
    183,   // DO_SET_SERVO         临时设置某个舵机通道的 PWM（执行器测试）
    181,   // DO_SET_RELAY         设置某个 Relay 的通断（执行器测试）
    511,   // SET_MESSAGE_INTERVAL 按条设置某条消息的频率（振动分析要拉高频 IMU）
    42429, // ACCELCAL_VEHICLE_POS 加速度计校准确认「这一面摆好了」
];

fn check_extra(command: u16, params: &[f32; 7]) -> Result<(), String> {
    //
    // `SET_MESSAGE_INTERVAL` (511)：param1 = msgid，param2 = interval_us。
    //
    // **只放行振动分析真正需要的那几条**。这条命令能改任何消息的频率，
    // 全放行等于给了「把链路打满」的能力——那不是地面站该随便做的事。
    //
    // 频率范围 1..400 Hz：不高于 400 是因为 ArduPilot 的 `cap_message_interval()`
    // 自己也会夹到 400；不给 0 是因为 0 在部分固件里表示「恢复默认」而不是「停发」，
    // 语义不一致的东西不该从界面发出去。
    if command == 511 {
        const ALLOWED_MSG: [f32; 3] = [
            27.0,  // RAW_IMU   原始 IMU（振动分析的频谱源）
            26.0,  // SCALED_IMU
            105.0, // HIGHRES_IMU
        ];
        let msgid = params[0];
        if !ALLOWED_MSG.iter().any(|&m| (m - msgid).abs() < 0.5) {
            return Err(format!(
                "SET_MESSAGE_INTERVAL 只允许调 IMU 类消息（27/26/105），收到 msgid={msgid}"
            ));
        }
        // param2 是间隔微秒：1 Hz -> 1_000_000us，400 Hz -> 2500us
        let interval_us = params[1];
        if !(2_500.0..=1_000_000.0).contains(&interval_us) {
            return Err(format!(
                "SET_MESSAGE_INTERVAL 的间隔必须在 2500..1000000 微秒（1..400 Hz）之间，收到 {interval_us}"
            ));
        }
    }
    // 重启/关机：只允许"重启飞控"（param1=1）与"啥也不做"（param1=0），
    // 不允许关机、不允许重启外设（param2..4 != 0 会重启传感器/IO 板）
    // DO_SET_SERVO：param1 = 通道号（ArduPilot 是 1 基），param2 = PWM 微秒。
    // **范围收窄**：只允许 800..2200 —— 超出这个区间电调/舵机会堵转或烧毁，
    // 而地面站没有理由需要发更极端的值（行程两端已经够用）。
    if command == 183 {
        let ch = params[0];
        if !(1.0..=32.0).contains(&ch) || ch.fract() != 0.0 {
            return Err(format!(
                "DO_SET_SERVO 通道号必须在 1..32 的整数范围内，收到 {ch}"
            ));
        }
        let pwm = params[1];
        if !(800.0..=2200.0).contains(&pwm) {
            return Err(format!(
                "DO_SET_SERVO 的 PWM 必须在 800..2200 之间，收到 {pwm}"
            ));
        }
    }
    // DO_SET_RELAY：param1 = relay 号（ArduPilot 是 0 基），param2 = 0/1
    if command == 181 {
        let n = params[0];
        if !(0.0..=15.0).contains(&n) || n.fract() != 0.0 {
            return Err(format!(
                "DO_SET_RELAY 的 relay 号必须在 0..15 的整数范围内，收到 {n}"
            ));
        }
        let on = params[1];
        if on != 0.0 && on != 1.0 {
            return Err(format!("DO_SET_RELAY 的通断必须是 0 或 1，收到 {on}"));
        }
    }
    // 云台角度：pitch/roll/yaw 限在 ±180°，避免把云台拧到机械限位后堵转。
    // param7 = MAV_MOUNT_MODE（0=retract 1=neutral 2=MAVLINK_TARGETING 3=RC_TARGETING ...），
    // 只允许 2（MAVLINK_TARGETING），其余模式依赖遥控输入或预置位，地面站发了也没用。
    if command == 205 {
        let mode = params[6];
        if mode != 2.0 {
            return Err(format!(
                "DO_MOUNT_CONTROL 只允许 param7=2（MAVLINK_TARGETING），收到 {mode}"
            ));
        }
        let (p, r, y) = (params[0], params[1], params[2]);
        for (name, v) in [("pitch", p), ("roll", r), ("yaw", y)] {
            if !(-180.0..=180.0).contains(&v) {
                return Err(format!("云台 {name} 超出 ±180°，收到 {v}"));
            }
        }
    }
    //
    // 切模式：只接受 MAV_MODE_FLAG_CUSTOM_MODE_ENABLED(1)，
    // 且 custom_mode 必须是**两种固件里的一种合法编码**。
    //
    // ## 为什么不能只认 0..27
    //
    // 第一版按 ArduCopter 写的 `0..=27`，接 PX4 后直接卡死：
    // 用户在动作面板点「AUTO.MISSION」，PX4 发来 `0x04040000 = 67371010`，
    // 被拒成「custom_mode 必须在 0..27 的整数范围内」——
    // **界面上所有 PX4 模式按钮全部不可用**。
    //
    // ## 两种编码的形状
    //
    //   ArduPilot  `custom_mode` = 模式编号（0..27）
    //   PX4        `custom_mode` = `sub_mode << 24 | main_mode << 16`
    //              低 16 位恒为 0（那是 union 里的 `reserved`）
    //              main 1..11，sub 0..19
    //
    // 这里**按形状分别校验**，不依赖当前固件号——`check_extra` 拿不到它，
    // 而两套规则互不重叠（PX4 的值都 > 65536，ArduPilot 都 ≤ 27），
    // 所以同时接受不会放宽成「任意值」。
    if command == 176 {
        if params[0] != 1.0 {
            return Err("DO_SET_MODE 只允许 base_mode=1（CUSTOM_MODE_ENABLED）".into());
        }
        let m = params[1];
        if m.fract() != 0.0 || m < 0.0 || m > u32::MAX as f32 {
            return Err(format!("custom_mode 必须是非负整数，收到 {m}"));
        }
        let u = m as u32;
        let is_ardupilot = u <= 27;
        //
        // **PX4 的 DO_SET_MODE 与 HEARTBEAT 不是同一套编码**（真机撞出来的）：
        //   HEARTBEAT.custom_mode  = sub<<24 | main<<16
        //   DO_SET_MODE.param2     = main 数值本身
        //   DO_SET_MODE.param3     = sub 数值本身
        //
        // 我们原来把 HEARTBEAT 的编码原样发回 param2，PX4 解 `>>16` 得到 0，
        // 回 `Unsupported main mode`——连 MANUAL 都切不过去。
        //
        // 真机实测（PX4 1.18）：
        //   param2=1 param3=0 -> result=0 (MANUAL)
        //   param2=3 param3=0 -> result=0 (POSCTL)
        //   param2=4 param3=3 -> result=0 (AUTO.LOITER)
        let px4_main = u;
        let px4_sub = params[2];
        let is_px4 = params[0] == 1.0
            && (1..=11).contains(&px4_main)
            && px4_sub.fract() == 0.0
            && (0.0..=19.0).contains(&px4_sub);
        if !is_ardupilot && !is_px4 {
            return Err(format!(
                "custom_mode 既不是 ArduPilot 的 0..27（param2），也不是 PX4 的 main 1..11（param2）+ sub 0..19（param3），收到 param2={m} param3={}",
                params[2]
            ));
        }
    }
    //
    // `ACCELCAL_VEHICLE_POS`(42429)：param1 = 面编号 1..6。
    //
    // 只有校准进行中才有意义，但**地面站无法判断飞控是否在校准**——
    // 那条状态在飞控内部。所以只校验取值范围，越界直接拒（发 7 或 0 没有意义）。
    //
    // 风险很低：飞控不在校准状态时收到这条会直接忽略或回 DENIED，
    // **不会**因此启动校准（启动要显式发 241）。
    if command == 42429 {
        let pos = params[0];
        if !(1.0..=6.0).contains(&pos) || pos.fract() != 0.0 {
            return Err(format!(
                "ACCELCAL_VEHICLE_POS 的面编号必须是 1..6 的整数，收到 {pos}"
            ));
        }
    }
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
    use super::check_extra;

    fn set_mode(m: f32, sub: f32) -> Result<(), String> {
        check_extra(176, &[1.0, m, sub, 0.0, 0.0, 0.0, 0.0])
    }

    #[test]
    fn accepts_ardupilot_modes() {
        for m in [0.0, 4.0, 6.0, 27.0] {
            assert!(set_mode(m, 0.0).is_ok(), "ArduPilot 模式 {m} 应通过");
        }
        assert!(set_mode(28.0, 0.0).is_err(), "28 超出 ArduPilot 范围");
    }

    /// 真机实测（PX4 1.18）：param2 = main 数值，param3 = sub 数值。
    #[test]
    fn accepts_px4_modes() {
        assert!(set_mode(1.0, 0.0).is_ok(), "MANUAL");
        assert!(set_mode(3.0, 0.0).is_ok(), "POSCTL");
        assert!(set_mode(4.0, 3.0).is_ok(), "AUTO.LOITER");
        assert!(set_mode(4.0, 4.0).is_ok(), "AUTO.MISSION");
        assert!(set_mode(6.0, 0.0).is_ok(), "OFFBOARD");
    }

    ///
    /// **注意 f32 的精度限制**（这条测试本身就撞上了）。
    ///
    /// `DO_SET_MODE.param2` 是 float32，只有 24 位尾数；而 PX4 的编码要到 bit31。
    /// 好在这不是问题：**合法的 PX4 编码低 16 位恒为 0**，
    /// 所以它的有效位永远不超过 16 位，f32 能精确表示。
    ///
    /// 反过来说：凡是 f32 能精确表示、且低 16 位不为 0 的值，都不是合法 PX4 编码。
    /// 第一版测试用了 `50_593_793 = 0x03040001`——它需要 26 位精度，
    /// 传进来就被舍入成 `0x03040000`（合法值），所以那条断言不成立。
    /// **这恰恰说明了「低 16 位为 0」这个判据是稳健的。**
    #[test]
    fn rejects_malformed_modes() {
        // main 12：超出 PX4 的 1..11，也超出 ArduPilot 的 0..27？不，12 <= 27 —— 但作为
        // ArduPilot 是合法的。所以这条要靠 param3 不平来判：
        assert!(set_mode(12.0, 0.0).is_ok(), "12 作为 ArduPilot 模式合法");
        // sub 越界（20），且 main 不在 ArduPilot 范围
        assert!(set_mode(40.0, 20.0).is_err());
        // 非整数
        assert!(set_mode(4.5, 0.0).is_err());
        // 负数
        assert!(set_mode(-1.0, 0.0).is_err());
        // 越界 main（100 > 27 且 > 11）
        assert!(set_mode(100.0, 0.0).is_err());
    }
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

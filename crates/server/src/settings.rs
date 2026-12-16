//! 站内设置：一份 JSON，GET/POST /settings。
//!
//! 为什么不做成命令行开关：MCP 开关、AI 模型、自主级别都是**运行期**要改的东西
//! （飞行现场不会为了改一个开关重启地面站）。命令行只管启动参数，这里管运行期状态。
//!
//! 落盘位置 data/settings.json —— 与其它数据一致，跟着 cwd 走。

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::PathBuf;

/// MAVLink 签名密钥在 GET/POST 响应里的脱敏占位（只读提示，不是密钥）。
pub const SIGNING_KEY_PLACEHOLDER: &str = "已设置，留空保持不变";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    /// 是否对外提供 /mcp（关闭后 agent 一律 404）
    pub mcp_enabled: bool,
    /// 自主级别：read-only | write | full
    ///
    /// 2026-12-16 起：full **不再跳过危险动作确认**（P0.2）；本字段仅保留兼容旧设置。
    /// 而且前端要常驻红标提醒。
    pub autonomy: String,
    /// 模型名（空 = 用环境变量或默认）
    pub ai_model: String,
    /// OpenAI 兼容端点（空 = 用环境变量或默认）
    pub ai_base_url: String,
    /// 数据帧推送频率（Hz）
    pub push_hz: f32,
    /// 日志自动清理：保留最近多少天。**0 = 关闭**（默认）。
    ///
    /// 只清 `data/logs` 下扩展名白名单内的文件；正在解析的文件不动。
    /// 启动时清一次，之后每 24h 检查一次；日志面板也可以手动立即清理。
    pub log_retention_days: u32,
    ///
    /// 自动连接的候选端点。**空 = 用内置默认表**（TCP 5760/5763/5762、
    /// 本机串口 115200/57600、UDP 14550 —— 见 `transport::auto_groups`）。
    ///
    /// 为什么要让用户改：默认表是「什么都试一遍」，在一台插了二十个 COM 口的
    /// 机器上（USB 转串口、蓝牙 SPP、虚拟串口各占一个），自动连接会挨个探测，
    /// 每次重连都要等一轮超时。把它们减到两三条，是现场唯一能让「自动连接」
    /// 从十来秒变成秒连的办法。
    ///
    /// 每项是一个端点字符串，规则与 `transport::Endpoint` 的 FromStr 一致：
    /// `tcp:127.0.0.1:5760`、`udpin:0.0.0.0:14550`、`serial:COM14:115200`、
    /// `btle:设备名`。**不接受 `auto`**（那是过程，不是目的地）。
    pub auto_connect: Vec<String>,
    /// 视频上游 RTSP 地址（proto/video.md）。空 = 不拉流（idle）。
    ///
    /// 可含 `user:pass@` 凭据：只在本机 settings.json 与内存里保存，绝不进入
    /// hello / video.state 广播 / 日志（对外只回显脱敏后的 scheme://host/path）。
    pub video_url: String,
    /// MAVLink v2 消息签名（GAP 5.10）：是否对出站帧签名并校验入站签名。
    /// 默认 false —— 不改变现有链路的任何行为。
    pub mavlink_signing_enabled: bool,
    /// 签名密钥：64 位十六进制（32 字节）。只写 settings.json 与本进程内存，
    /// GET/POST /settings 的响应一律脱敏为空串 + mavlink_signing_key_set 标志。
    pub mavlink_signing_key: String,
    /// 出站帧使用的 link id（0..=255，默认 0）。
    pub mavlink_signing_link_id: u8,
    /// 开启签名后是否放行未签名帧（含 MAVLink v1）。
    /// 默认 false = 严格模式：未签名帧一律拒收，避免攻击者剥离签名降级。
    /// 首连尚未配置同一密钥的飞控时，需要显式勾选此项才能收到它的遥测。
    pub mavlink_signing_allow_unsigned: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            mcp_enabled: true,
            autonomy: "read-only".into(),
            ai_model: String::new(),
            ai_base_url: String::new(),
            push_hz: 20.0,
            log_retention_days: 0,
            auto_connect: Vec::new(),
            video_url: String::new(),
            mavlink_signing_enabled: false,
            mavlink_signing_key: String::new(),
            mavlink_signing_link_id: 0,
            mavlink_signing_allow_unsigned: false,
        }
    }
}

impl AppSettings {
    /// 历史语义：full 曾跳过危险动作令牌；2026-12-16 起无关危险工具（始终两步确认）。
    /// 保留方法只为兼容旧调用；write 与 read-only 等价：允许写但危险动作仍要确认。
    pub fn dangerous_allowed(&self) -> bool {
        self.autonomy == "full"
    }

    pub fn normalize(&mut self) {
        if !matches!(self.autonomy.as_str(), "read-only" | "write" | "full") {
            self.autonomy = "read-only".into();
        }
        if !(1.0..=120.0).contains(&self.push_hz) {
            self.push_hz = 20.0;
        }
        // 0 = 关闭；上限 10 年，再大等于没清理，也避免乘法溢出。
        self.log_retention_days = self.log_retention_days.min(3650);
        // 视频地址只做 trim；scheme/格式校验在视频管理器连接时做（失败会以 video.state error 报告，
        // 比在这里悄悄清空更利于现场排错）。
        self.video_url = self.video_url.trim().to_string();
        // 签名密钥：只做 trim + 小写规范化；合法性由 parse_signing_patch 在落盘前严格校验。
        // 从磁盘读到的历史值也走这里（手工编辑过的非法值会被 gcsd 判为不可用并记录告警）。
        self.mavlink_signing_key = self.mavlink_signing_key.trim().to_ascii_lowercase();
        // 端点白名单：只允许 http(s)，防止被写进 file:// 之类
        if !self.ai_base_url.is_empty() && !self.ai_base_url.starts_with("http") {
            self.ai_base_url.clear();
        }
        // 自动连接候选：解析不了的直接丢掉（留着只会在建链时刷一串 warn），
        // 去掉重复、上限 16 条 —— 比默认表还长的列表等于没优化。
        let mut seen = std::collections::HashSet::new();
        self.auto_connect = self
            .auto_connect
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("auto"))
            .filter(|s| s.parse::<transport::Endpoint>().is_ok())
            .filter(|s| seen.insert(s.clone()))
            .take(16)
            .collect();
    }

    pub fn load(path: &PathBuf) -> Self {
        let Ok(txt) = std::fs::read_to_string(path) else {
            return Self::default();
        };
        match serde_json::from_str::<Self>(&txt) {
            Ok(mut s) => {
                s.normalize();
                s
            }
            Err(e) => {
                tracing::warn!(error = %e, path = %path.display(), "settings.json 解析失败，用默认值");
                Self::default()
            }
        }
    }

    pub fn save(&self, path: &PathBuf) -> Result<(), String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("建目录失败：{e}"))?;
        }
        let txt = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(path, txt).map_err(|e| format!("写盘失败：{e}"))
    }

    /// 对外可见的设置视图：原始密钥永远不离开后端，只给出 key_set 标志。
    /// GET /settings、POST /settings 的响应都走这里。
    pub fn redacted(&self) -> Value {
        let mut v = serde_json::to_value(self).unwrap_or_else(|_| json!({}));
        if let Some(o) = v.as_object_mut() {
            let set = !self.mavlink_signing_key.trim().is_empty();
            o.insert("mavlink_signing_key".into(), Value::String(String::new()));
            o.insert("mavlink_signing_key_set".into(), Value::Bool(set));
            o.insert(
                "mavlink_signing_key_placeholder".into(),
                Value::String(SIGNING_KEY_PLACEHOLDER.to_string()),
            );
        }
        v
    }
}

/// 解析 64 位十六进制密钥（容忍首尾空白与大小写）；全零密钥拒绝（明显的占位/弱密钥）。
pub fn parse_signing_key(raw: &str) -> Result<[u8; 32], String> {
    let s = raw.trim();
    if s.len() != 64 {
        return Err(format!(
            "MAVLink 签名密钥必须是 64 位十六进制（32 字节），当前长度 {}",
            s.len()
        ));
    }
    let mut key = [0u8; 32];
    let bytes = s.as_bytes();
    for (i, slot) in key.iter_mut().enumerate() {
        let hi = hex_val(bytes[2 * i]).ok_or_else(|| {
            "MAVLink 签名密钥包含非十六进制字符（只允许 0-9 a-f A-F）".to_string()
        })?;
        let lo = hex_val(bytes[2 * i + 1]).ok_or_else(|| {
            "MAVLink 签名密钥包含非十六进制字符（只允许 0-9 a-f A-F）".to_string()
        })?;
        *slot = (hi << 4) | lo;
    }
    if key.iter().all(|b| *b == 0) {
        return Err("MAVLink 签名密钥不能全为 0（这是不安全的占位密钥）".to_string());
    }
    Ok(key)
}

fn hex_val(c: u8) -> Option<u8> {
    match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    }
}

/// 校验过的签名设置补丁。字段为 None = 保持原值。
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct SigningPatch {
    pub enabled: Option<bool>,
    /// 已规范化（trim + 小写）的新密钥；空串/占位表示不改。
    pub key: Option<String>,
    pub clear_key: bool,
    pub link_id: Option<u8>,
    pub allow_unsigned: Option<bool>,
}

/// 严格校验 POST /settings 里的签名字段：类型不对/越界/非法 hex 一律 Err（调用方回 400，不落盘）。
/// 语义：
/// * `mavlink_signing_key` 为空串、纯空白或占位串（`SIGNING_KEY_PLACEHOLDER`）→ 保持原密钥不变；
///   非空 → 必须是 64 位 hex；
/// * `mavlink_signing_key_clear: true` → 清除密钥；与新密钥同时提交视为冲突；
/// * `mavlink_signing_link_id` 必须是 0..=255 的整数；
/// * `mavlink_signing_enabled` / `mavlink_signing_allow_unsigned` 存在时必须是布尔。
pub fn parse_signing_patch(patch: &Value) -> Result<SigningPatch, String> {
    let mut out = SigningPatch::default();
    let obj = patch
        .as_object()
        .ok_or_else(|| "settings 补丁必须是 JSON 对象".to_string())?;
    if let Some(v) = obj.get("mavlink_signing_enabled") {
        out.enabled = Some(
            v.as_bool()
                .ok_or_else(|| "mavlink_signing_enabled 必须是布尔值".to_string())?,
        );
    }
    if let Some(v) = obj.get("mavlink_signing_allow_unsigned") {
        out.allow_unsigned = Some(
            v.as_bool()
                .ok_or_else(|| "mavlink_signing_allow_unsigned 必须是布尔值".to_string())?,
        );
    }
    if let Some(v) = obj.get("mavlink_signing_link_id") {
        match v.as_u64() {
            Some(n) if n <= u64::from(u8::MAX) => out.link_id = Some(n as u8),
            Some(n) => {
                return Err(format!("mavlink_signing_link_id 越界：{n}（应在 0..=255）"));
            }
            None => return Err("mavlink_signing_link_id 必须是 0..=255 的整数".to_string()),
        }
    }
    if let Some(v) = obj.get("mavlink_signing_key_clear") {
        out.clear_key = v
            .as_bool()
            .ok_or_else(|| "mavlink_signing_key_clear 必须是布尔值".to_string())?;
    }
    if let Some(v) = obj.get("mavlink_signing_key") {
        let raw = v
            .as_str()
            .ok_or_else(|| "mavlink_signing_key 必须是 64 位十六进制字符串".to_string())?;
        let t = raw.trim();
        if !t.is_empty() && t != SIGNING_KEY_PLACEHOLDER {
            parse_signing_key(t)?;
            out.key = Some(t.to_ascii_lowercase());
        }
    }
    if out.clear_key && out.key.is_some() {
        return Err("mavlink_signing_key 与 mavlink_signing_key_clear 不能同时提交".to_string());
    }
    Ok(out)
}

/// 审计日志用：把补丁里的密钥字段抹掉（密钥只允许写 settings.json）。
pub fn redact_signing_patch(patch: &Value) -> Value {
    let mut p = patch.clone();
    if let Some(o) = p.as_object_mut()
        && o.contains_key("mavlink_signing_key")
    {
        o.insert("mavlink_signing_key".into(), Value::String(String::new()));
    }
    p
}

/// 校验 POST /settings 局部补丁里的 `log_retention_days`。
///
/// 键不存在 → `Ok(None)`（保持原值）；存在时必须是 `0..=3650` 的整数，
/// 负数 / 小数 / 字符串 / null 一律 `Err`，由调用方按 400 `{"error":...}` 返回，
/// 不能静默忽略后还回 `ok: true`。
pub fn parse_log_retention_patch(patch: &serde_json::Value) -> Result<Option<u32>, String> {
    let Some(raw) = patch.get("log_retention_days") else {
        return Ok(None);
    };
    match raw.as_u64() {
        Some(v) if v <= 3650 => Ok(Some(v as u32)),
        Some(v) => Err(format!("log_retention_days 越界：{v}（应在 0..=3650）")),
        None => Err("log_retention_days 必须是 0..=3650 的整数".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_retention_is_off_by_default() {
        assert_eq!(AppSettings::default().log_retention_days, 0);
    }

    #[test]
    fn old_settings_without_retention_still_load() {
        // 旧版 settings.json 没有这个字段：serde(default) 必须把它补成 0，
        // 而不是让整份设置解析失败（那会把用户的 mcp/push_hz 一起打回默认）。
        let s: AppSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(s.log_retention_days, 0);
    }

    #[test]
    fn old_settings_without_video_url_default_to_empty() {
        let s: AppSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(s.video_url, "");
        assert_eq!(AppSettings::default().video_url, "");
    }

    #[test]
    fn video_url_is_trimmed_but_credentials_are_kept_for_reconnect() {
        let mut s = AppSettings {
            video_url: "  rtsp://admin:secret@cam/live  ".into(),
            ..Default::default()
        };
        s.normalize();
        assert_eq!(s.video_url, "rtsp://admin:secret@cam/live");
        // 非法 scheme 不在 normalize 里清空：由视频管理器报 error，避免“保存成功却没反应”
        let mut s = AppSettings {
            video_url: "http://cam/x".into(),
            ..Default::default()
        };
        s.normalize();
        assert_eq!(s.video_url, "http://cam/x");
    }

    #[test]
    fn retention_clamps_to_ten_years() {
        let mut s = AppSettings {
            log_retention_days: 99_999,
            ..Default::default()
        };
        s.normalize();
        assert_eq!(s.log_retention_days, 3650);
    }

    #[test]
    fn retention_patch_accepts_only_integers_in_range() {
        use serde_json::json;
        assert_eq!(
            parse_log_retention_patch(&json!({})).unwrap(),
            None,
            "缺键保持原值"
        );
        assert_eq!(
            parse_log_retention_patch(&json!({"log_retention_days": 0})).unwrap(),
            Some(0)
        );
        assert_eq!(
            parse_log_retention_patch(&json!({"log_retention_days": 3650})).unwrap(),
            Some(3650)
        );
        assert_eq!(
            parse_log_retention_patch(&json!({"log_retention_days": 30})).unwrap(),
            Some(30)
        );
        // 非法值必须报错，不能静默忽略
        for bad in [
            json!({"log_retention_days": 3651}),
            json!({"log_retention_days": 99_999}),
            json!({"log_retention_days": -1}),
            json!({"log_retention_days": 1.5}),
            json!({"log_retention_days": "30"}),
            json!({"log_retention_days": null}),
            json!({"log_retention_days": true}),
            json!({"log_retention_days": [30]}),
        ] {
            assert!(parse_log_retention_patch(&bad).is_err(), "应拒绝：{bad}");
        }
    }

    #[test]
    fn signing_defaults_are_off_and_strict() {
        let s = AppSettings::default();
        assert!(!s.mavlink_signing_enabled);
        assert_eq!(s.mavlink_signing_key, "");
        assert_eq!(s.mavlink_signing_link_id, 0);
        assert!(
            !s.mavlink_signing_allow_unsigned,
            "开启签名后默认不放行未签名帧"
        );
        let from_empty: AppSettings = serde_json::from_str("{}").unwrap();
        assert!(!from_empty.mavlink_signing_enabled);
        assert_eq!(from_empty.mavlink_signing_key, "");
    }

    #[test]
    fn signing_key_is_validated_and_normalized() {
        let upper = format!("  {}  ", "AB".repeat(32));
        let key = parse_signing_key(&upper).unwrap();
        assert!(key.iter().all(|b| *b == 0xAB));
        let mut patch = json!({"mavlink_signing_key": upper, "mavlink_signing_enabled": true});
        let sp = parse_signing_patch(&patch).unwrap();
        assert_eq!(sp.key.as_deref(), Some("ab".repeat(32).as_str()));
        assert_eq!(sp.enabled, Some(true));
        // 空串 / 占位 = 保持原密钥不变
        patch = json!({"mavlink_signing_key": "", "mavlink_signing_key_clear": false});
        assert_eq!(parse_signing_patch(&patch).unwrap().key, None);
        patch = json!({"mavlink_signing_key": SIGNING_KEY_PLACEHOLDER});
        assert_eq!(parse_signing_patch(&patch).unwrap().key, None);
        // 清除
        let sp = parse_signing_patch(&json!({"mavlink_signing_key_clear": true})).unwrap();
        assert!(sp.clear_key);
        // 非法输入一律报错
        for bad in [
            json!({"mavlink_signing_key": "zz".repeat(32)}),
            json!({"mavlink_signing_key": "ab".repeat(31)}),
            json!({"mavlink_signing_key": "ab".repeat(33)}),
            json!({"mavlink_signing_key": "ab cd".repeat(13)}),
            json!({"mavlink_signing_key": 123}),
            json!({"mavlink_signing_key": null}),
            json!({"mavlink_signing_key": "00".repeat(32)}),
            json!({"mavlink_signing_key": "ab".repeat(32), "mavlink_signing_key_clear": true}),
            json!({"mavlink_signing_key_clear": "yes"}),
            json!({"mavlink_signing_enabled": "true"}),
            json!({"mavlink_signing_allow_unsigned": 1}),
        ] {
            assert!(parse_signing_patch(&bad).is_err(), "应拒绝：{bad}");
        }
    }

    #[test]
    fn signing_link_id_patch_accepts_only_u8() {
        for ok in [0u64, 1, 255] {
            let sp = parse_signing_patch(&json!({"mavlink_signing_link_id": ok})).unwrap();
            assert_eq!(sp.link_id, Some(ok as u8));
        }
        for bad in [
            json!({"mavlink_signing_link_id": 256}),
            json!({"mavlink_signing_link_id": -1}),
            json!({"mavlink_signing_link_id": 1.5}),
            json!({"mavlink_signing_link_id": "7"}),
            json!({"mavlink_signing_link_id": null}),
            json!({"mavlink_signing_link_id": true}),
        ] {
            assert!(parse_signing_patch(&bad).is_err(), "应拒绝：{bad}");
        }
    }

    #[test]
    fn signing_key_is_persisted_but_redacted_in_public_json() {
        let mut s = AppSettings {
            mavlink_signing_enabled: true,
            mavlink_signing_key: format!("  {}  ", "AB".repeat(32)),
            mavlink_signing_link_id: 9,
            ..Default::default()
        };
        s.normalize();
        assert_eq!(s.mavlink_signing_key, "ab".repeat(32));
        let dir = std::env::temp_dir().join(format!("rgcs-settings-{}", std::process::id()));
        let path = dir.join("settings.json");
        s.save(&path).unwrap();
        let disk = std::fs::read_to_string(&path).unwrap();
        assert!(
            disk.contains(&"ab".repeat(32)),
            "密钥必须写进 settings.json（本地持久化）"
        );
        let loaded = AppSettings::load(&path);
        assert_eq!(loaded.mavlink_signing_key, "ab".repeat(32));
        assert!(loaded.mavlink_signing_enabled);
        assert_eq!(loaded.mavlink_signing_link_id, 9);
        let public = s.redacted().to_string();
        assert!(
            !public.contains(&"ab".repeat(32)),
            "对外 JSON 不得含原始密钥"
        );
        assert_eq!(s.redacted()["mavlink_signing_key"], json!(""));
        assert_eq!(s.redacted()["mavlink_signing_key_set"], json!(true));
        let cleared = AppSettings::default();
        assert_eq!(cleared.redacted()["mavlink_signing_key_set"], json!(false));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn audit_patch_redaction_removes_key_only() {
        let patch = json!({
            "mavlink_signing_enabled": true,
            "mavlink_signing_key": "ab".repeat(32),
            "mavlink_signing_link_id": 3
        });
        let red = redact_signing_patch(&patch);
        assert_eq!(red["mavlink_signing_key"], json!(""));
        assert_eq!(red["mavlink_signing_link_id"], json!(3));
        assert!(!red.to_string().contains(&"ab".repeat(32)));
    }
}

//! 站内设置：一份 JSON，GET/POST /settings。
//!
//! 为什么不做成命令行开关：MCP 开关、AI 模型、自主级别都是**运行期**要改的东西
//! （飞行现场不会为了改一个开关重启地面站）。命令行只管启动参数，这里管运行期状态。
//!
//! 落盘位置 data/settings.json —— 与其它数据一致，跟着 cwd 走。

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    /// 是否对外提供 /mcp（关闭后 agent 一律 404）
    pub mcp_enabled: bool,
    /// 自主级别：read-only | write | full
    ///
    /// full 会跳过危险动作的确认令牌 —— 只应在无人值守的自动化场景打开，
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
        }
    }
}

impl AppSettings {
    /// read-only：危险动作必须令牌。full：跳过令牌。
    /// write 这一档目前等价于 read-only —— 「允许写但危险要确认」就是默认行为。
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
}

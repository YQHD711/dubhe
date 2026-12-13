//! PX4 固件索引（GitHub Releases）。
//!
//! ## 为什么不自己维护版本号
//!
//! PX4 的发布就是 GitHub Release：tag = `v1.18.0`，资产名 = `<board>_default.px4`。
//! 版本语义（Stable / Beta / Dev）在 QGC 里是这么判的（`FirmwareUpgradeController::_determinePX4StableVersion`）：
//!
//!   * **第一个 `prerelease == false`** 的 release → Stable
//!   * **第一个 `prerelease == true`** 的 release → Beta
//!
//! 这里照抄这条规则，**不解析 semver 排序** —— PX4 的 tag 不保证按数字有序（`v1.18.0-rc3` 与 `v1.18.0` 混排），
//! 按 GitHub 返回顺序（新→旧）取第一个匹配的，与 QGC 的观感一致。
//!
//! ## 与 ArduPilot 的差别
//!
//! | | ArduPilot | PX4 |
//! | --- | --- | --- |
//! | 索引 | 一个 `manifest.json.gz`（92 MB，列出全部板子/版本） | GitHub Release（每个版本一份资产列表） |
//! | 资产名 | `<Platform>/<板>/<Vehicle>.apj` | `<board>_default.px4` |
//! | 板名来源 | manifest 里自带 `platform`/`board_id` | **board_id 必须自己映射到板名**（见 board_prefix） |
//!
//! 板名映射表抄自 QGC 的 `px4_board_name_map`（2026-12 快照，覆盖主流板）。查不到的板子
//! 不会编造名字，直接返回 `None` —— 让前端提示「这块板在 PX4 索引里没有对应资产」。

use serde_json::Value;

/// GitHub API（不带 token：60 次/时，够用；结果在服务端缓存）。
pub const RELEASES_URL: &str =
    "https://api.github.com/repos/PX4/PX4-Autopilot/releases?per_page=20";

/// 一个可下载的固件候选。
#[derive(Debug, Clone)]
pub struct Candidate {
    /// release tag，如 `v1.18.0`
    pub tag: String,
    /// `stable` / `beta`
    pub channel: &'static str,
    /// 资产名，如 `px4_fmu-v6c_default.px4`
    pub asset: String,
    pub url: String,
    pub size: u64,
    pub published: String,
}

/// `board_id` → PX4 板名前缀（不含 `_default.px4`）。
///
/// 数据来自 PX4-Bootloader 的 `board_types.txt`（board_id 是 bootloader 的 `GET_DEVICE` 返回的那个数，
/// ArduPilot 与 PX4 共用同一套），名字取自 QGC 的 `px4_board_name_map`。
pub fn board_prefix(board_id: u32) -> Option<&'static str> {
    Some(match board_id {
        9 => "px4_fmu-v2",
        255 => "px4_fmu-v3",
        11 => "px4_fmu-v4",
        13 => "px4_fmu-v4pro",
        50 => "px4_fmu-v5",
        51 => "px4_fmu-v5x",
        52 => "px4_fmu-v6",
        53 => "px4_fmu-v6x",
        54 => "px4_fmu-v6u",
        56 => "px4_fmu-v6c",
        57 => "ark_fmu-v6x",
        59 => "ark_fpv",
        35 => "px4_fmu-v6xrt",
        120 => "cubepilot_cubeyellow",
        140 => "cubepilot_cubeorange",
        1063 => "cubepilot_cubeorangeplus",
        139 => "holybro_durandal-v1",
        78 => "holybro_pix32v5",
        123 | 1048 => "holybro_kakuteh7",
        1053 => "holybro_kakuteh7v2",
        1054 | 1058 => "holybro_kakuteh7mini",
        1105 => "holybro_kakuteh7-wing",
        1009 => "cuav_nora",
        1010 => "cuav_x7pro",
        1022 => "mro_ctrl-zero-classic",
        1023 => "mro_ctrl-zero-h7",
        1024 => "mro_ctrl-zero-h7-oem",
        141 => "mro_ctrl-zero-f7",
        142 => "mro_ctrl-zero-f7-oem",
        1017 => "mro_pixracerpro",
        33 => "mro_x21",
        136 => "mro_x21-777",
        88 => "airmind_mindpx-v2",
        41775 => "modalai_fc-v1",
        41776 => "modalai_fc-v2",
        12 => "bitcraze_crazyflie",
        14 => "bitcraze_crazyflie21",
        42 => "omnibus_f4sd",
        28 => "nxp_fmuk66-v3",
        30 => "nxp_fmuk66-e",
        31 => "nxp_fmurt1062-v1",
        1123 => "siyi_n7",
        1198 => "aedrox_aedroxh7",
        1218 => "amovlab_flycore",
        7000 => "cuav_7-nano",
        7001 => "cuav_fmu-v6x",
        7002 => "cuav_x25-evo",
        7003 => "cuav_x25-super",
        7004 => "cuav_x25-mega",
        _ => return None,
    })
}

/// 从 GitHub releases JSON 里挑出「这块板能用」的版本，按发布日期新→旧。
///
/// `prefix` 是 `board_prefix()` 的结果；资产名必须是 `<prefix>_default.px4`。
pub fn candidates(releases: &Value, prefix: &str, limit: usize) -> Vec<Candidate> {
    let Some(list) = releases.as_array() else {
        return Vec::new();
    };
    let want = format!("{prefix}_default.px4");
    let mut out = Vec::new();
    for rel in list {
        let prerelease = rel
            .get("prerelease")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let tag = rel.get("tag_name").and_then(Value::as_str).unwrap_or("");
        let published = rel
            .get("published_at")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(10)
            .collect::<String>();
        if tag.is_empty() {
            continue;
        }
        let Some(assets) = rel.get("assets").and_then(Value::as_array) else {
            continue;
        };
        for a in assets {
            let name = a.get("name").and_then(Value::as_str).unwrap_or("");
            if name != want {
                continue;
            }
            let Some(url) = a.get("browser_download_url").and_then(Value::as_str) else {
                continue;
            };
            out.push(Candidate {
                tag: tag.to_string(),
                channel: if prerelease { "beta" } else { "stable" },
                asset: name.to_string(),
                url: url.to_string(),
                size: a.get("size").and_then(Value::as_u64).unwrap_or(0),
                published: published.clone(),
            });
            break;
        }
        if out.len() >= limit {
            break;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Value {
        serde_json::json!([
            {
                "tag_name": "v1.18.0",
                "prerelease": false,
                "published_at": "2026-11-20T10:00:00Z",
                "assets": [
                    { "name": "px4_fmu-v6c_default.px4", "browser_download_url": "https://ex/v1.18.0/px4_fmu-v6c_default.px4", "size": 1774382 },
                    { "name": "px4_fmu-v6x_default.px4", "browser_download_url": "https://ex/v1.18.0/px4_fmu-v6x_default.px4", "size": 1800000 }
                ]
            },
            {
                "tag_name": "v1.19.0-rc1",
                "prerelease": true,
                "published_at": "2026-12-01T10:00:00Z",
                "assets": [
                    { "name": "px4_fmu-v6c_default.px4", "browser_download_url": "https://ex/v1.19.0-rc1/px4_fmu-v6c_default.px4", "size": 1774400 }
                ]
            }
        ])
    }

    #[test]
    fn picks_only_matching_board() {
        let c = candidates(&sample(), "px4_fmu-v6c", 10);
        assert_eq!(c.len(), 2);
        assert!(c.iter().all(|x| x.asset == "px4_fmu-v6c_default.px4"));
        assert_eq!(c[0].channel, "stable");
        assert_eq!(c[1].channel, "beta");
        assert_eq!(c[0].tag, "v1.18.0");
        assert_eq!(c[0].size, 1774382);
    }

    #[test]
    fn unknown_board_is_none_not_guessed() {
        assert!(board_prefix(65535).is_none());
        assert_eq!(board_prefix(56), Some("px4_fmu-v6c"));
    }

    #[test]
    fn limit_and_garbage_are_safe() {
        assert!(
            candidates(
                &serde_json::json!({ "message": "rate limited" }),
                "px4_fmu-v6c",
                10
            )
            .is_empty()
        );
        assert_eq!(candidates(&sample(), "px4_fmu-v6c", 1).len(), 1);
        assert!(candidates(&sample(), "nonexistent_board", 10).is_empty());
    }
}

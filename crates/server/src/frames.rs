//! 控制帧的类型化表示 —— `proto/*.md` 的代码镜像。
//!
//! ## 为什么要有这个文件
//!
//! 全站 51 种 WS 控制帧，此前**全部**用 `serde_json::json!` 宏现场拼（179 处），
//! 编译器一次都没参与。代价是：
//!
//! * 字段名拼错（`endpoint` 写成 `endPoint`）编译通过、测试通过、前端收不到；
//! * 同一种帧在两个地方拼，字段集合慢慢分叉（`link.status` 就曾经这样）；
//! * 唯一的防线是前端手写的 interface + `scripts/check-proto-types.mjs` 的字符串 grep。
//!
//! 这里把帧变成 `#[serde(tag = "type")]` 的强类型枚举：`type` 由变体名决定、
//! 字段由结构决定，改名/改类型会在**编译期**炸。
//!
//! ## 范围（本轮）
//!
//! 先迁移「连接与错误」这一族 + `pong`：`auth_required` / `error` / `pong` /
//! `status` / `link.status` / `link.switching` / `link.error` / `link.disconnected`。
//! 这一族正好是「用户点了按钮却没反应」时最需要准确的几帧，也是前端 `decode.ts`
//! 最早定义的一批 interface。
//!
//! 其余（hello / stats / statustext / params.* / mission.* / log.* / replay.* /
//! rtk.* / raw.*）仍走 `json!`，形状照本文件逐个迁：新增一个变体、把拼装点换掉、
//! 在下面的测试里加一行期望即可。**不追求一次迁完**——一次迁 50 种帧没人 review 得动。

use serde::Serialize;

/// 一条服务端 → 客户端的控制帧（JSON 文本）。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type")]
pub enum Frame {
    /// 需要先鉴权（连接一打开就发，此时还没有 token）。
    #[serde(rename = "auth_required")]
    AuthRequired { proto: u32 },

    /// 连接级错误。目前只会因为「未鉴权先发业务帧」与「回放控制用错数据源」出现。
    ///
    /// `message` 是可选的：`not_replay` 这条历史上就没带 message，
    /// 加字段会让前端已经写好的分支多一个 undefined 判断，先保持原样。
    #[serde(rename = "error")]
    Error {
        code: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },

    #[serde(rename = "pong")]
    Pong { t: f64, server_t: f64 },

    /// 老链路状态帧（proto/frames.md §2.1）。前端判定 live / replay 读的是它，
    /// 新增的 `link.status` 是叠加而不是替换。
    ///
    /// `mavlink_version` / `sysid` / `compid` 从 HEARTBEAT 学到：**没收到心跳时是 0**
    /// （0 是 MAVLink 里不存在的 sysid，`decode.ts` 的 interface 因此不能把它们当"一定有"；
    /// 但也不能不发——前端 interface 声明了它们，不发就是类型撒谎，这条是
    /// `scripts/check-frame-fields.mjs` 检出来的）。
    #[serde(rename = "status")]
    Status {
        link: &'static str,
        endpoint: String,
        mavlink_version: u8,
        sysid: u8,
        compid: u8,
        /// §3 field 43 mode_name 的字符串落点；契约里可选，缺失就不显示
        #[serde(skip_serializing_if = "Option::is_none")]
        mode: Option<String>,
    },

    /// 界面「连接状态」的唯一真值。`vehicle` 是派生量（3 秒内有心跳），
    /// 单独维护一个 bool 迟早会和 `hb_age_s` 不一致，所以由服务端算。
    #[serde(rename = "link.status")]
    LinkStatus {
        phase: &'static str,
        endpoint: String,
        since_s: f64,
        hb_age_s: Option<f64>,
        vehicle: bool,
        error: String,
    },

    /// 已接受切换请求，正在切。成功与否随后体现在 `link.status` 上。
    #[serde(rename = "link.switching")]
    LinkSwitching { endpoint: String },

    /// 链路命令被拒。`code` 取 `bad_request` / `bad_endpoint` / `busy` / `not_switchable`。
    #[serde(rename = "link.error")]
    LinkError { code: &'static str, message: String },

    /// 已主动断开（不会自动重连）。
    #[serde(rename = "link.disconnected")]
    LinkDisconnected,
}

impl Frame {
    /// 序列化成 WS 文本帧。
    ///
    /// 这里的 `expect` 是**唯一**允许的：变体全由基础类型（&'static str / String /
    /// f64 / bool / Option）组成，序列化不可能失败。真失败说明 serde 的实现坏了。
    pub fn to_text(&self) -> String {
        serde_json::to_string(self).expect("控制帧只由基础类型组成，序列化不会失败")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `type` 字段的值是**跨进程契约**（proto/frames.md + web/src/lib/decode.ts）。
    /// 改名字必须同时改文档与前端，这个测试就是那道门闩。
    #[test]
    fn type_names_are_the_contract() {
        let cases = [
            (Frame::AuthRequired { proto: 1 }, "auth_required"),
            (
                Frame::Error {
                    code: "auth_failed",
                    message: None,
                },
                "error",
            ),
            (
                Frame::Pong {
                    t: 1.0,
                    server_t: 2.0,
                },
                "pong",
            ),
            (
                Frame::Status {
                    link: "connected",
                    endpoint: "tcp:127.0.0.1:5760".into(),
                    mavlink_version: 2,
                    sysid: 1,
                    compid: 1,
                    mode: None,
                },
                "status",
            ),
            (
                Frame::LinkStatus {
                    phase: "connected",
                    endpoint: "serial:COM14:115200".into(),
                    since_s: 1.5,
                    hb_age_s: Some(0.4),
                    vehicle: true,
                    error: String::new(),
                },
                "link.status",
            ),
            (
                Frame::LinkSwitching {
                    endpoint: "auto".into(),
                },
                "link.switching",
            ),
            (
                Frame::LinkError {
                    code: "busy",
                    message: "上一次切换还没处理完".into(),
                },
                "link.error",
            ),
            (Frame::LinkDisconnected, "link.disconnected"),
        ];
        for (frame, want) in cases {
            let v: serde_json::Value = serde_json::from_str(&frame.to_text()).unwrap();
            assert_eq!(v["type"], want, "{}", frame.to_text());
        }
    }

    #[test]
    fn link_status_shape_matches_frontend_interface() {
        let f = Frame::LinkStatus {
            phase: "idle",
            endpoint: String::new(),
            since_s: 0.0,
            hb_age_s: None,
            vehicle: false,
            error: String::new(),
        };
        let v: serde_json::Value = serde_json::from_str(&f.to_text()).unwrap();
        // 前端 decode.ts 的 LinkStatusFrame 就是这 6 个字段 + type
        for k in [
            "type", "phase", "endpoint", "since_s", "hb_age_s", "vehicle", "error",
        ] {
            assert!(v.get(k).is_some(), "缺字段 {k}");
        }
        assert!(v["hb_age_s"].is_null(), "没有心跳时必须是 null，不是 0");
        assert_eq!(v.as_object().unwrap().len(), 7);
    }

    #[test]
    fn error_message_is_omitted_when_absent() {
        let v: serde_json::Value = serde_json::from_str(
            &Frame::Error {
                code: "not_replay",
                message: None,
            }
            .to_text(),
        )
        .unwrap();
        assert!(v.get("message").is_none(), "没传 message 就不该出现这个键");
    }
}

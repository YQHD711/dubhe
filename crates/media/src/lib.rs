//! media —— 视频链路的纯协议与流处理逻辑（无 I/O、无 async、无外部依赖）。
//!
//! | 模块 | 职责 |
//! |---|---|
//! | [`rtp`] | RTP 固定头解析（CSRC / 扩展 / padding） |
//! | [`h264`] | H.264 RTP depacketizer（单 NAL / STAP-A / FU-A）+ 访问单元重组 |
//! | [`avc`] | SPS/PPS → AVCDecoderConfigurationRecord（avcC）+ codec 字符串 + 宽高解析 |
//! | [`sdp`] | SDP 解析与 H.264 视频轨选择 |
//! | [`rtsp`] | RTSP 响应文本解析、消息定界、认证头识别 |
//! | [`wire`] | `/video/ws` 的 DV 二进制帧（16 字节头 + 载荷）编码/解码 |
//!
//! 网络部分（RTSP over TCP 客户端、tokio 任务、WebSocket 广播）在 `server::video*`。

pub mod avc;
pub mod h264;
pub mod rtp;
pub mod rtsp;
pub mod sdp;
pub mod wire;

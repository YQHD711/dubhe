# RGCS（RGCS）地面站

[![License: GPL v3+](https://img.shields.io/badge/license-GPL--3.0--or--later-blue.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/Rust-1.85%2B-orange.svg)](Cargo.toml)
[![Svelte 5](https://img.shields.io/badge/UI-Svelte%205%20%2B%20TypeScript-ff3e00.svg)](web/package.json)
[![Release](https://img.shields.io/github/v/release/YQHD711/rgcs)](https://github.com/YQHD711/rgcs/releases)

跨平台、前后端分离的 **ArduPilot / PX4 地面站**。核心飞行闭环对标 Mission Planner 的日常高频能力，
同时提供三档发行版、可组合面板工作台、本地与远程日志分析、RTSP 视频和 MAVLink v2 消息签名。

> **RGCS** 是北斗七星的第一颗星，中文名「RGCS」——古人靠它找北极星定方向，「枢」即中枢。
> 英文名用于包名 / 仓库 / 分发文件，中文界面显示「RGCS」。内部标识（crate 名、后端二进制 `gcsd`、
> 数据目录 `com.rgcs.gcs`、`localStorage` 前缀 `rgcs.*`）沿用旧名以保持用户缓存与布局兼容。

![RGCS地面站](docs/shot-live.png)

## 亮点

- **一套后端、四种形态**：浏览器 Web、Windows 桌面（Tauri 2）、Linux 服务端 / Jetson、Android App 共用同一套 `gcsd` 与前端。
- **三档发行版**：核心版 Core / 标准版 Standard / 拓展版 Extended，同一仓库按档裁剪面板与后端功能域（[EDITIONS.md](docs/EDITIONS.md)）。
- **完整飞行链路**：TCP / UDP / 串口 / BLE 连接，MAVLink v1+v2，遥测 HUD、地图（GCJ-02 与多源瓦片）、曲线、原始消息、任务上下传与动作白名单。
- **参数与日志**：ArduPilot pdef 4691 项 / PX4 `parameters.xml` 3092 项中文参数元数据，收藏与五态提示；DataFlash `.bin`、`.tlog`、MCAP / ULog 导入分析与回放。
- **固件刷写**：ArduPilot / PX4 `.apj` / `.px4` / `.bin` 经 bootloader 擦写与 CRC 校验，支持 AP ↔ PX4 互刷、PX4 官方版本列表。
- **安全与诊断**：MAVLink v2 消息签名（密钥脱敏、时间戳水位持久化、严格/允许未签名模式）、GNSS_INTEGRITY 干扰 / 欺骗指示、MAVLink Console、串口直通与 DShot（BLHeli 4way）直通。
- **拓展能力**：RTK / NTRIP 与 RTCM 注入、RTSP-over-TCP H.264 视频（WebCodecs）、测绘航线模板 / KML / ROI、围栏与 Rally、舵机 / 继电器全量配置、PID / 带宽调校、MCP 工具层与站内 AI、Foxglove 实时端点。

## 当前状态

**最新发布：[v0.3.0](https://github.com/YQHD711/rgcs/releases/tag/v0.3.0)**。
`v0.3.0` 发布流水线为三档产出 `gcsd` 后端归档（Windows / Linux x64 / Linux arm64）与 `web-dist-<edition>.tar.gz`；
Windows NSIS 安装包与 Android APK 由本仓库脚本本地构建后补传同一 Release。

**`main` 分支在 v0.3.0 之后追加（尚未发版）**：

- MAVLink v2 消息签名与设置界面（协议层 + 状态广播 + 防重放水位落盘）；
- `GNSS_INTEGRITY`（MAVLink 441）GPS 干扰 / 欺骗 / 认证 / RAIM 指示面板（核心版标配）；
- SERVO / RELAY 参数元数据升级为 ArduPilot 官方完整定义（`SERVOx_FUNCTION` 128 项枚举等）；
- 串口直通（`SERIAL_CONTROL` 的 TELEM / GPS / SERIAL0–9）与 DShot 直通（ArduPilot `AP_BLHeli` BLHeli 4way：接口查询、ESC 扫描、通用请求）。

功能盘点与对标缺口见 [docs/GAP-MP-QGC.md](docs/GAP-MP-QGC.md)（🟢 20 / 🟡 3 / 🔴 9，其中 4 项为明确不做）。

## 三档发行版

| 版本 | 面板数 | 内容 |
|---|---:|---|
| **核心版 Core** | 11 | 飞行监控、地图、任务与动作、参数、原始消息、数值表、RTK、GPS 完整性 |
| **标准版 Standard** | 39 | 核心版 + 相机、围栏、Rally、校准、装机检查、备份、日志、3D、固件刷写、RTSP 视频、12 个声明式参数面板 |
| **拓展版 Extended**（默认） | 47 | 标准版 + PID / 频谱 / 流率 / 虚拟摇杆、MAVLink Console、串口 / DShot 直通、舵机与继电器全量配置、MCAP/Foxglove、站内 AI |

**47 个面板**（含 14 个声明式项），**18 套预设布局**：飞行 / 姿态 / 装机 / 硬件 / 舵机与继电器 / 传感器 / IMU / 调校 / 振动 / 链路诊断 / 调试分析 / 安全 / 装机检查 / 参数配置 / 规划 / 相机与云台 / 差分定位 / 日志分析。

其中 **14 个声明式面板**（一份 JSON 驱动，7 种字段类型）覆盖常用飞控参数配置，复杂交互面板为独立 Svelte 组件。
RTK 与 GPS 完整性三档标配；视频功能属于标准版与拓展版。
面板分配以根目录 [editions.json](editions.json) 为单一真源，详见 [docs/EDITIONS.md](docs/EDITIONS.md)。

## 下载与安装

从 [Releases](https://github.com/YQHD711/rgcs/releases) 下载对应产物：

| 平台 | 产物 | 说明 |
|---|---|---|
| Windows | `RGCS-{Core,Standard,Extended}_0.3.0_windows-x64.zip` | `gcsd.exe` + `web/`，解压后运行 `gcsd.exe --web web` |
| Linux x64 / arm64 | `RGCS-{Core,Standard,Extended}_0.3.0_linux-{x64,arm64}.tar.gz` | 同上，适合服务器 / Jetson Orin |
| 纯前端 | `web-dist-{core,standard,extended}.tar.gz` | 交给任意 `gcsd --web <目录>` 托管 |
| Windows 安装包 | `scripts/build-desktop.ps1 -Edition <core\|standard\|extended>` | 本地生成 NSIS 安装程序（支持 `/S /D=<目录>` 静默安装） |
| Android | `scripts/build-android.ps1 -Edition <core\|standard\|extended>` | 本地生成 arm64-v8a APK（minSdk 24，内嵌 gcsd） |

目标平台：**Windows x64、Linux x64、Linux aarch64（Jetson Orin）、Android、Web**；不提供 macOS / iOS。

## 快速开始

从源码构建并启动 Web 版：

```powershell
# 前端（Node 20+，pnpm）
cd web
pnpm install
pnpm build
cd ..

# 后端（Rust 1.85+）：连 SITL / 真机串口 / 局域网
cargo run -p gcsd -- --source tcp:127.0.0.1:5760 --web web/dist
cargo run -p gcsd -- --source serial:COM7:57600 --web web/dist
cargo run -p gcsd -- --source tcp:127.0.0.1:5760 --listen 0.0.0.0:8080 --token <随机串> --web web/dist

# 录制与回放
cargo run -p gcsd -- --source tcp:127.0.0.1:5760 --record data/run.mcap --record-tlog data/run.tlog
cargo run -p gcsd -- --source mcap:data/run.mcap --listen 127.0.0.1:8080 --web web/dist
```

浏览器打开 `http://127.0.0.1:8080`。SITL 默认入口是 TCP 5760；连真机时 Windows COM10 以上会自动规范为 `\\.\COM10`。

按发行版构建：`node scripts/build-edition.mjs <core|standard|extended>`；桌面端与 Android 使用 `scripts/build-desktop.ps1` / `scripts/build-android.ps1`。

## 功能一览

| 领域 | 能力 |
|---|---|
| 链路与遥测 | TCP / UDP / 串口 / BLE / tlog / MCAP / SITL 数据源；60+ 遥测字段；断线重连、链路看门狗、慢客户端丢帧；动态消息流率请求 |
| 飞行与操作 | HUD、姿态 / 地图 / 3D 场景、飞行模式提示、命令白名单 + ACK、GUIDED 位置目标保持、手动控制虚拟摇杆、执行器 / 电机测试 |
| 参数 | ArduPilot 4691 项 / PX4 3092 项中文元数据；读取 / 写入 / 重试 / 校验；收藏视角；14 个声明式参数面板（7 种字段类型） |
| 任务与规划 | 任务上下传、地图编辑、测绘模板（网格 / 走廊 / 结构）、KML / JSON 导入导出、ROI、围栏、Rally、Home 与返航 / 降落命令 |
| 校准与装机 | 加速度计六面校准、罗盘校准、传感器校准合集、RC / 机架 / 执行器、装机检查、配置备份恢复 |
| 日志与分析 | DataFlash `.bin`、`.tlog`、DataFlash `.bin` / `.tlog` / ULog / MCAP；曲线、字段统计、机载日志下载；回放控制；日志导入与回放 |
| 固件 | ArduPilot 官方索引、PX4 版本索引（stable / beta）、URL、本机文件；bootloader 擦写、CRC 校验、AP ↔ PX4 互刷 |
| 定位与安全 | RTK / NTRIP、RTCM 注入、RTK 数据面；GPS 完整性（GNSS_INTEGRITY）、MAVLink v2 签名、围栏与失效保护参数面板 |
| 视频与载荷 | RTSP-over-TCP H.264 → WebCodecs 解码、截图、全屏、重连、按需关键帧；相机 / 云台 / 载荷命令 |
| 专业调校 | PID / 带宽分析、频谱与 IMU 振动、消息流率、参数调校、舵机 / 继电器全量配置、串口 / DShot 直通、MAVLink Console |
| 扩展 | MCP 工具层、站内 AI 助手、Foxglove 实时端点、MCAP 录制与回放、`.tlog` 录制 |
| 界面 | 47 个面板、18 套预设、可拖拽分屏布局、中文 / 英文 i18n、暗色主题、语音播报、触屏与移动端适配 |

## 架构

```
飞控 ── MAVLink ──► transport ──► mav-core ──► gcsd ──► server (axum + WebSocket) ──► web (Svelte 5)
                                      │          │
                                      ▼          ├── telemetry / params / mission / logparse / firmware / tuning
                                 recorder     ├── media (RTSP / H264 / RTP)
                                              └── agent (MCP + AI)
桌面壳 desktop/ (Tauri 2) ── spawn sidecar gcsd ──┘
Android ── 内嵌 gcsd::run + WebView ──────────────┘
```

| 路径 | 内容 |
|---|---|
| `crates/mav-core` | MAVLink v1/v2、all 方言、会话监督、v2 消息签名、流率请求 |
| `crates/transport` | `Duplex` 抽象：TCP / UDP / 串口 / BLE / tlog |
| `crates/telemetry` | 遥测聚合与单位归一 |
| `crates/server` | axum HTTP + WebSocket，二进制遥测帧 + JSON 控制帧 |
| `crates/params` / `mission` / `logparse` | 参数索引与写入、任务状态机、日志解析 |
| `crates/firmware` / `tuning` / `recorder` / `agent` | 固件刷写、调校算法、MCAP 录制、MCP / AI |
| `crates/media` | RTSP / SDP / RTP / H.264 协议层 |
| `crates/gcsd` | 主程序（同时是 lib，供桌面壳与 Android 内嵌） |
| `web` | Vite + Svelte 5 + TypeScript，Canvas 2D 自绘 |
| `desktop` | Tauri 2 原生外壳（Windows NSIS / MSI） |
| `proto/` | 前后端契约：frames / params / raw / replay / mission / command / log / firmware / rtk / tiles / foxglove / video / console / signing / gnss / passthrough / rally / fence 等 18 份 |

## 验证

全部测试在本机（Windows，2026-12-15）通过：

| 层 | 命令 | 结果 |
|---|---|---|
| Rust 单测 / 集成 | `cargo test --workspace --offline` | **627 passed / 0 failed** |
| Rust 静态检查 | `cargo clippy --workspace --all-targets --offline -- -D warnings` | 通过 |
| 前端逻辑测试 | `cd web; pnpm test` | **257 passed / 0 failed** |
| 前端类型 / 代码风格 / 格式 | `pnpm check`、`pnpm lint`、`pnpm format:check`、`pnpm build` | 0 errors，构建通过 |
| 契约检查 | `check-dsl-types`、`check-proto-types`、`check-frame-fields`、`check-i18n`、`check-cmd-numbers`、`check-panel-aliases`、`check-doc-counts` | 全部通过 |
| 直通端到端冒烟 | 假飞控（MAVLink v2 + BLHeli 4way）+ 真实 debug gcsd + WebSocket | 14 项断言通过 |
| 视频端到端 | 假 RTSP 源 + Edge WebCodecs；真实笔记本摄像头（640×480 H.264） | 28 项断言通过 |

更完整的历史证据与复现命令见 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md)。提交前可运行 `powershell -File scripts/pre-commit.ps1`。

## 已知边界

- 单机单链路地面站：不做多机编队、不做 SITL / HIL 启动管理、不做插件机制 / Python 脚本；
- 平台只覆盖 Windows / Linux / Android / Web，不做 macOS 与 iOS；
- 视频仅支持 RTSP-over-TCP、H.264、Basic 认证与 WebCodecs（Chromium 内核）；音频、仪表叠加、H.265、RTSP over UDP、Digest / RTSPS、PLI / NACK、WebRTC / MSE 降级尚未实现；
- MAVLink 签名认证完整性但不加密，密钥以明文存于本机设置文件；未与真实飞控同密钥联调；
- GPS 完整性仅展示接收机上报的 `GNSS_INTEGRITY`，不解析 UBX / NMEA、不做安全结论；依赖固件实际发送该消息；
- 串口直通与 DShot（BLHeli 4way）直通已在假飞控上端到端验证，尚未在真实电调 / 飞控上实测；DShot 直通提供接口查询、ESC 识别与通用 4way 请求，不含固件刷写与配置向导；
- 地形剖面 / 地形跟随、GeoTAG、NMEA 输出、天线跟踪、PX4 component metadata 在线下发尚未实现（见 [docs/GAP-MP-QGC.md](docs/GAP-MP-QGC.md)）；
- 需要真实硬件才能完成的验证（六面校准全流程、电机 / 云台实际动作、RC 有数据渲染、真机互传航线 / 日志对比等）在文档中如实标注为待验证。

## 文档

- [docs/SUMMARY.md](docs/SUMMARY.md) —— 当下状态与证据总结（先看这个）
- [docs/GAP-MP-QGC.md](docs/GAP-MP-QGC.md) —— 对标 Mission Planner / QGroundControl 的缺口盘点
- [docs/EDITIONS.md](docs/EDITIONS.md) —— 三档发行版能力边界、Cargo feature、构建与发布
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) —— 开发环境、架构、构建、调试、约定与发布
- [docs/HANDOFF.md](docs/HANDOFF.md) —— 交接：十分钟跑起来、代码地图、已知边界
- [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) —— 验收清单：结论、数字与复现命令
- [docs/PROGRESS.md](docs/PROGRESS.md) —— 进度与实测记录
- [docs/DECISIONS.md](docs/DECISIONS.md) —— 架构决策记录
- [docs/STUDIO.md](docs/STUDIO.md) / [docs/PANEL_DSL.md](docs/PANEL_DSL.md) —— 面板工作台与声明式面板
- [docs/PITFALLS.md](docs/PITFALLS.md) —— 踩过的坑与根因
- [docs/PROVIDERS.md](docs/PROVIDERS.md) / [docs/I18N.md](docs/I18N.md) / [docs/AGENT-MCP.md](docs/AGENT-MCP.md) —— 地图源、国际化、MCP 与站内 AI
- 协议契约：[proto/](proto/)（[签名](proto/signing.md)、[GPS 完整性](proto/gnss.md)、[串口与 DShot 直通](proto/passthrough.md)、[视频](proto/video.md) 等）
- [CONTRIBUTING.md](CONTRIBUTING.md) / [SECURITY.md](SECURITY.md) —— 贡献方式（DCO `Signed-off-by`）与漏洞报告

## 贡献与许可证

欢迎提交 Issue 与 Pull Request。提交请使用 `git commit -s` 附加 `Signed-off-by`；
改动前后分别运行 Rust 与前端测试及契约检查，详细流程见 [CONTRIBUTING.md](CONTRIBUTING.md)。

本项目以 **GNU General Public License v3.0 or later** 发布，全文见 [LICENSE](LICENSE)。
选择 GPLv3 与 ArduPilot / PX4 / QGroundControl / Mission Planner 生态一致；修改版分发需一并提供源码。
第三方依赖以 MIT / Apache-2.0 为主，唯一的 copyleft 依赖是 `serialport`（MPL-2.0，文件级，与 GPL 兼容）。

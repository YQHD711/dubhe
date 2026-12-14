# RGCS（RGCS）地面站

跨平台、前后端分离的 **ArduPilot / PX4** 地面站。**能力对标 Mission Planner 的日常高频部分**，不追求对标它的全部代码。

> 名字：**RGCS** 是北斗七星的第一颗星，中文名"RGCS"——古人靠它找北极星定方向，"枢"即中枢，
> 正是地面站做的事。英文名用于包名 / 仓库 / 分发文件，**中文界面一律显示"RGCS"**（顶栏、窗口标题）。
> 内部标识（crate 名、二进制 `gcsd`、数据目录 `com.rgcs.gcs`、`localStorage` 前缀 `rgcs.*`）
> 沿用旧名，改了会让老用户的参数缓存、瓦片缓存与布局失效（见 [DEVELOPMENT.md §10](docs/DEVELOPMENT.md#10-改名与兼容)）。

二进制名 `gcsd`。目标平台：**Windows x64 / Linux x64 / Linux aarch64（Jetson Orin）**，不做 macOS（[D-003](docs/DECISIONS.md)）。

## 现状

**当前版本 v0.3.0**（[Releases](https://github.com/YQHD711/rgcs/releases/tag/v0.3.0)）。

本版起提供**三档发行版**（核心版 Core / 标准版 Standard / 拓展版 Extended，**RTK 三档标配**，视频功能在标准版/拓展版；详见 [docs/EDITIONS.md](docs/EDITIONS.md) 与 [proto/video.md](proto/video.md)）。
发布流水线（`.github/workflows/release.yml`）为每档产出 `gcsd` 后端归档与 `web-dist-<edition>.tar.gz`；Windows 安装包与 Android APK 由 `scripts/build-desktop.ps1 -Edition <id>` / `scripts/build-android.ps1 -Edition <id>` 本地构建后补传到同一 Release。

**五个阶段全部实现**，并各有一批实测证据（见 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md)）：

| 阶段 | 能力 |
|---|---|
| 0 | 只读监控器：HUD / 地图（GCJ-02）/ 3D 场景 / 曲线 / 原始消息 / 数值表 |
| 1 | 参数只读：pdef 索引 4691 条（ArduPilot）/ PX4 `parameters.xml` 3092 条（1.18）；参数说明与短名全量中文 |
| 2 | 参数写入 + **14 个声明式面板**（一份 JSON 驱动，7 种字段类型） |
| 3 | 任务规划（上下传、地图编辑）+ 控制动作（命令白名单 + ACK） |
| 4 | 日志分析：DataFlash `.bin` / `.tlog` / MCAP 回放 + 曲线 |
| 5 | **固件刷写**：ArduPilot 索引 / **PX4 官方版本（可选 stable/beta）** / URL / 本机文件 → bootloader 擦写 + CRC 校验；AP ↔ PX4 可互刷（见下） |

**46 个面板**（含 14 个声明式项；新增「机架」页；罗盘 / 空速计 / 电池监控已并入「传感器校准」，电机测试已并入「执行器」，通用「可选定义」面板已删除），18 套预设布局：
飞行 / 调试分析 / 传感器调校 / 规划 / 日志分析 / 参数调校 / 安全设置 / 装机检查。
覆盖监控、参数、任务、日志、传感器调校、围栏、载荷控制、装机引导。

> 完整的当下状态与验证证据见 [docs/SUMMARY.md](docs/SUMMARY.md)。

四端共用同一份后端与同一份 UI（每档发行版产物见 [Releases](https://github.com/YQHD711/rgcs/releases)）：

| 端 | 产物 / 用法 |
|---|---|
| **网页** | 由 `gcsd --web web/dist` 直接托管；发布产物为 `web-dist-<core\|standard\|extended>.tar.gz`，本地可用 `node scripts/build-edition.mjs <core\|standard\|extended>` 构建 |
| **Windows** | 本地构建：`scripts/build-desktop.ps1 -Edition <core\|standard\|extended>` → `dist/desktop/<Core\|Standard\|Extended>/RGCS-<English>_<ver>_x64-setup.exe`（NSIS，支持 `/S /D=<目录>` 静默安装） |
| **Android** | 本地构建：`scripts/build-android.ps1 -Edition <core\|standard\|extended>` → `dist/android/<Core\|Standard\|Extended>/RGCS-<English>_<ver>_arm64-v8a.apk`（minSdk 24；内嵌 gcsd，USB-OTG / 网络都能连飞控） |
| **Linux** | 发布流水线按档产出 `RGCS-<Core\|Standard\|Extended>_<ver>_linux-x64.tar.gz` 与 `..._linux-arm64.tar.gz`（x64 与 Jetson Orin；由 CI 原生构建） |

## 快速开始

```powershell
# 连 SITL（SITL 默认入口是 tcp 5760，不是 UDP 14550）
cargo run -p gcsd -- --source tcp:127.0.0.1:5760 --web web/dist

# 3) 连真机串口（Windows 上 COM10+ 会自动规范成 \\.\COM10）
cargo run -p gcsd -- --source serial:COM7:57600 --web web/dist

# 4) 局域网 / iPad：必须给 token，否则拒绝启动
gcsd --source tcp:127.0.0.1:5760 --listen 0.0.0.0:8080 --token <随机串> --web web/dist
#    iPad 打开 http://<笔记本IP>:8080/?token=<随机串>
#    若打不开，先检查 Windows 防火墙是否放行了该端口（启动日志会提示）

# 5) 录日志 / 回放
gcsd --source tcp:127.0.0.1:5760 --record data/run.mcap --record-tlog data/run.tlog
gcsd --source mcap:data/run.mcap --listen 127.0.0.1:8080    # 回放
```

浏览器打开 `http://127.0.0.1:8080`。

## 目录

| 路径 | 内容 |
|---|---|
| `crates/mav-core` | MAVLink v1/v2 双栈、心跳、消息广播、会话监督 |
| `crates/transport` | `Duplex` 抽象：TCP / UDP(in,out) / 串口 / tlog 回放 |
| `crates/telemetry` | 60 字段聚合器，内部单位统一 SI，脏标记 |
| `crates/server` | axum + WebSocket，定长二进制帧，慢客户端丢帧 |
| `crates/params` | pdef 索引 + 拉取状态机 + 写入队列 |
| `crates/mission` | 任务模型、diff、上下传状态机 |
| `crates/logparse` | DataFlash `.bin`（2 份真实日志 93k/119k 记录）与 `.tlog` |
| `crates/firmware` | 固件容器（`.apj` / `.px4`）、bootloader 协议、ArduPilot 索引 + PX4 版本索引 |
| `crates/recorder` | MCAP 录制（foxglove SDK）+ Foxglove 实时端点 |
| `crates/tuning` | PID / 带宽分析（按固件家族读参数） |
| `crates/agent` | MCP 工具层 + 站内 AI 的数据与策略外壳 |
| `crates/gcsd` | 主程序。**同时是 lib**（`gcsd::run`），供原生壳内嵌 |
| `desktop/` | Tauri 2 原生外壳（Win 安装包约 8.7 MB） |
| `web` | Vite + Svelte 5 + TS 前端，Canvas2D 自绘 |
| `proto/` | **前后端契约**：frames / params / raw / replay / mission / command / log / firmware / rtk / tiles / foxglove |

## 验证

验证分三层，彼此独立：

| 层 | 命令 | 前提 | 回答 |
|---|---|---|---|
| 门禁 | `scripts/pre-commit.ps1` | 无 | 代码能过 CI 吗（9 项） |
| **自检** | `node scripts/probe-check.mjs` | SITL（缺则 SKIP） | 验证工具本身还能跑吗（6 项） |
| 回归 | `node scripts/regression.mjs` | SITL + gcsd | 业务功能正常吗（12 项） |

> 中间那层是补出来的：round 49 发现 `ui-smoke` 加进回归后**从未成功运行过**，
> 因为它一碰就崩，而那 15 轮里我只跑过子集。验证工具坏了比代码坏了更糟——
> 它的失败模式是给你一个**假通过**。

```powershell
# 提交前门禁：与 CI 完全对齐的 9 项（项数以脚本里的 Step 编号为准）
powershell -File scripts/pre-commit.ps1

# 探针自检 6 项：其中 ui-smoke / foxglove 需要遥测，脚本会自动拉专用 SITL 实例
# （--instance 10/11，端口 5860/5870，不占你手边的 5760）
# 找不到 SITL 时这两项记 SKIP，整轮退出码 3 —— 既不是 0 也不是 1
node scripts/probe-check.mjs

# 端到端回归 12 项（需要 SITL + gcsd 在跑）
node scripts/regression.mjs

# 传输层（自己起临时 gcsd，不占 8080）
node scripts/transport-e2e.mjs

# 安全边界 / 鉴权 / 多客户端浸泡
node scripts/security-probe.mjs
node scripts/auth-probe.mjs ws://127.0.0.1:8080/ws <token>
node scripts/soak.mjs 60 3
```

**每一条结论的数字与复现命令都在 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) 里**，
包括明确标注为「没有验证」的项。

## 文档

* **[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) —— 开发说明：环境 / 架构 / 构建 / 调试 / 约定 / 发布（新上手先看这个）**
* **[docs/HANDOFF.md](docs/HANDOFF.md) —— 交接说明：10 分钟跑起来 / 代码地图 / 已知边界**
* [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) —— 验收清单：结论 + 数字 + 复现命令
* [docs/PROGRESS.md](docs/PROGRESS.md) —— 进度与实测记录（含失败的尝试）
* [docs/PITFALLS.md](docs/PITFALLS.md) —— 踩过的坑，每条都有现象与根因
* [docs/DECISIONS.md](docs/DECISIONS.md) —— 架构决策记录（D-001..D-014，其中 D-014 是固件刷写）
* [docs/STUDIO.md](docs/STUDIO.md) —— 面板工作台设计
* [docs/PANEL_DSL.md](docs/PANEL_DSL.md) —— 声明式面板的 7 种字段类型
* [docs/EDITIONS.md](docs/EDITIONS.md) —— 三档发行版（Core / Standard / Extended）：能力边界、构建、命名与发布流水线
* [docs/PROVIDERS.md](docs/PROVIDERS.md) —— 地图 provider 坐标系实测表
* [docs/REVIEW.md](docs/REVIEW.md) / [PLAN](docs/PLAN.md) / [TASKS](docs/TASKS.md) —— 原始规划与审阅
* [CONTRIBUTING.md](CONTRIBUTING.md) / [SECURITY.md](SECURITY.md) —— 怎么贡献（DCO 签名）/ 怎么报漏洞（别开公开 issue）

## 固件刷写（曾经的硬边界，现在做了）

早期版本的这一节写的是「固件刷写 / bootloader **不做**」。改了主意，理由只有一条：
**装机现场最需要它的时候，恰好没有第二台电脑**（飞场、船上、田里）。
让用户为了刷一次固件回去开 Mission Planner，等于把已经连着飞控的地面站废掉一半。

| 做 | 不做 |
|---|---|
| ArduPilot / PX4 的 `.apj` / `.px4` / 裸 `.bin` | 厂家私有 DFU 工具链 |
| 经典 bootloader 协议（AP_Bootloader 与 PX4 BL 共用） | SWD / JTAG |
| 直连串口；官方索引 / URL / 本机文件三种来源 | libusb 的 STM32 DFU |
| 先校验型号 → 擦 → 写 → CRC → 重启，可取消 | 「恢复出厂」这类无回滚路径的操作 |

* **PX4 版本选择**：`GET /firmware/px4?board_id=<n>` 从 GitHub Releases 列出这块板能用哪些版本（stable / beta / 历史），板号到资产的映射表在 `crates/firmware/src/px4_index.rs`；查不到映射就明确拒绝，不猜板名。
* 契约（REST + WS 帧）：[proto/firmware.md](proto/firmware.md)
* 协议实现与实测：[crates/firmware/src/bl.rs](crates/firmware/src/bl.rs)、[source.rs](crates/firmware/src/source.rs)
* 决策记录：[D-014](docs/DECISIONS.md)
* 下载探针（可复现的加速结论）：`cargo run -p firmware --example fetch_probe -- <url>`

## 仍然不做的事（硬边界）

冷门配置面板、SITL 启动管理、视频流、多机编队。
遇到这些需求，用 Mission Planner 兜底。

## 许可证

本项目以 **GNU General Public License v3.0 or later** 发布，全文见 [LICENSE](LICENSE)。

为什么是 GPL-3.0-or-later 而不是 MIT / Apache-2.0：

* **生态一致**——ArduPilot 固件、QGroundControl、Mission Planner 都是 GPLv3。保持一致意味着
  将来参考、复用它们的具体实现（协议细节、刷写流程）没有法律摩擦，也不必在"能不能看那份源码"上纠结。
* **对等开源**——你完全可以拿 RGCS 做商业服务、卖硬件、给客户部署；但只要**分发修改版**，
  就得一并提供源码。这一条正好挡住"改一改闭源打包卖"。
* **不是 AGPL**——地面站是本地工具，没有"通过网络提供服务也要开源"的诉求。

第三方依赖以 MIT / Apache-2.0 为主；唯一的 copyleft 是 `serialport`（MPL-2.0，文件级，
与 GPL 兼容）。复核方式：`cargo metadata --format-version 1 | jq '.packages[].license'`。

不想用 copyleft？换许可证只改三处（不涉及任何代码）：
`Cargo.toml` 的 `[workspace.package] license`、`desktop/Cargo.toml` 的 `license`、
以及 `web/package.json` / `desktop/package.json` 的 `license` 字段。Apache-2.0 是最省事的替代
（带专利授权，且与 Rust 生态一致）。

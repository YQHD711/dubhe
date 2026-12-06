# rgcs

跨平台、前后端分离的 ArduPilot 地面站。**能力对标 Mission Planner 的日常高频部分**，不追求对标它的全部代码。

二进制名 `gcsd`。目标平台：**Windows x64 / Linux x64 / Linux aarch64（Jetson Orin）**，不做 macOS（[D-003](docs/DECISIONS.md)）。

## 现状（阶段 0 第一轮）

只读监控器：链路 → 聚合 → WebSocket → 浏览器 HUD。**不向飞控写任何东西。**

```powershell
# 用合成数据（不需要 SITL / 不需要飞控）
cargo run -p gcsd -- --synth --listen 127.0.0.1:8080 --web web/dist

# 连 SITL（SITL 默认入口是 tcp 5760，不是 UDP 14550）
cargo run -p gcsd -- --source tcp:127.0.0.1:5760 --web web/dist

# 连真机串口（Windows 上 COM10 及以上会自动写成 \\.\COM10）
cargo run -p gcsd -- --source serial:COM7:57600 --web web/dist

# 给局域网（iPad）用：必须给 token，否则拒绝启动
cargo run -p gcsd -- --source tcp:127.0.0.1:5760 --listen 0.0.0.0:8080 --token <随机串> --web web/dist
```

浏览器打开 `http://127.0.0.1:8080`。

## 目录

| 路径 | 内容 |
|---|---|
| `crates/mav-core` | MAVLink 编解码、v1/v2 双栈、心跳 1 Hz、消息广播 |
| `crates/transport` | 统一 `Duplex` 抽象：TCP / UDP(in,out) / 串口 / tlog 回放 |
| `crates/telemetry` | 60 个字段的聚合器，单位统一 SI，脏标记 |
| `crates/server` | axum + WebSocket，定长二进制数据帧，慢客户端丢帧 |
| `crates/gcsd` | 主程序：CLI、链路监督与重连、合成源 |
| `crates/params` `mission` `logparse` | 阶段 1/3/4 占位 |
| `web` | Vite + Svelte + TS 前端，Canvas2D HUD |
| `proto/frames.md` | **前后端唯一契约**（只有 Lead 能改） |

## 文档

* [docs/REVIEW.md](docs/REVIEW.md) —— 对 PLAN/TASKS/PITFALLS 的审阅意见（7 处必须改、5 处表述错误、4 个缺失任务）
* [docs/PLAN.md](docs/PLAN.md) / [docs/TASKS.md](docs/TASKS.md) / [docs/PITFALLS.md](docs/PITFALLS.md) —— 原规划（TASKS 末尾有 Lead 追加的任务）
* [docs/DECISIONS.md](docs/DECISIONS.md) —— 架构决策记录
* [docs/PROGRESS.md](docs/PROGRESS.md) —— 已完成 / 未完成 / 已知偏差

## 验证

```powershell
cargo test --workspace          # mav-core 6 / telemetry 7 / server 2 / transport 4
node scripts/verify-e2e.mjs     # 端到端：连上 gcsd，校验帧格式与频率
cd web; pnpm check; pnpm build  # 前端类型检查与构建
cd web; node scripts/smoke.mjs  # decode 契约单测（手拼字节，12 项）
```

## 不做的事（硬边界）

固件刷写 / bootloader、冷门配置面板、SITL 启动管理、原生 App、视频流、多机编队。
遇到这些需求，用 Mission Planner 兜底。

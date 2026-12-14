# 下一代地面站（Next-Gen GCS）实施计划

> 版本：v1.0
> 日期：2026-12-06（**范围边界快照：2026-12-14**）
> 状态：执行中（阶段 0–4 已完成，见 `docs/ACCEPTANCE.md`）
> 目标读者：本项目 Lead Agent + 并发执行 Agent

> **这份文档的 1.1 / 1.2 是 2026-12-06 的范围快照，不是当前状态。**
> 下面被划掉的两行在执行过程中改了判据并已实现。当前范围以
> `docs/TASKS.md` 的「明确不创建的任务」与 `docs/ACCEPTANCE.md` 为准。

---

## 0. 一句话目标

做一个**跨平台、前后端分离**的 ArduPilot 地面站，**能力对标 Mission Planner 的日常高频部分**，而不是对标它的全部代码。

---

## 1. 范围边界（最重要的一节，所有 Agent 必须先读完）

### 1.1 做（当前范围）

| 能力 | 优先级 | 说明 |
|---|---|---|
| 遥测显示：HUD、遥测面板 | P0 | 第一阶段的唯一目标 |
| 地图：瓦片、航点、飞机图标、轨迹 | P0 | 必须支持中国坐标系 |
| 参数：全量只读 + 搜索 + 对比 | P1 | 性能要明显优于 MP |
| 参数：写入 + 10 个高频配置面板 | P2 | 覆盖 90% 日常使用 |
| 任务规划：航点编辑、上传/下载 | P3 | — |
| 日志：DataFlash 解析、图表、回放 | P4 | — |

### 1.2 不做（当前范围外，禁止实现）

> 快照日期 2026-12-06。**划掉的两行已在执行中改判并实现**，保留原文是为了留痕。

| 能力 | 原因 |
|---|---|
| ~~**固件刷写 / bootloader 通讯**~~ | ~~变砖成本远大于收益，使用频率极低。团队继续用 Mission Planner 刷固件。~~ **2026-12 已实现**（D-014、ACCEPTANCE §29；ArduCopter 4.7.3 与 PX4 1.18.0 各真机刷写一次）。改判理由见 D-014 背景 |
| 51 个冷门配置面板 | 用 MP 兜底 |
| SITL 启动管理 | 用 MP 或命令行 |
| ~~**Android / iOS 原生 App**~~ | ~~用浏览器访问，见 2.3~~ **Android 已实现**（Tauri 2 + 内嵌 Rust 后端，`scripts/build-android.ps1`；APK 打包只差 Gradle 依赖的网络，见 HANDOFF §4）。**iOS 仍然不做** |
| 视频流 | 后续按需评估 |
| 多机 / 编队 / Swarm | 后续按需评估 |
| ~~Android 平板专用打包~~ | ~~用浏览器~~ **已实现**，与上一行同一条链路 |

> **铁律**：任何 Agent 都不得实现 1.2 中**未被划掉**的功能。若任务描述与 1.2 冲突，以 1.2 为准并上报 Lead。
> 已划掉的两项要改判，走 `docs/DECISIONS.md` 记一条，不要就地悄悄实现。

---

## 2. 架构定案

### 2.1 结构

```
┌────────────────────────────────────────────────────┐
│  Rust 后端 daemon（单静态二进制，无任何 UI 依赖）      │
│  MAVLink · 参数 · 任务 · 日志 · 串口/TCP/UDP        │
│  交叉编译目标：                                      │
│    x86_64-pc-windows-msvc                            │
│    x86_64-unknown-linux-gnu                          │
│    aarch64-unknown-linux-gnu   ← Jetson Orin         │
│    （不做 macOS，见 DECISIONS D-003）                 │
└──────────────────┬─────────────────────────────────┘
                   │ WebSocket（MessagePack 二进制帧）
      ┌────────────┼────────────┬────────────┐
      ↓            ↓            ↓            ↓
   桌面浏览器     iPad       另一台电脑      手机
                  浏览器
   ┌──────────────────────────────────────────────┐
   │ Web 前端（TS + Vite + Svelte）                 │
   │  WebGL2 自绘地图/HUD + Canvas2D 叠加           │
   └──────────────────────────────────────────────┘
```

### 2.2 为什么是这个架构

- 跨平台的真正难点是**外设**（串口/USB/BLE），不是渲染。把外设全部关进 Rust 后端，前端只剩 Web 标准能力，跨平台自然成立。
- MP 二十年没解决跨平台，根因是 WinForms 把 UI 和外设绑死在同一进程。
- 前后端分离免费换来一个 MP 做不到的能力：**一个后端，多个前端同时访问**。

### 2.3 杀手级特性：平板浏览器直连

```
笔记本跑 Rust 后端（连着飞控串口）
        ↓ WebSocket over WiFi
iPad / Android 平板 → Safari / Chrome 直接打开就能用
```

不装 APK、不用 Tauri、不用 Electron。**这是对 MP 的唯一结构性优势，成本几乎为零。**

---

## 3. 技术栈（锁定，不要自行更换）

### 3.1 后端

| 用途 | 选型 | 备注 |
|---|---|---|
| 异步运行时 | `tokio` | — |
| MAVLink | `mavlink` crate（rust-mavlink） | 必须启用 `ardupilotmega` 方言；同时支持 v1/v2 |
| 串口 | `tokio-serial` | Windows/Linux 通用 |
| UDP/TCP | `tokio` + `tokio-util` | — |
| HTTP + WebSocket | `axum`（含 ws feature） | 不要用 gRPC |
| 序列化 | `serde` + `rmp-serde` | MessagePack 二进制帧 |
| XML | `quick-xml` + `serde` | 解析 `apm.pdef.xml` |
| 数据库 | `sqlx` + SQLite | 参数缓存、日志索引 |
| 日志 | `tracing` + `tracing-subscriber` | 结构化 |
| CLI | `clap` | 启动参数 |
| 配置 | `toml` + `serde` | — |

**禁止引入**：gRPC、Docker、Kubernetes、微服务拆分、ORM 全自动迁移工具。

### 3.2 前端

| 用途 | 选型 | 备注 |
|---|---|---|
| 构建 | `vite` | 必须开 HMR |
| 语言 | TypeScript（strict） | — |
| 框架 | `svelte` | **不要用 React**。理由见 3.3 |
| 渲染 | WebGL2（自写或 `regl`） | 地图与 HUD 主渲染 |
| 叠加层 | Canvas2D | 文字、图标 |
| 图表 | `uPlot` | 日志曲线 |
| 二进制解码 | `@msgpack/msgpack` | — |

**禁止引入**：React、Redux、Vue、GraphQL、Electron、Tauri 作为必需形态。

### 3.3 为什么不用重框架

遥测 510 个字段以 30–50 Hz 更新。React 的虚拟 DOM diff 在这个频率是纯浪费；Redux 的不可变更新每秒生成上千对象，GC 压力直接显现。

**做法**：遥测数据走**双缓冲 + 脏标记**，渲染层直接从 `Float32Array` / `Int32Array` 读取并绘制，绕过框架响应式系统。框架只负责装配低频的配置面板。

---

## 4. 目录结构

```
rgcs/
├── Cargo.toml                  # workspace
├── rust-toolchain.toml         # 固定工具链版本
├── crates/
│   ├── mav-core/               # MAVLink 编解码、方言、v1/v2 双栈
│   ├── transport/              # 串口 / TCP / UDP / 文件回放
│   ├── telemetry/              # CurrentState 等价物、字段定义与单位
│   ├── params/                 # 参数服务 + pdef.xml 元数据
│   ├── mission/                # 任务/航点（P3 阶段才启用）
│   ├── logparse/               # DataFlash 解析（P4 阶段才启用）
│   ├── server/                 # axum + WebSocket + 订阅推流
│   └── gcsd/                   # 主二进制入口
├── web/
│   ├── package.json
│   ├── vite.config.ts
│   ├── src/
│   │   ├── main.ts
│   │   ├── lib/ws.ts           # WebSocket 客户端 + 重连
│   │   ├── lib/decode.ts       # MessagePack 帧解码
│   │   ├── state/telemetry.ts  # 双缓冲状态存储
│   │   ├── render/hud.ts       # WebGL2 HUD
│   │   ├── render/map.ts       # WebGL2 地图
│   │   ├── panels/             # 配置面板（Svelte）
│   │   └── views/              # 页面
│   └── public/
├── proto/                      # 帧格式定义（前后端共享契约）
│   └── frames.md
├── scripts/
│   ├── sitl.sh                 # 启动 SITL
│   ├── sitl.ps1
│   └── cross-build.ps1         # 交叉编译
├── data/
│   ├── apm.pdef.xml            # 从 ArduPilot 上游拉取
│   └── logs/                   # 测试用日志样本
└── docs/
    ├── PLAN.md                 # 本文件
    ├── TASKS.md                # 任务清单
    └── PITFALLS.md             # 已知陷阱
```

---

## 5. 阶段与验收标准

### 阶段 0：只读监控器（2–3 周）

**目标**：团队能立刻拿它看数据，零风险（不写任何东西到飞控）。

**交付**
- `mav-core`：MAVLink 解码，支持 v1/v2，ardupilotmega 方言
- `transport`：串口 + UDP + TCP
- `telemetry`：至少 60 个核心字段（姿态/位置/速度/电池/GPS/模式）
- `server`：WebSocket 订阅式推流
- 前端：HUD + 核心遥测面板 + 地图（含航点显示）

**验收（必须全部通过）**
1. SITL 连上后，HUD 渲染 30 Hz 以上
2. iPad Safari 打开 `http://<笔记本IP>:8080`，能看到实时 HUD 且不卡顿
3. 前端 CPU 占用 < 20%，后端 < 15%
4. 拔网线 3 秒后重插，前端自动重连，无需刷新
5. 与 MP 并排对照：同一架 SITL，姿态角读数差异 < 0.5°
6. `aarch64-unknown-linux-gnu` 交叉编译产物能在 Jetson Orin 上跑起来

> **阶段 0 的三个前置假设必须在第一周内验证掉**，不合格就调整架构，见 7.3。

### 阶段 1：参数只读（1 个月）

**交付**
- `params`：解析 `apm.pdef.xml`，建立 SQLite 索引
- 参数服务：全量拉取、增量更新、按名搜索
- 前端：参数表（虚拟滚动）、搜索、分组、对比 MP

**验收**
1. 全量 ~2800 参数首次加载 < 200 ms
2. 搜索响应 < 50 ms
3. 与 MP 的 `ConfigRawParams` 导出对比：参数名、值、单位**零差异**
4. 参数表滚动 60 fps

### 阶段 2：参数写入 + 10 个高频面板（2–3 个月）

**10 个面板（按优先级）**
1. 飞行模式（FlightModes）
2. 失效保护（FailSafe）
3. 电池监测（BatteryMonitoring）
4. 无线/遥控输入（RadioInput）
5. 罗盘（HWCompass）
6. 空速计（HWAirspeed）
7. 电机测试（MotorTest）
8. 基本调参（Arducopter / Arduplane）
9. 固件参数备份/恢复（FriendlyParams）
10. 全部参数（RawParams 增强版）

**每完成一个面板就必须验收一次**，不做批量验收。

**验收（每个面板）**
1. 在 SITL 上写入一组值，MP 读到完全相同的值
2. 非法值被拒绝且给出明确提示
3. 断线后重连，界面状态一致

### 阶段 3：任务规划（2 个月）

航点增删改、上传/下载、飞控端比对、地理围栏只读。

**验收**：与 MP 上传同一份航线，飞控端下载后逐点坐标一致（int32 度×1e7 精确相等）。

### 阶段 4：日志分析（1–2 个月）

DataFlash `.bin` 与 `.tlog` 解析、曲线、地图回放。

**验收**：用团队历史日志样本，与 MP 解析出的消息条数和关键字段值一致。

---

## 6. 任务分解（供并发 Agent 领取）

> 完整任务表见 `docs/TASKS.md`。这里给并行原则。

### 6.1 可以并行的任务

| 任务类型 | 并行度 | 原因 |
|---|---|---|
| 配置面板实现 | 4 组（硬件/机型/系统/工具） | 面板之间高度同构、互不依赖 |
| 地图 provider 模板 | 按 provider 分批 | 都是 URL 字符串模板 |
| 日志消息解析器 | 按消息类型 | 每种消息独立 |
| 传输层实现 | 串口/TCP/UDP/文件 各一个 | 接口统一 |

### 6.2 必须串行的任务

| 任务 | 原因 |
|---|---|
| MAVLink 核心解码与方言 | 全局基础，做错全盘错 |
| 遥测字段语义与单位 | 需要实测确认，不能猜 |
| 坐标系与地图投影 | 错一处全图偏 |
| 阶段验收 | 必须人工/实测确认 |

### 6.3 Agent 能力边界（重要）

| Agent 能做 | Agent 不能做 |
|---|---|
| 按已知规格批量实现 | **发现规格** |
| 面板按元数据生成 | 判断某字段在哪个固件版本有效 |
| provider 模板批量产出 | 判断坐标系偏移量 |
| 日志消息按格式解析 | 判断 bootloader 时序 |

**遇到「不知道正确规格」时，行为规范：**
1. 代码里留 `// TODO(unknown-spec): <具体不确定的点>`
2. 打一条 `tracing::warn!` 说明用了什么假设
3. 在 PR/交付说明中列出
4. **绝不允许臆造一个看起来合理的值蒙混过去**

---

## 7. 铁律与已知陷阱

详细版见 `docs/PITFALLS.md`。以下是必须记住的：

### 7.1 协议层不许现代化

| 项目 | 约束 |
|---|---|
| MAVLink | 必须同时支持 v1 与 v2。大量在役飞控只支持 v1 |
| 心跳 | 必须按 1 Hz 发送，不能"优化"掉 |
| 参数协议 | 逐条请求-应答，有超时重传，不能改成批量流式 |
| DataFlash | 2009 年的格式，必须原样兼容包括历史消息 ID |

### 7.2 单位与坐标（最容易出错）

| 坑 | 正确做法 |
|---|---|
| 航点坐标 | `int32`，单位是**度 × 1e7**，不是浮点度 |
| 高度 | 飞控内部多用**厘米**或**毫米**，不是米 |
| 电压 | 有的字段是 mV，有的是 V，须逐字段核对 |
| 角度 | 部分字段是 `int16` 度，部分是弧度 |
| 时间 | `time_boot_ms` 是开机毫秒，不是 Unix 时间 |
| 中国地图 | **GCJ-02 火星坐标偏移**，WGS84 与 GCJ-02 混用会让航点偏几百米 |
| 多实例 | 电池/IMU/GPS 有 1..9 多实例，索引不能写死 |

### 7.3 阶段 0 必须先验证的三个假设

| 假设 | 不过怎么办 |
|---|---|
| WebSocket 推 30 Hz × 510 字段前端不卡 | 改二进制定长帧，只推脏字段 |
| WebGL2 画 1000+ 航点在 iPad 上流畅 | 降级 Canvas2D + 分块渲染 |
| aarch64 单二进制在 Orin 上能通串口 | 退回 mono 跑 MP |

### 7.4 串口独占问题

MP 和新系统**不能同时连同一个串口**。联调时必须用：

```bash
# 让 SITL 起 Mavproxy 并转发成多个 TCP 端点
mavproxy.py --master=tcp:127.0.0.1:5760 --out=tcpin:127.0.0.1:5770 --out=tcpin:127.0.0.1:5771
# MP 连 5770，新系统连 5771
```

### 7.5 iOS Safari 的坑

- 页面切到后台会断 WebSocket，必须实现 `visibilitychange` 重连
- 不支持某些 WebGL2 扩展，绘制代码要有降级路径
- 必须通过 HTTPS 或 `localhost` 才允许部分 API，局域网 HTTP 访问时注意

---

## 8. 验证策略

**不做一次性双跑 oracle**（成本太高）。改为**每阶段增量对照**：

| 阶段 | 验证手段 | 成本 |
|---|---|---|
| 0 | 与 MP 并排跑同一架 SITL，肉眼 + 关键字段快照对比 | 低 |
| 1 | 参数全量导出对比（自动化 diff） | 低 |
| 2 | 每面板写完，SITL 写入后 MP 读值比对 | 中 |
| 3 | 航线往返坐标精确比对 | 低 |
| 4 | 日志解析输出与 MP 对比 | 中 |

**原则：每次验收都是可自动化的脚本，不是人肉点。**

---

## 9. 工程规范

| 项 | 要求 |
|---|---|
| 依赖管理 | Cargo workspace 统一 `Cargo.lock`；前端用 `pnpm` + lock |
| 中央版本管理 | workspace `[workspace.dependencies]` 统一版本，**禁止各 crate 自行指定版本** |
| CI | 编译 + clippy + 测试，Windows / Linux 两平台矩阵 + 一个 linux-arm64 交叉编译 job |
| 交叉编译 | `scripts/cross-build.ps1` 一键出三个目标产物（win-x64 / linux-x64 / linux-arm64） |
| 测试 | 每个 crate 至少：核心逻辑单测 + 一个集成测试 |
| 日志 | 全部走 `tracing`，禁止 `println!` |
| 错误处理 | `thiserror` 定义领域错误，`anyhow` 只用于 binary 层 |
| 格式化 | `cargo fmt` + `prettier`，CI 强制 |

---

## 10. 与 Mission Planner 的关系

- 本项目**不 fork MP**，是独立仓库
- MP 保留在团队工具箱内，用于：**固件刷写、冷门配置面板、SITL 启动、日志疑难排查**
- 目标不是"取代 MP"，是"让团队 80% 的日常操作不再需要 MP"
- 任何阶段停下来都是可接受的状态

---

## 11. 命名

项目代号 **rgcs**（可随时改）。二进制名 `gcsd`。

---

## 附：立即开始的第一步

Lead Agent 的第一个 sprint（3 天）：

1. 建 workspace 骨架 + `rust-toolchain.toml` + CI 配置
2. `mav-core`：接上 `mavlink` crate，能解出心跳与 ATTITUDE
3. `transport`：UDP 连 SITL（先不做串口）
4. `server`：一个 WebSocket 端点，推 ATTITUDE
5. `web`：Vite + Svelte + 一个能显示横滚/俯仰数字的页面
6. 跑通端到端：SITL → 后端 → 浏览器显示

**这一步跑通后，7.3 的三个假设就能开始验证。**
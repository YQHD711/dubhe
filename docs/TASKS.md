# 任务清单（Agent 执行用）

> **历史文档提示（2026-12-15）**：本文件是早期多 Agent 执行期的任务清单快照，勾选状态不代表当前实现。
> 当前能力、验证证据与未闭环项以 [SUMMARY.md](SUMMARY.md)、[GAP-MP-QGC.md](GAP-MP-QGC.md) 与 [ACCEPTANCE.md](ACCEPTANCE.md) 为准。

> 配套文档：NEXT-GEN-GCS-PLAN.md
> 用法：Lead Agent 从「待领取」中分配，每个 Agent 只领一个任务，完成后回报。
> 每个任务都有 **写范围**，并行时不得越界。

---

## Agent 行为规范（每个 Agent 必须先读）

1. **只做任务描述的范围内的事。** 不要顺手重构、顺手加功能。
2. **不确定规格时**：留 `// TODO(unknown-spec): <具体点>`，打 `tracing::warn!`，在交付说明里列出。**禁止臆造数值蒙混。**
3. **不得实现以下功能**（当前范围外）：冷门配置面板、SITL 启动管理、**iOS** 原生 App、视频流、多机编队。
   > 范围快照 2026-12-14。Android 原生端已实现（`scripts/build-android.ps1`），固件刷写也已实现（D-014）；
   > 完整的范围边界与改判记录见 `docs/PLAN.md` §1.2 与 `docs/DECISIONS.md`。
4. **协议层不许"现代化"**：MAVLink 必须支持 v1+v2；心跳 1 Hz；参数逐条请求应答；DataFlash 原样兼容。
5. **单位禁止猜**：航点坐标是 `int32` 度×1e7；高度常见厘米/毫米；电压可能 mV 或 V；`time_boot_ms` 不是 Unix 时间。**每个字段都要在注释里写明单位来源。**
6. **提交前自查**：`cargo fmt` / `cargo clippy` / `pnpm lint` 必须干净。

---

## 阶段 0：只读监控器（目标 2–3 周）

### T0-001 · Rust workspace 骨架
- **依赖**：无
- **并行**：❌ 所有任务等它
- **写范围**：`Cargo.toml`、`rust-toolchain.toml`、`crates/*/Cargo.toml`、`Cargo.lock`
- **内容**：7 个空 crate（mav-core / transport / telemetry / params / server / gcsd / mission），workspace `[workspace.dependencies]` 统一版本
- **验收**：`cargo build` 全绿；`cargo clippy -- -D warnings` 干净

### T0-002 · MAVLink 核心解码
- **依赖**：T0-001
- **并行**：❌ 基础层，做错全盘错
- **写范围**：`crates/mav-core/**`
- **内容**：接入 `mavlink` crate（`ardupilotmega` 方言），实现 v1/v2 双栈收发缓冲、心跳 1 Hz 定时器、消息分发
- **验收**：单测覆盖 v1 帧与 v2 帧解析；能解出 HEARTBEAT / ATTITUDE / GLOBAL_POSITION_INT

### T0-003 · 传输层 UDP
- **依赖**：T0-001
- **并行**：✅ 与 T0-002 可同时做
- **写范围**：`crates/transport/**`
- **内容**：统一 `Transport` trait（read/write/close）；UDP 实现（SITL 默认 14550/5760）
- **验收**：连上 SITL 收到心跳

### T0-004 · 传输层串口
- **依赖**：T0-003（trait 定稿）
- **并行**：✅ 与 T0-005/006/007 可同时做
- **写范围**：`crates/transport/src/serial*.rs`
- **内容**：`tokio-serial` 实现；波特率可配；断线重连
- **验收**：连真实飞控收到心跳

### T0-005 · 遥测状态 60 字段
- **依赖**：T0-002
- **并行**：⚠️ 需先定字段清单再并行
- **写范围**：`crates/telemetry/**`
- **内容**：姿态(roll/pitch/yaw)、位置(lat/lng/alt)、速度、地速、电池(电压/电流/剩余%)、GPS(星数/fix/hdop)、飞行模式、armed 状态
- **铁律**：每个字段注释写明**单位与来源消息**
- **验收**：与 MP 并排对照，姿态角差异 < 0.5°

### T0-006 · WebSocket 服务 + 帧协议
- **依赖**：T0-001
- **并行**：✅ 可同时做
- **写范围**：`crates/server/**`、`proto/frames.md`
- **内容**：`axum` WS 端点；订阅式推流（客户端声明要哪些字段）；MessagePack 编码；**只推变化字段**
- **验收**：`websocat` 能收到连续帧；帧大小随变化量浮动

### T0-007 · 前端骨架 + WS 客户端
- **依赖**：T0-006（协议定稿）
- **并行**：✅ 与后端其余任务并行
- **写范围**：`web/**`（除 render/）
- **内容**：Vite + Svelte + TS strict；WS 客户端含**自动重连**与 `visibilitychange` 处理（iOS 后台断线）；MessagePack 解码
- **验收**：断网 3 秒重连成功不刷新

### T0-008 · WebGL2 HUD
- **依赖**：T0-007
- **并行**：✅ 可同时做地图
- **写范围**：`web/src/render/hud.ts`
- **内容**：地平仪、航向带、速度/高度带、姿态指示。**直接读 TypedArray，不经过框架响应式**
- **验收**：30 Hz 以上；前端 CPU < 20%

### T0-009 · WebGL2 地图 + 航点层
- **依赖**：T0-007
- **并行**：✅ 与 T0-008 并行
- **写范围**：`web/src/render/map.ts`、`web/src/lib/tiles.ts`
- **内容**：瓦片加载与缓存、飞机图标、轨迹线、航点渲染
- **铁律**：**必须先明确坐标系**。WGS84 与 GCJ-02 混用会让航点偏几百米，不确定就留 `TODO(unknown-spec)`
- **验收**：iPad 上 1000+ 航点流畅；瓦片不闪

### T0-010 · SITL 联调脚本 + 多连接转发
- **依赖**：无
- **并行**：✅ 独立
- **写范围**：`scripts/sitl.sh`、`scripts/sitl.ps1`
- **内容**：启动 SITL，用 mavproxy 转发成两个 TCP 端口（5770 给 MP、5771 给新系统），解决串口/TCP 独占
- **验收**：MP 和新系统同时连上同一架 SITL

### T0-011 · 交叉编译脚本
- **依赖**：T0-001
- **并行**：✅ 独立
- **写范围**：`scripts/cross-build.ps1`、CI 配置
- **内容**：三个目标一键出产物（win-x64 / linux-x64 / linux-arm64）——macOS 不在范围内，见 DECISIONS D-003
- **验收**：arm64 产物能在 Jetson Orin 上执行 `gcsd --version`

### T0-012 · CI 流水线
- **依赖**：T0-001
- **并行**：✅ 独立
- **写范围**：`.github/workflows/**`
- **内容**：三平台矩阵：`cargo build` + `clippy -D warnings` + `test` + 前端 `pnpm build`
- **验收**：PR 上 CI 全绿

---

## 阶段 0 的三个前置假设验证（第一周内完成，不合格立刻上报）

### T0-V1 · 推流性能假设
- WebSocket 推 30 Hz × 510 字段，前端是否卡
- **不过**：改二进制定长帧，只推脏字段

### T0-V2 · 移动端渲染假设
- WebGL2 在 iPad Safari 上画 1000+ 航点是否流畅
- **不过**：降级 Canvas2D + 分块渲染

### T0-V3 · ARM 部署假设
- aarch64 单二进制在 Orin 上能否通串口
- **不过**：退回 mono 跑 MP

---

## 阶段 1：参数只读（目标 1 个月）

### T1-001 · pdef.xml 解析与索引
- **依赖**：T0-001
- **写范围**：`crates/params/**`、`data/apm.pdef.xml`
- **内容**：解析 ArduPilot `apm.pdef.xml`；建 SQLite 索引（名/单位/范围/描述/位掩码/取值枚举）
- **验收**：~2800 参数全部入库；单测覆盖位掩码与枚举

### T1-002 · 参数拉取服务
- **依赖**：T0-002、T1-001
- **写范围**：`crates/params/src/service*.rs`
- **内容**：飞控逐条请求参数的并发控制、超时重传、进度上报
- **铁律**：参数协议是**逐条请求-应答**，不能改批量流式
- **验收**：全量拉取 2800 参数 < 30 秒

### T1-003 · 参数表前端
- **依赖**：T0-007、T1-002
- **写范围**：`web/src/panels/params/**`
- **内容**：虚拟滚动表格、搜索（< 50 ms）、分组、与 MP 导出对比视图
- **验收**：2800 行滚动 60 fps

### T1-004 · 参数全量对比验收
- **依赖**：T1-003
- **写范围**：`scripts/verify-params.*`
- **内容**：自动导出新系统参数与 MP 的 ConfigRawParams 导出做 diff
- **验收**：**零差异**

---

## 阶段 2：参数写入 + 10 面板（目标 2–3 个月）

> 10 个面板可按 **4 组并行**，每组一个 Agent。
> 每个面板独立验收，不做批量验收。

### T2-P · 面板 DSL（组 A-D 的前置，阻塞全部面板任务）
- **依赖**：T1-003
- **并行**：❌ 阻塞全部面板任务
- **写范围**：`web/src/panels/dsl/**`、`crates/server/src/panel*.rs`
- **内容**：声明式面板描述（参数项/类型/范围/校验/动作），一个渲染器 + N 份定义
- **理由**：MP 的 61 个面板每个手写、毫无抽象，是它体积失控的根因。**不要重犯。**

### 组 A · 硬件类
- T2-A1 罗盘 ConfigHWCompass
- T2-A2 空速计 ConfigHWAirspeed
- T2-A3 电机测试 ConfigMotorTest

### 组 B · 机型类
- T2-B1 Arducopter 基本调参
- T2-B2 Arduplane 基本调参

### 组 C · 系统类
- T2-C1 飞行模式 ConfigFlightModes
- T2-C2 失效保护 ConfigFailSafe
- T2-C3 电池监测 ConfigBatteryMonitoring
- T2-C4 遥控输入 ConfigRadioInput

### 组 D · 工具类
- T2-D1 参数备份/恢复 FriendlyParams
- T2-D2 全参数增强编辑

### 每个面板的统一验收标准
1. 在 SITL 上写入一组值 → MP 读到**完全相同**的值
2. 非法值被拒绝且提示明确
3. 断线重连后界面状态一致
4. 面板定义走声明式 DSL，**不写一次性硬编码界面**

---

## 阶段 3：任务规划（目标 2 个月）

- T3-001 航点数据模型 + 编解码（**坐标 int32 度×1e7**）
- T3-002 上传/下载协议
- T3-003 地图端编辑交互
- T3-004 地理围栏只读
- **验收**：与 MP 互传同一航线，坐标精确相等

---

## 阶段 4：日志分析（目标 1–2 个月）

- T4-001 DataFlash `.bin` 解析器（按消息类型**可高并发拆分**） ✅
- T4-002 `.tlog` 解析 ✅（单趟转 LogFile，34.7 MB 峰值 62 MB / 0.74 s）
- T4-003 曲线图（uPlot） ✅
- T4-004 地图回放 🟡（回放走 MCAP；日志驱动的航迹回放未做）
- T4-005 **PX4 ULog `.ulg` 解析** ✅（与 pyulog 读数交叉核对：sample.ulg 的
  `sensor_combined` 17,070 条、`vehicle_attitude` 6,461 条、参数 493 个完全一致）
- T4-006 **机载日志下载** ✅（LOG_REQUEST_LIST/ENTRY/REQUEST_DATA/DATA + 进度 + 取消；
  落盘扩展名按首包魔数；假飞控 `scripts/fake-log-vehicle.mjs` 9/9 验收）
- T4-007 **飞行概要分析** ✅（时长/解锁/高度/速度/里程/模式/检查/事件，三种格式统一）
- T4-008 **外部文件导入** ✅（`POST /logs/import`，浏览器直接传 `.bin/.ulg/.tlog/.mcap`）
- **验收**：用团队历史日志，与 MP 解析结果对比，消息条数与关键字段一致
  🟡 我们做到的：三格式解析不崩、条数与关键字段经 pyulog 交叉核对；
  仍缺 **MP 自己的解析输出**（外部条件，见 ACCEPTANCE §31）

---

## 明确不创建的任务（当前范围外）

> 范围快照 2026-12-14。划掉的行是「原判不做、后来改判并已实现」，保留原文留痕。

| 不做的功能 | 说明 |
|---|---|
| ~~固件刷写 / bootloader~~ | **2026-12 已实现**（D-014、ACCEPTANCE §29；ArduCopter 4.7.3 与 PX4 1.18.0 各真机刷写一次）。原判断见 D-014 背景 |
| 51 个冷门配置面板 | 用 MP 兜底 |
| SITL 启动管理 | 用 MP 或命令行 |
| ~~原生 Android/iOS App~~ | **Android 已实现**（Tauri 2 + 内嵌 Rust 后端，`scripts/build-android.ps1`；APK 打包只差 Gradle 依赖的网络，见 HANDOFF §4）。**iOS 仍然不做** |
| 视频流 | 后续按需评估 |
| 多机 / 编队 / Swarm | 后续按需评估 |

---

## 并行度建议

| 阶段 | 建议并发 Agent 数 | 理由 |
|---|---|---|
| 0 | 3–4 | 基础层要串行，末端可并行 |
| 1 | 2–3 | 参数链路是串行主干 |
| 2 | **4（面板四组）** | 这里并发收益最大 |
| 3 | 2 | 耦合较强 |
| 4 | **按日志消息类型放开** | 高度可分片 |

> **并发上限不是 Agent 数，是「验收带宽」。** 每完成一个单元必须验证，验证跟不上就会堆积未验证代码——那比做得慢更危险。

---

# 附录 A：Lead 审阅后新增的任务（2026-12-06）

> 依据 `docs/REVIEW.md` §3。这些任务在原清单里没有，但属于阶段 0 的阻塞项。

## T0-013 · 回放 + 合成源  ✅ 已完成（合成源部分已于 2026-12-14 删除）
- **写范围**：`crates/gcsd/src/synth.rs`（**已删**）、`crates/transport` 的 `file:` 端点
- **内容**：`--source file:x.tlog` 按时间戳回放（**仍然保留**）；`gcsd --synth` 生成六条消息（**已删除**）
- **边界**：合成源只是夹具，**不响应命令、不模拟失效保护、不碰 bootloader**
- **验收**：无 SITL 的机器上 `node scripts/verify-e2e.mjs` 通过
- **变更**：见 `docs/DECISIONS.md` D-016 —— 合成源造的不是飞控真值，已由 SITL 取代

## T0-014 · 帧协议契约单点维护  🟡 进行中
- **写范围**：`proto/frames.md`（**只有 Lead 能改**）
- **内容**：每次改动必须升版本号，并同步 `crates/server/src/protocol.rs` + `web/src/lib/decode.ts`
- **理由**：契约漂移会让 T0-006/007 全部返工

## T0-015 · 地图 provider 坐标系实测表  ✅ 完成（2026-12-06）
- **写范围**：`data/providers.yaml`、`docs/PROVIDERS.md`
- **内容**：每个瓦片源逐项实测并登记：坐标系（WGS84 / GCJ-02 / BD-09）、tile scheme（XYZ / TMS）、URL 模板、attribution
- **铁律**：**实测一行写一行**，不凭印象填；未实测的 provider 不许进配置
- **理由**：REVIEW 2.2 / 2.3；写错会让整个地图偏几百米且"越放大越偏"

## T0-016 · 高 DPI / 移动端渲染基线  🟡 已有基础数据
- **写范围**：`docs/BASELINE.md`
- **内容**：桌面 / iPad（834×1112 dpr2）/ 手机三档的 fps、帧间隔分布、内存
- **验收**：给出 T0-V2 的判定依据（≥30 fps 为通过）

## T0-017 · 姿态对照验收脚本  ✅ 完成（2026-12-06 实测 0.008°）
- **写范围**：`scripts/verify-attitude.mjs`
- **内容**：REVIEW 1.2 的"姿态差异 < 0.5°"改为可判定：两端同时录 ATTITUDE，按 `time_boot_ms` 对齐比 deg 值
- **理由**：原验收条款不可判定

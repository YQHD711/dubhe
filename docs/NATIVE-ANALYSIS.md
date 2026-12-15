# RGCS 原生分析能力（对标 ArduPilot WebTools）

> 状态：已与用户 grill 对齐，2026-12-15 开工。本文是设计共识 + 分期验收基线；实现进度以文末「进度」为准。
> 参考审计（不随仓库分发）：`.tmp/webtools/audit.md`（21 工具逐项输入/输出/算法线索/边界/许可，基于上游 `6a1e594` 与线上 2026-12-15 快照）。

## 0. 一句话

**不内嵌 WebTools 的页面、JS/CSS、资源、iframe、快照或代理；用 RGCS 自己的 Rust 算法 + Svelte 界面原生做出同等效果。**

21 个目录内工具全部覆盖、分三期交付：一期 8 个主力、二期 8 个、三期 5 个。

## 1. 已对齐的决策

| # | 决策 |
|---|---|
| 1 | 范围为目录内 **21 个工具**（首页 8 主力 + Dev 13 个 WIP）；`plot.ardupilot.org` 的 UAV Log Viewer 是站外链接，不在范围。分三期：一期 8 主力；二期 StreamStats、RotationCheck、SCurveTool、KinematicTool、AirspeedFit、GeofenceGenerator、ThrustExpo、AnalyticTune；三期 AILogAnalyzer、VideoOverlay、TelemetryDashboard、SimpleGCS、SysID。 |
| 2 | **结果对标**：按工具定义可验证关键指标与容差；WebTools 输出只作黄金参考，不进入 RGCS 分发。 |
| 3 | **不内嵌其运行时**；允许读其源码并把算法移植/改写进 RGCS 的 Rust 代码，保留 GPL 署名、来源与修改说明。 |
| 4 | **结果对标只以 ArduPilot DataFlash `.bin` 为准**；`.tlog`/`.ulg` 保留现有曲线/概览/消息/参数能力，深度分析明确提示仅支持 `.bin`，不静默降级。 |
| 5 | **日志/参数上下文的 17 个工具嵌入现有「日志分析」面板**：左栏新增第 5 个页签「分析工具」，左栏分组目录、主区原生视图；原「分析」飞行概览保留；曲线画布常驻不销毁。 |
| 6 | **DFULoader → 固件面板的 USB DFU 入口**；**OSD 参数编辑器 → 新增独立「OSD 屏幕」面板**（标准版/拓展版，参数与机型配置组）。 |
| 7 | **TelemetryDashboard → 新增 `dashboard`「遥测仪表盘」面板；SimpleGCS → 新增 `simplegcs`「简易飞行」面板**。接 RGCS 自己的实时 hub 与命令确认管线，不要外部 WS 中继。 |
| 8 | 所有新入口**仅标准版 / 拓展版**，核心版不新增；新增面板计入 panel / 预设 / 文档计数。 |
| 9 | **DFU 用 Rust USB 后端**；**OSD 走 RGCS 链路/串口 + 参数管线**；不依赖浏览器 WebUSB/WebSerial。 |
| 10 | **AI 日志分析复用 RGCS 站内 AI 后端**（`agent` crate / `/ai/ask` / `ai_model` + `ai_base_url`）；按需解析日志并展示发给模型的上下文；浏览器不存 Key、不引外部 SDK。 |
| 11 | **VideoOverlay 原生做「视频遥测回放」**：本地视频 + 当前日志、WebCodecs/Canvas 叠加原生 HUD/指标、播放与导出；不做 WIP 拖拽编辑器，不依赖 CDN。 |
| 12 | 分析**只读** + 导出（`.param`/JSON/CSV/报告）+ 可选「送入参数/任务」；写入飞控必须走 RGCS 现有差异确认与白名单，**不自动写**。 |
| 13 | 硬件验收：DFU 协议单测 + mock 先行；有真机板才补真机写入，否则注明“协议/mock 已测、真机未测”；OSD 用真实链路/SITL/串口验收。 |
| 14 | **正确性优先、差异留痕**：WebTools 明确 bug / 不可复现时按 ArduPilot 文档/论文/源码口径实现，并在对标表记录有意差异。 |
| 15 | 黄金夹具入库：输入日志 hash、WebTools 固定版本、输入参数、期望值/容差；大日志只记 hash；参考工具不随 RGCS 分发。 |
| 16 | 推进：**公共底座 + MAGFit 端到端样板** → 一期其余；一期 8 个整体验收后提交一次（不 push），二、三期各自验收提交。 |

## 2. 架构

### 2.1 Rust：`crates/logtools`

- 纯算法 crate，依赖 `logparse`（DataFlash 解析）、`serde`/`serde_json`，不依赖 axum/server/前端。
- 每个工具一个模块：`magfit`、`filter_review`、`pid_review`、`filter_tool`、`hardware_report`、`log_finder`……；共享的 FFT、线性代数、统计、WMM/地磁、参数历史在 `math/` 小模块里，避免各工具各写一套。
- 统一入口：`logtools::run(tool, log, params, cancel, progress)`；错误类型映射到协议 code。工具函数本身要能脱离 WS 直接测试（黄金回归从文件/JSON 驱动）。
- 只做计算与导出数据；**不写飞控、不碰网络、不读日志目录**（`log_finder` 是例外：只读日志目录，走服务端白名单）。

### 2.2 Server：分析作业通道（`proto/analysis.md`）

- 新增 `crates/server/src/log_analysis.rs`：在已打开的日志快照（`Arc<LogFile>`）上运行工具。
- `LogState` 改为保存 `Arc<LogFile>`；作业拿到快照后释放锁，打开/切换日志不会串数据。
- WS 命令（均需先 auth；`domain-logtools` 才编译）：
  - `log.analyze {req_id, tool, params}` → 在 `spawn_blocking` 中运行；同一连接可并行多个作业。
  - 响应 `log.analyze.progress {req_id, tool, stage, pct}`（可选）、`log.analyze.result {req_id, tool, data, elapsed_ms}`、`log.analyze.error {req_id, tool, code, message}`。
  - `log.analyze.cancel {req_id}` → 置取消标志；工具在循环里检查，最终回 `code: "cancelled"`。
- 错误 code：`no_log`、`not_bin`、`unsupported`、`bad_params`、`cancelled`、`internal`。
- 日志运行在阻塞线程池，不用 async 算法；进度/结果经每连接 mpsc 通道回送（不阻塞当前 WS 循环）。
- 不新增 HTTP API 写路径；分析结果只读。

### 2.3 前端：日志分析面板 + 三个新面板

- `LogPanel` 左栏加第 5 个页签 `分析工具`：左栏显示分组目录（来自 `analysisCatalog.ts`），主区按当前工具渲染原生 Svelte 视图；当前日志变化时通知工具视图。
- `web/src/studio/analysisFeed.ts`：WS 发送（`log.analyze`/cancel）、按 `req_id` 的路由、进度/结果/错误状态；与 `logFeed.ts` 同层，不把高频数据塞进全局 store。
- 每个工具独立目录 `web/src/studio/panels/analysis/<tool>/`（组件 + 该工具的曲线/表格）；共享的 `AnalysisPlot.svelte`（Canvas 或 SVG 轻量绘图）、参数差异/送入参数按钮、导出按钮。
- `dashboard` / `simplegcs` / `osd` 为标准版+ 新 Studio 面板，加入 editions/预设/文档计数；`dashboard` 与 `simplegcs` 用 `ws.ts` 现有连接与遥测 store，不新开 WebSocket。
- 所有工具界面中文优先，用 RGCS 原生命名；文档注明“对标 WebTools 的 X”，产品 UI 不以 WebTools 为品牌。

### 2.4 导出与写回

- 分析结果视图提供 `.param`/JSON/CSV/报告导出（按工具）；导出内容为 RGCS 自己生成的文本。
- 「送入参数面板/写入飞控」：把结果作为候选参数差异送到现有参数确认写入流程；不直接调用写参数通道。任务类（Geofence/Scurve 等）同理走任务草稿/确认。

## 3. 工具清单、宿主与验收口径

### 3.1 一期（8）

| 工具 | 宿主 / 入口 | 输入 → 输出（对标） | 关键对标口径（初版，随夹具细化） |
|---|---|---|---|
| **MAGFit**（样板） | 日志分析→分析工具 | `.bin` 的 MAG/ATT/GPS/参数 → 各罗盘 offsets/scale/iron/motor 拟合、方向检查、残差图、`.param` | offsets/scale/iron 数值与 WebTools 在同一日志/输入下容差内一致；写出参数名与值一致（如 COMPASS_OFS_X/Y/Z、DIA、ODI、OFS_MOT）；不拟合项保持原值 |
| **FilterReview** | 同上 | `.bin` 的 IMU/FFT/RATE 等 → 陀螺噪声谱、滤波前/后、改动滤波参数的预计噪声、参数导出 | 频谱峰位/幅值、滤波后噪声（按 dB 相对误差）、推荐参数与参考一致；图谱型按关键指标 |
| **PIDReview** | 同上 | `.bin` 的 RATE/PID 等 → 时域/频域、阶跃响应估计、按参数变化分段 | 阶跃指标（超调/上升/延迟等）、频域峰值/穿越频率与参考容差内；分段边界与参数变更点一致 |
| **FilterTool** | 同上（可无日志） | 手填参数 / `.param` → 各低通/陷波 Bode（衰减/相位）、速率 PID 响应；`.param`/链接导出 | 同参数下 Bode 幅值/相位曲线在容差内一致；.param 输出逐项一致 |
| **HardwareReport** | 同上 | `.bin` 或 `.param` → 板卡/传感器/固件概览、参数差异（全量/变更/最小集）、传感器偏移、文件/航点提取 | 硬件/固件识别结果一致；三组参数集与参考一致；偏移值一致 |
| **LogFinder** | 同上 | RGCS 日志目录 → 按硬件 ID 分组排序、参数变化对比、打开定位 | 分组/排序键、跨日志参数变化与参考一致（以同一组样本日志对照） |
| **DFULoader** | 固件面板→USB DFU | `.bin/.hex` bootloader + USB DFU → 擦除/下载/校验/重启 | 协议单测 + mock 设备流程覆盖；真机测试有设备才做，否则标注未真机测 |
| **OSDParamScreenEditor** | 新「OSD 屏幕」面板 | 机型 + 18 槽位 JSON/.param / 飞控链路 → 读/写 OSD 参数槽（屏幕 5/6）、导出 | 槽位读写参数集合与 WebTools 一致；离线编辑/导入导出等价；真机/链路验证 |

### 3.2 二期（8）

StreamStats（日志/参数→消息流率与带宽统计）、RotationCheck（安装方向/旋转辅助，参数驱动）、SCurveTool（S 曲线规划，参数/航点→轨迹曲线与数值）、KinematicTool（运动学路径分析）、AirspeedFit（日志→空速比拟合）、GeofenceGenerator（地图围栏生成，接 RGCS 地图/围栏草稿）、ThrustExpo（推力指数计算器→MOT_THST_EXPO 建议）、AnalyticTune（日志→闭环响应预测/增益建议）。全部在日志分析「分析工具」页签，输入输出与验收口径在一期后、二期开工前按同一模板细化。

### 3.3 三期（5）

| 工具 | 原生形态 |
|---|---|
| AILogAnalyzer | 日志分析内的 AI 视图；复用站内 AI/agent + 按需日志上下文；“发给了模型什么”可见；不存浏览器 Key。 |
| VideoOverlay | 日志分析内的视频遥测回放/导出；本地视频 + 当前日志 + WebCodecs/Canvas 原生叠加。 |
| TelemetryDashboard | 新 `dashboard` 面板：可编辑仪表盘（数值/曲线/姿态/地图/文本控件），布局保存/导入导出；数据来自 RGCS 实时 hub。 |
| SimpleGCS | 新 `simplegcs` 面板：地图 + 姿态 + 视频 + 常用动作的简易飞行视图；命令走现有白名单/确认管线。 |
| SysID | 日志分析内系统辨识视图：Rust 原生重写输入/输出辨识、模型与频率响应；黄金对标 WebTools（Pyodide）输出；正确性优先。 |

## 4. 验收与黄金参考

- 参考环境：固定版本 WebTools（审计时的上游 `6a1e594` 源码/本地镜像）只用于生成参考输出，不进 RGCS 安装包/仓库分发。
- 每个工具至少一组 golden：`{input_log_sha256, tool_version, params, expected(关键数值/导出), tolerances}`；输入日志用小样本入库到 `crates/logtools/tests/fixtures/logs/`（或仅 hash + 获取说明）；大日志只记 hash。
- 测试层次：Rust 算法单测（无 WS）→ 黄金回归（读取 fixtures）→ WS 作业协议测试（progress/cancel/error）→ 前端纯逻辑测试（feed/catalog/参数校验）→ 真实浏览器/桌面验收（打开真实日志、对比参考输出、导出可用）。
- 数值型：关键输出逐项容差；导出 `.param` 逐项；图形型：关键峰/指标 + 人工目视核对。具体阈值写进各工具的 golden 元数据与验收记录。
- 发现 WebTools 明确 bug/不可复现：记录到差异表（期望/实际/原因/依据），RGCS 实现按权威口径并断言我们的值。
- 硬件受限项：DFU 真机写入、WebUSB/WebSerial 兼容性、需外部设备/网络的场景，单独列“未实测”清单，不冒充已验证。

## 5. 安全与边界

- 不引入 `iframe`、WebView 加载外部页面、`webtools` 快照/代理/隔离源；不打包 WebTools 的 JS/CSS/图片/字体/第三方编辑器。
- 不引入浏览器端 Key 存储；AI 只有站内 AI 一条通道。
- 不新增自动写飞控路径：所有写操作复用既有参数/命令/任务确认与白名单；DFU/OSD 为显式用户动作，走对应安全流程。
- 算法移植：GPL-3.0 来源记录在文件头与 `THIRD_PARTY_NOTICES`/本文档；只移植算法，不复制其页面/UI 资源；修改说明随文件保留。
- 依赖：Rust 新增依赖需与现有 GPL-3.0-or-later 兼容、默认特性最小化；不引入 CDN 运行时依赖。

## 6. 分期与提交

1. 公共底座（本文件 §2）+ MAGFit 端到端样板（Rust + WS + 日志分析「分析工具」页签 + 黄金对标 + 导出/送入参数）。
2. 一期其余：FilterReview、PIDReview、FilterTool、HardwareReport、LogFinder、DFULoader、OSD 屏幕。一期整体验收后提交。
3. 二期 8 个；完成后提交。4. 三期 5 个；完成后提交。

## 7. 进度与验收（2026-12-15）

- [x] 共识定稿；回滚上一方向（内嵌/代理/快照）的未提交改动。
- [x] 设计文档与 `proto/analysis.md`。
- [x] `crates/logtools`：`magfit`、`filter_review`、`pid_review`、`filter_tool`、`hardware_report`、`log_finder`；统一 `run`/`Ctl`/`ToolError`；6 套黄金回归 fixture。
- [x] WS 分析作业通道（`log.analyze` / cancel / progress / result / error）+ `Arc<LogFile>` 日志快照 + `log_finder` 经白名单日志目录；前端 `analysisFeed` + 日志分析第 5 页签「工具」+ 6 个一期原生视图（MAGFit 完整选项/导出/送入参数、滤波审查、PID 审查、滤波器 Bode、硬件报告、日志查找器）。
- [x] 原生「OSD 屏幕」：Rust 模型/校验/离线 JSON/.param/MAVLink 状态机 + hub/gcsd 链路 + WS `osd.*` + `OsdPanel` 原生面板；离线编辑/导出完整；在线读写用 mock 飞控 + 真实 gcsd/WS 跑通 E2E（真机未测）。
- [x] 原生 USB DFU：`crates/firmware` 协议层 + DfuSe + nusb 后端 + server API + `DfuPanel`（固件面板入口）；协议/mock 25 项通过；本机无 DFU 设备（枚举返回空）；真机擦写未测。
- [x] 分档：新增 `osd` 面板 → **12 / 41 / 50**；预设 21 套（`setup` 预设加入 OSD）；`check-doc-counts` 通过；`test-edition` / `test-presets` 108/108 通过。
- [x] 验证：Rust workspace **814 passed / 0 failed / 2 ignored**；前端 **277 passed**；`cargo clippy -p logtools -p server -p firmware -p gcsd --all-targets -- -D warnings` 通过；`cargo fmt --check` 通过；`svelte-check` 0 errors（7 个既有 CSS warning）；eslint / prettier 通过。
- [ ] 二期 8 个、三期 5 个（继续按本文档的同一约定实现）。

### 7.1 黄金对标（真实 WebTools 参考）

参考统一为上游 `ArduPilot/WebTools` commit `6a1e594e0d26f7905c6dcdbdbb68e4f529c58e49`，在 Edge headless + CDP 中真实上传日志/交互运行，参考版本、日志 SHA-256、输入参数、容差与期望值在各 `crates/logtools/tests/fixtures/<tool>/`。

| 工具 | 真实参考覆盖 | 实测结果 |
|---|---|---|
| MAGFit | 6 场景（apm-copter 默认/时间窗/DCM/自定义位置、sample、apm-copter-2）；含电流 motor 拟合、方向检查、Save Parameters `.param` | offsets/scale/diag/offdiag/motor/mean_error/earth_field 与参考最大绝对差 **< 1e-9**；`.param` 应用后有效参数逐项一致（6/6） |
| FilterTool | 5 案例（默认、静态陷波、Throttle 跟踪双陷波、ESC 链式+第二陷波、真实 `.param` 上传）；Bode 幅/相、PID 响应、`.param`、share query | 幅值容差 0.001 dB / 相位 0.01° 通过；导出 `filter.param` 与 WebTools **逐字节一致**（19 行） |
| FilterReview | `filter_review_window.bin`（自 14.7 MB Copter raw GYR 日志截取 11 s，SHA-256 在 fixture） | pre PSD 最大差 3.2e-12 dB；当前估计谱 9.0e-11 dB；Bode 1.8e-5 dB / 1.8e-9°；`.param` 723 B 逐字节一致；8 个候选预测谱通过 |
| PIDReview | 60 MB Copter 大日志（hash-only）+ apm-copter.bin (Copter) + sample.bin (Plane)；RATE_R/P/Y、PIDR、阶跃、分段、FFT | 阶跃统计/均值曲线、频谱幅值/PSD 逐点容差通过；保留 WebTools 低采样率 quirk 并标 warning；大日志 case D final=0.687638、rise=0.199753 s 等一致 |
| HardwareReport | sample.bin、apm-copter.bin、`.param` 文件；全量/变更/最小集、任务、文件、参数变化、传感器偏移 | 参数集文本 **逐字节一致**（sample 1064/163/50；apm 1081/181/68；param 1064/1064/782）；发现上游 `@SYS/storage.bin` NUL 裁剪 bug，按正确性输出 65536 B 并留痕 |
| LogFinder | 3 个 `.bin`（apm-copter、apm-copter-2、sample）真实页面（mock 目录句柄） | 2 组；飞行时间/距离/UTC 对齐；filtered diff 17 项、raw diff 42 项与参考深度相等；7 类预期变化过滤一致 |

### 7.2 其他验证与未验证项

- 真实界面（Edge headless + gcsd + 真实日志）：日志分析→工具页签 17 项目录；MAGFit（apm-copter.bin）75 ms 出结果（2 罗盘、offsets 等）；FilterTool（8 ms）、FilterReview（2026-10-05 日志、142–150 s 窗口，22 窗）、PIDReview（RATE_R，10 Hz 采样率下按上游口径标 unreliable）、HardwareReport（197 ms，3 IMU/2 罗盘/1056 参数）、LogFinder（11 个日志/4 组/7 份解析）均出结果且无失败；OSD 面板与固件 USB DFU 区可正常渲染。
- OSD：`cargo test -p server osd::` 23 passed；mock 飞控 + 真实 gcsd/WS 的 read→write→回读 E2E 通过；**真机/SITL 未测**。
- DFU：`cargo test -p firmware dfu` 25 passed + firmware 全量 54；本机枚举无设备；**真实 STM32 DfuSe 擦写/WinUSB/udev 未测**；标准 DFU 1.1 非 DfuSe 为尽力支持。
- FilterReview batch（ISBH/ISBD）路径按上游 JS 实现 + 合成日志单测，**无真实 batch 日志黄金**；RPM/ESC/mode4 dynamic 跟踪未实现并按 warning 明示。
- PIDReview 的 Rover / Plane QuadPlane 分支按 WebTools 定义实现，**无对应真实日志黄金**；未做 Spectrogram、逐窗阶跃曲线。
- MAGFit 的 `orientation_fix=fix90/fix45` 仅合成日志单测（无天然装错方向的真实日志）；`motor=throttle` 为 RGCS 扩展（上游 6a1e594 没有），有真实日志可运行但无参考数值；未移植 Plotly/yaw-change/器件名解码。
- HardwareReport 未移植 Plotly 图表与 GitHub 版本核对（离线显示 offline）；LogFinder 未做地图缩略图/Open In；这些是展示层取舍，已在模块头注释列明。

## 8. 参考

- 审计报告：`.tmp/webtools/audit.md`（上游 `6a1e594` 行号 + 线上 2026-12-15 HEAD）。
- 上游源码：`G:\RGCS\.tmp\webtools-upstream`（GPL-3.0；submodule 未初始化）。
- 线上工具目录：`https://firmware.ardupilot.org/Tools/WebTools/`。
## 9. 第三方算法来源与许可

- 上游：ArduPilot WebTools（https://github.com/ArduPilot/WebTools ，GPL-3.0-only；本次参考 commit `6a1e594e0d26f7905c6dcdbdbb68e4f529c58e49`）。RGCS 为 GPL-3.0-or-later；本仓库只在 Rust 中改写算法/协议/数据语义，**不复制其页面、JS/CSS、图片或运行时**。
- 各模块头注释记录了具体参考文件与修改说明；下表为总览。

| RGCS 模块 | 参考的上游文件 | 说明 |
|---|---|---|
| `crates/logtools/src/magfit/` | `MAGFit/magfit.js`、`quaternion.js`、`wmm.js`、`index.html`、`params.json` | WMM 表来自 wmm.js（NOAA WMM / pymavlink 公有领域数据）；Householder QR 重构；新增 throttle 电机源、结构化方向结果、plot/max_error。 |
| `crates/logtools/src/filter_tool.rs` | `FilterTool/filters.js`、`index.html`、`params.json` | 低通/双陷波/多谐波/跟踪/链式/PID 响应，参数解析与 share query。 |
| `crates/logtools/src/filter_review.rs` | `FilterReview/FilterReview.js`、`tracking/*.js`、`index.html`、`Libraries/fft.js` | raw GYR 频谱、滤波模拟、候选预测；修正上游 PSD 模式 Bode 10/20log 混用与自动时间窗 falsy bug，按正确性处理并记录。 |
| `crates/logtools/src/pid_review.rs` | `PIDReview/PIDReview.js`、`index.html`、`Libraries/fft.js` | 时域/频域/阶跃/分段；保留并标注上游低采样率 quirk。 |
| `crates/logtools/src/hardware_report.rs` | `HardwareReport/HardwareReport.js`、`Libraries/LogHelpers.js`、`Param_Helpers.js`、`DecodeDevID.js`、`params.json`、`board_types.txt` | 硬件/固件识别、参数集、偏移、任务/文件提取；修正 `@SYS/storage.bin` NUL 裁剪 bug。 |
| `crates/logtools/src/log_finder.rs` | `LogFinder/LogFinder.js`、`board_types.txt` | 硬件 ID 分组、排序、相邻参数 diff、7 类忽略规则。 |
| `crates/server/src/osd.rs`、`osd_meta.json` | `OSDParamScreenEditor/app.js`、`usb.js`、`*_params.json`、`README` | 槽位模型/离线 JSON/.param/MAVLink 状态机；`osd_meta.json` 由 ArduPilot pdef / 上游 params.json 整理（GPL-3.0-or-later，来源与转换见 osd.rs 文件头）。 |
| `crates/firmware/src/dfu*.rs`、`dfuse.rs` | `DFULoader/dfu.js`、`dfuse.js`、`dfu-util.js`（devanlai/webdfu，ISC） | 协议为 Rust 重写；DfuSe 擦除规划/校验、.hex 解析、nusb 后端；未使用 WebDFU JS。 |
| `crates/logtools/tests/fixtures/*` | 上述参考页面（Edge headless 真实输出） | 参考版本/日志 SHA-256/容差/期望值随 fixture 保存；参考页面与 WebTools 源码不随 RGCS 分发。 |

其他随算法保留的第三方数据/许可：WMM 系数（NOAA，公有领域）；ArduPilot 参数元数据（GPL-3.0）；FFT/矩阵/四元数等数学为自行实现，不引入其 JS 库。`nusb` 为 MIT OR Apache-2.0，与 GPL 兼容；`osd_meta.json` 的内容仅参数范围/步进，无上游 UI 资源。

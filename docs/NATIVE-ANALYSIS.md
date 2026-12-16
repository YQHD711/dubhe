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

### 3.2 二期（8）——已实现（2026-12-15）

全部仍在日志分析「工具」页签；均为 RGCS 原生 Rust 算法 + 独立 Svelte 视图，不内嵌 WebTools/WASM。

| 工具 | id | 输入 → 输出 | 关键对标口径 |
|---|---|---|---|
| **StreamStats** | `stream_stats` | `.bin` → 每条消息的条数/字节/Hz/B/s/占比；总流量时间序列、单消息速率、构成、告警；可设窗口/单位/时间窗/min_hz/是否含曲线 | rows/composition 与真实页面逐项精确相等；rate 曲线 ≤1e-11；2 日志×5 场景=10 case（真实页面） |
| **RotationCheck** | `rotation_check` | 旋转编号/名称或 roll-pitch-yaw 自定义角；可选读日志 `AHRS_ORIENTATION`/`COMPASS_ORIENT*` → 矩阵、321/312 欧拉角、轴映射、标准匹配、检查、日志方向一致性、可视化几何 | 44 标准旋转+8 自定义角：矩阵/轴端点 1e-12、欧拉 1e-9；修正上游万向锁不可回代 bug（321 8 项、312 12 项）并保留原值 |
| **SCurveTool** | `scurve_tool` | 4 航点 + WP_* / ATC_* 参数 → 1D S 曲线（pos/vel/accel/jerk/snap）、3D 轨迹、航段指标、峰值/到达步 | 真实页面 6 case 全通过：snap 最大差 4.77e-4、3D jerk 3.01e-4、其余 <1e-4；保留 f32 时间累加 quirk；ArduPilot f32 逐式移植 |
| **KinematicTool** | `kinematic_tool` | 轴/模式/目标角或速率/初值/限幅/时间常数 → sqrt、SCurve、Ruckig 三方法角运动曲线、指标对比；可选读日志 ATC 参数 | 真实页面 11 场景：pos ≤1.6e-5°、vel ≤9.9e-5°/s、accel 6.8e-4°/s²；Ruckig 时长与 wasm 1e-6 s 内；Ruckig 1-DoF 自研重写 |
| **AirspeedFit** | `airspeed_fit` | `.bin`（ARSP + GPS/EKF 地速）→ 建议 ARSPD_RATIO、当前值/变化%、1σ、RMS before/after、风估计、温度/ISA/密度高度、曲线、`.param` | sample.bin 5 case（default/自定义窗温度/q 低高/EKF core1）：大部分逐位相同、最大 1.55e-13；`.param` 5/5 逐字节一致 |
| **GeofenceGenerator** | `geofence_generator` | 多边形/洞/圆坐标或日志 GPS 凸包 → 校验（自交/洞/嵌套）、面积/质心/bbox、Visvalingam–Whyatt 简化、QGC `.waypoints`、RGCS `fence.polygon.set` JSON、伴随 `.param`；视图含 SVG 预览 | 7 个真实参考 case 中 6 个 `.waypoints` 逐字节一致（OSM 湖/运河/五边形/洞/波浪/圆）；自交上游抛 TypeError→RGCS 明确 invalid；日志凸包 17 顶点一致 |
| **ThrustExpo** | `thrust_expo` | 台架 pwm–thrust 表（留空=内置 Example 76 行）+ AUW/电机数/固定 expo/`.param` → 拟合 MOT_THST_EXPO、梯度、hover、建议 MOT_* 参数、曲线、`.param` | 真实页面 8 case；最大绝对差 1.42e-14；`.param` 逐字节一致；修正上游 `.param` 中 MOT_SPIN_MIN 不生效 bug 并留痕 |
| **AnalyticTune** | `analytic_tune` | `.bin`（SIDD/SIDP 激励 + RATE/ATT）→ 实测/预测频响、开环/闭环裕度与带宽、扰动抑制、相干性/拟合误差、候选增益预测、启发式建议 | 真实页面 5 case（Copter Roll/Pitch/Yaw + FW Roll）；mag 最大差 1.01e-3 dB、phase 1.06e-3°、指标 5e-7；**合成 SIDD/SIDP 日志**（本机真实日志无 SysID 记录）；修正 2 个上游数组越界/长度 bug |

> 说明：`stream_stats`/`airspeed_fit`/`analytic_tune` 为日志型（需当前 `.bin` 快照）；`rotation_check`/`scurve_tool`/`kinematic_tool`/`thrust_expo`/`geofence_generator` 为参数/输入型（可选读当前日志参数或 GPS 点，无日志也可独立运行）。各模块头注释有完整参数、schema、单位与差异；各 fixtures 存真实参考元数据、SHA-256、容差。

### 3.2.1 PX4 飞行回顾 `px4_review`（v0.4.0 后新增，已上线）

对标 PX4 Flight Review（logs.px4.io）的**原生**实现：不嵌/不代理/不上传；Rust 直接解析 logparse 的 PX4 ULog 快照（`.ulg` only；非 `.ulg` 返回 `not_ulog`），Svelte 原生视图 `Px4ReviewView.svelte`，在「日志分析→工具→日志复盘」第 1 个 PX4 入口（工具总数 18 = 17 WebTools 对标 + 1 PX4；已上线 15、规划中 3；**不新增面板，12/41/50 不变；预设 21→22（新增「PX4 日志回顾」，§7.8）**）。

- **QGC Logs 只读接入**（`proto/log.md`）：服务端自动识别 `RGCS_QGC_LOG_DIR` 或 `%USERPROFILE%\Documents\QGroundControl\Logs`（Unix `$HOME/Documents/QGroundControl/Logs`）；WS `log.qgc.list` 只列一层 `.ulg` / `.bin`（49 + 2 = 51 个；mtime 毫秒、降序、≤500）；`log.qgc.open {name}` 校验纯文件名/`.ulg`/`.bin`/目录内普通文件后只读解析并设为 current（回 `log.opened` + `source:"qgc"`；`.bin` 按魔数解析为 `dataflash`/ArduPilot）；不复制/不移动/不删除/不改原文件；`log.delete`/`log.clean` 不会触及。前端 `logState.qgc` + `requestQgcList()` / `openQgcLog(name)`。
- **界面命名**：用户要求「QGC 日志应该叫 px4 日志」——用户可见文案统一为 **PX4 日志**（`PX4 日志（只读）` 来源、`PX4 日志` 下拉/目录）；实际目录仍 `QGroundControl/Logs`，WS 仍 `log.qgc.*`、环境变量 `RGCS_QGC_LOG_DIR`。
- **2026-12-16 更新**：§7.6/§7.7 的「QGC 只读来源 / RGCS 日志 | PX4 日志（只读）来源切换」已被 §7.10 取代：现在合并两目录、按固件分 `ArduPilot 日志`/`PX4 日志` 两列表，可列表移除或删磁盘；旧描述仅作历史。
- **面板接入与类型自动匹配**（同日追加，详见 §7.7）：文件页新增 `RGCS 日志 | PX4 日志（只读）` 来源；PX4 日志列表含类型徽标（PX4 ULog / ArduPilot DataFlash）与只读说明；点列表中的日志（RGCS 或 QGC）后自动留在文件页并显示**按解析 kind 匹配**的分析：`.ulg` → PX4 飞行回顾，`.bin` → 现有 AP 飞行概要；工具页也按 `toolsForLogKind` 自动筛选（ulog 仅 PX4 回顾 1 项并自动选中；dataflash 17 个 AP 工具并回退/记住上次 AP 工具；无日志/tlog 全部 18）与状态行提示。
- **输出**（`schema=1, kind="px4_review"`）：`log{start_s,end_s,duration_s,info,records,topics,param_count,parse}`、`window`、`summary{duration_s,armed_s,flight_s,mode_count,max_altitude_m,min_altitude_m,max_horizontal_speed_mps,max_climb_mps,max_sink_mps,distance_m,altitude_source,battery,actuators,vibration,ekf,gps,rc,cpu,events}`、`modes[]`、`checks[]`（固定 12 项：`log_integrity, arming, attitude_tracking, battery, vibration, actuators, ekf_innovation, gps, cpu, text_events, failsafe, modes`）、`events.text[]`（error>warn>info 取 50 条再按时间升序）、`charts{attitude,altitude,velocity,battery,actuators,vibration,ekf,gps,rc,cpu}`（各 null 或对象；每序列/通道同长度 ≤ `max_points`，默认 1600、200..2000）、`warnings[]`。完整字段/口径见 `crates/logtools/src/px4_review.rs` 模块头。
- **输入**：`time_start_s/time_end_s`（ULog 原始日志秒，与曲线/时间区间同坐标；可只给一端；夹到日志范围，空窗/越界/非数字→`bad_params`）、`max_points`。工具已加入 `TIME_WINDOW_TOOLS`（第 7 个），工具页时间轴可框选一段分析。
- **关键口径**（经独立审计核对）：高度 `alt=-vehicle_local_position.z`（相对 EKF 原点，向上为正）、`vz_up=-vz`；`armed_s` 零阶保持并集（`actuator_armed.armed` 优先，否则 `arming_state==2`），`flight_s`（`land_detected.landed==0`）；`distance_m` 为相邻局部 (x,y) 距离和；battery `cells`=有效 `voltage_cell_v[i]`（max>0.5）数，全 0→0/未知；actuator 优先 `actuator_motors`（只算有任意有限 |v|>0.001 的通道，**过滤 NaN**；log40/log11→4 通道），否则 `actuator_outputs`（max>2 视 PWM µs，`clamp((v-1000)/10,0,100)`；sample.ulg→8 通道全 0）；振动取 `vehicle_imu_status_0`/`estimator_status*.vibe` + `sensor_combined`（accel RMS/max、gyro max）；EKF 取 `estimator_status*.*_test_ratio`（>1 warn，>5 error）；GPS/RC/CPU（load/ram ×100）；`failsafe_triggered` **只以 `vehicle_status.failsafe`（+`failsafe_and_user_took_over`）非零为准**，仅字段缺失才回退 `failsafe_flags` 且排除 `mode_req_*`、`auto_mission_missing`、`offboard_control_signal_lost`、`global/home_position_invalid*`（否则真实日志会全误报）；模式按来源分表：`commander_state.main_state` 用 commander 表；`vehicle_status.nav_state` 有 `nav_state_timestamp`（PX4 1.14+）用新表（14 OFFBOARD / 18 AUTO_LAND / 15 STAB / 10 ACRO…），否则旧表；topic 别名同时支持 `X` 与 `X_0`。
- **自动检查阈值**（RGCS 启发式，界面/模块头/fixtures README 均标明，不替代试飞）：姿态 RMS≤2°/max≤10° ok、≤5°/≤25° warn、否则 error（≥10 对样本，优先解锁区间）；电池最低电芯 <3.5V warn、<3.2V error，最低剩余 <20% warn、<10% error；振动 clip>0 或 accel metric/vibe>30 warn；执行器饱和≥5% 或通道不均衡≥15% warn、≥20%/≥30% error；EKF max ratio>1 warn、>5 error；GPS 无 3D 定位/min_sats<6/max_eph>5m warn；CPU max≥80% warn、≥95% error；文本错误>0 warn；failsafe true warn；其它 ok/info。
- **参考与验证**：本机 `pyulog`（Flight Review 同款解析库）独立重算（`fixtures/px4_review/reference.py` + `golden.json`，3 份真实日志：sample.ulg 旧固件 / px4-log40.ulg 新固件无 GPS / px4-log11.ulg 带 GPS；9 cases 含整段与时间窗）→ 逐项 0 差异；独立审计再用自写 pyulog 参考对 3 仓库日志 + 4 时间窗 + 8 份额外 PX4 日志 + 16 边界/参数用例 → **全部 0 差异**；13 份唯一 PX4 日志抽查无 panic/NaN/Infinity。参考口径来自 PX4 ULog 话题语义与 Flight Review 的公开绘图/规则思路（`app/plot_app/configured_plots.py`、`config_tables.flight_modes_table`），**未复制其代码、未起 Flight Review 服务、未上传任何日志到 logs.px4.io**。
- **未做/限制**：无 GPS 地图/OSD 叠加、无 FFT/PSD/热力图/参数对比/多窗口/PDF/HTML 报告/上传；检查阈值为启发式；仅 `.ulg`；旧固件/回退路径（旧 nav 表、failsafe_flags 回退、manual_control_setpoint 回退、events>50、合成日志）主要靠模块内 11 个单测；PX4 日志全量 49 份只抽查 13 份（+3 仓库样本），其余由相同字段/别名逻辑覆盖；`golden.json` 7.78MB 较大。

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
- [x] 验证（截至二期）：Rust workspace **933 passed / 0 failed / 2 ignored**；前端 **281 passed**；`cargo clippy -p logtools -p server -p firmware -p gcsd --all-targets -- -D warnings` 通过；`cargo fmt --check` 通过；`svelte-check` 0 errors（7 个既有 CSS warning）；eslint / prettier 通过。
- [x] 二期 8 个（2026-12-15）：`stream_stats`、`rotation_check`、`scurve_tool`、`kinematic_tool`、`airspeed_fit`、`geofence_generator`、`thrust_expo`、`analytic_tune`；对应 8 个原生视图，真实 WebTools 黄金（AnalyticTune 为合成合法 SIDD/SIDP 日志，因真实日志无 SysID 记录），见 §7.3。
- [x] **v0.4.0 后新增**：PX4 飞行回顾 `px4_review`（仅 `.ulg`，Rust 原生 + `Px4ReviewView`；QGC Logs 只读入口 `log.qgc.*`；MCP `analysis.px4_review`）；三份真实 ULog + pyulog 独立参考 0 差异；独立审计 13 份 PX4 日志/边界 0 差异；详见 §7.6。
- [ ] 三期 5 个（AILogAnalyzer、VideoOverlay、TelemetryDashboard、SimpleGCS、SysID；继续按本文档的同一约定实现）。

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


### 7.3 二期验收（2026-12-15）

| 工具 | 真实参考覆盖 | 实测结果 |
|---|---|---|
| StreamStats | 2 日志 × 5 场景（bits/messages × 10/1/2 s 窗）= 10 case，真实页面 + `DOM.setFileInputFiles` | rows/composition/summary 精确相等；10 s bits 最大差 7.3e-12；1 s/2 s 为 0 差；`.param` 不适用 |
| RotationCheck | 44 标准旋转 + 8 自定义角度（真实页面 DOM/Matrix3 采集）+ apm-copter 日志方向；16 单测+4 黄金 | 矩阵/轴端点 1e-12、欧拉 1e-9；上游万向锁不可回代 bug 已修正并保留 `euler_upstream_deg`；日志 `AHRS=0/COMPASS_ORIENT2=6` 一致 |
| SCurveTool | 6 真实 case（default/fast_cruise/corner_limit/att_limited/straight_horiz/vertical_climb）；5 单测+7 黄金 | 6/6 通过；snap 最大差 4.77e-4、3D jerk 3.01e-4、其余 <1e-4；default 总时长 175.1575 s、轨迹 1007.33509 m、到达步 [40902,59832,70062] |
| KinematicTool | 11 真实场景（angle/rate/angle+rate/wrap/无限 jerk/反向制动等）；6+8 测试；Ruckig 时长对照 wasm | pos ≤1.6e-5°、vel ≤9.9e-5°/s、accel 6.83e-4°/s²、jerk 0.28°/s³；Ruckig duration 11/11 ≤1e-6 s |
| AirspeedFit | sample.bin 5 case（default、window+temp、q_low、q_high、EKF core1）；10 单测+8 黄金 | 4 case 数值逐位相同、1 case 最大 1.55e-13；`.param` 5/5 逐字节一致；default ratio 2.4849112、before RMS 2.0754→after 1.7020 |
| GeofenceGenerator | 7 真实几何（OSM 湖/运河、五边形、带洞矩形、60 边形圆、波浪 120 边形、自交蝴蝶结）+ 日志凸包；15 单测+4 黄金 | 6/7 `.waypoints` 逐字节一致；圆半径差 3.8e-11 m；自交上游抛 TypeError→RGCS 明确 invalid；日志 605 点凸包 17 顶点一致 |
| ThrustExpo | 8 真实 case（Example/自定义参数/固定 expo/param 文件/手填 MIN/粘贴表）；14 单测+3 黄金 | 最大绝对差 1.42e-14；`.param` 逐字节一致；修正上游 `.param` 中 MOT_SPIN_MIN 不生效 bug |
| AnalyticTune | 5 真实页面 case（Copter Roll 默认/姿态/偏航/俯仰 + Plane FW Roll），输入为**合成合法 DataFlash**（真实日志无 SIDD/SIDP）；11 测试 | mag 最大差 1.01e-3 dB、phase 1.06e-3°、指标 5e-7；修正 2 个上游数组越界/长度 bug；真实飞行 SysID 未验证 |

**真实界面 E2E（Edge headless + gcsd + 真实日志 `sample.bin` + 合成 SIDD 日志）**：8 个二期工具全部从「日志分析→工具」点开并出结果——StreamStats 完成 91 ms；AirspeedFit 43 ms；RotationCheck 自动运行 2 ms；Geofence 示例多边形生成（`.waypoints`/`fence.polygon.set` 文本可见）；ThrustExpo；SCurve 85 ms；Kinematic 2 ms；AnalyticTune 在真实 sample 上按预期给出缺 SIDD 的错误，在合成日志上 44 ms 出候选/指标/曲线。截图 `e2e-analytictune.png`（.tmp，不入库）。

**二期未验证/限制（摘要，详见各模块头与 fixtures 的 README）**：StreamStats 未移植 `.tlog`；RotationCheck SVG 为固定视角，日志方向为 PARM 末值，自定义朝向日志为合成单测；SCurve 未实现 ARC_WAYPOINT/调速分支（上游页面同样未暴露）；Kinematic 未做 plane 子页、无限 jerk 为近似；AirspeedFit 仅 sample.bin 有真实空速数据、未接 Open-Meteo/METAR；Geofence 不接在线地图/Overpass、`.param` 只写 FENCE_ENABLE/FENCE_TYPE、单包含多边形才能 `rgcs_polygon`、跨 ±180° 不保证；ThrustExpo 固定 expo 确定性/乱序表与上游有意差异；AnalyticTune 无真实 SysID 飞行日志黄金、指标/建议为 RGCS 扩展的启发式（advisory，须实飞验证）。

### 7.4 状态标识与提示（2026-12-15）

- 侧栏显示 `已上线 14 / 规划中 3`；一期、二期工具不再带阶段徽标，统一显示「已上线」；三期 3 项显示「规划中」并弱化。
- 已上线工具头部常驻「原生本地计算 · 只读分析；导出/送入参数/下发需显式确认」；需要 `.bin` 的工具在无日志或非 `.bin` 时给黄色提示。
- 三期规划项点开为「尚未实现」说明页：计划内容、前提提示、可先用的已上线工具（可点击切换），并注明已上线 14（一期 6 + 二期 8）/ 规划中 3；不再出现「先交付一期 8 个」旧文案。
- 单测 `web/scripts/test-analysis.mjs` 5 项；前端全量 **278 passed**。

### 7.5 时间区间框选与逐工具提示（2026-12-15）

- 工具页顶部新增时间轴：可拖拽新建区间、拖中间平移、拖两端微调，显示起止/时长；也可「清除」或关掉「应用时间区间」。曲线面板左键框选/平移/缩放得到的视口会同步到这里，双击复位视为未框选。
- 区间只对后端明确支持 `time_start_s` / `time_end_s` 的 6 个工具注入（MAGFit、FilterReview、PIDReview、StreamStats、AirspeedFit、AnalyticTune）；工具表单里已显式填写的时间优先，其余工具不会收到这两个参数。换日志/关日志自动清空，避免把上一份日志的时间窗发给新日志。
- 17 个工具各有独立的具体使用提示（前提、看什么、结果边界），规划项也保留「尚未实现」页的提示；时间轴旁明确标出当前工具是否使用时间窗。
- 单测 `web/scripts/test-analysis.mjs` 增至 8 项；前端全量 **281 passed**，svelte-check 0 error / 7 既有 warning。

### 7.6 PX4 飞行回顾与 QGC Logs 只读接入（v0.4.0 后新增，2026-12-15）

- **入口**：日志分析→工具→日志复盘新增「PX4 飞行回顾」（`px4_review`，仅 `.ulg`）；PX4 日志下拉只读列出 `C:\Users\asus1\Documents\QGroundControl\Logs` 的 49 个 `.ulg`（0.15–22 MB，2025/2026），选择后留在工具页并自动分析。工具目录 18 项 / 已上线 15 / 规划中 3；面板 50、预设 22（§7.8 新增「PX4 日志回顾」）。
- **交付**：`crates/logtools/src/px4_review.rs`（约 180 KB，含 11 个模块内单测）、`crates/logtools/tests/px4_review_golden.rs`（10 个测试）、`fixtures/px4_review/`（3 份真实 ULog 12.7MB + golden 7.78MB + reference.py + README）、`web/src/studio/panels/analysis/Px4ReviewView.svelte`；server `log.qgc.list/open`（`log_ws.rs`/`lib.rs`，8 个 QGC 单测）、前端 `logFeed.ts`（`logState.qgc` + `requestQgcList/openQgcLog` + 11 个 Node 用例 `test-qgc-feed.mjs`）、`proto/log.md` QGC 章节、`proto/analysis.md` `px4_review`/`not_ulog`；MCP 同步 `analysis.px4_review`（分析工具 14→15、总工具 29→30）。
- **独立审计**（`.tmp/px4_review_audit.md`）：自写 pyulog 参考 vs Rust 实际，3 仓库日志整段 + 4 时间窗 + 8 额外 PX4 日志 + 16 边界用例的 summary 全字段 / modes / events / 12 checks severity / 10 charts 每个采样点 / 抽稀下标 / labels / unit / null 列 **全部 0 差异**；golden expected vs 参考 vs 实际三方 0 差异；13 份唯一 PX4 日志 + 3 仓库样本无 panic/NaN/Infinity；真实区分度：log_48 `vehicle_status.failsafe` 非零→warn（唯一）、log_43/48/50 battery error、log_100 attitude error（真实偏差 max 50.64°）、log_37/58/81 nav_state=15→STAB、log40→OFFBOARD→AUTO_LAND→POSCTL。
- **审计修正**（已修并验证）：modes 旧/新/commander 三套枚举分源分表（原按旧表会把 14 当 AUTO_PRECLAND）；failsafe 不从 `failsafe_flags.mode_req_*` 等常驻位推断；`actuator_motors.control[4..]` NaN 通道过滤；多实例 `X`/`X_0` 别名；时间基准 `time_range_us`；`voltage_cell_v` 全 0→cells=0/串数未知；`golden` round-trip 1 ULP（serde_json 默认解析）改为容差比较；golden 失败不再 dump 整份 JSON；clippy 18 条清零、fmt、补 11 个 lib 单测与 README；view `cells=0` 显示“串数未知”。
- **真实界面 E2E**（view 代理 Edge headless + 真实 gcsd + 真实 PX4 日志，30 PASS/0 FAIL）：QGC log_40（2026-12-02）自动完成 ~0.7–0.9s，15 卡/12 检查/15 canvas；2025 `log_16`（GPS 23–26 颗 / eph≤0.67 / fix 3·3D）切换自动重跑、18 canvas；`sample.ulg` 旧固件 9 canvas + 缺 battery/GPS/RC 提示；`px4-log11.ulg` 全段与时间框选 11.79–21.90s（结果窗口 1446.23–1456.33s，62.4→10.1s，12 检查/18 canvas）；`.bin` 正确提示非 ULog；PX4 日志下拉选择后留在工具页；下载名 `PX4Review_px4-log11.json`（去 `.ulg`）；无 console error。
- **未验证/限制**：无 GPS 地图/OSD 叠加、无 FFT/PSD/热力图/参数对比/多窗口/PDF 报告/上传；检查阈值属 RGCS 启发式，不替代试飞；仅 `.ulg`；旧固件/回退路径主要靠单测（真实日志未全部触发）；13/49 份 PX4 日志抽查；参考为源码级/本地 pyulog，未起 Flight Review 服务、未上传 logs.px4.io；`golden.json` 7.78MB 较大。

### 7.7 面板接入 + PX4/AP 日志类型自动匹配（2026-12-15 用户追加）

- **用户要求**：「肯定接入面板啊，自动区分匹配日志类型给 px4 和 ap 固件日志」。
- **文件页**（`LogPanel.svelte`）：来源切换 `RGCS 日志 | PX4 日志（只读）`；QGC 只读列表 51 条（49 `.ulg` + 2 `.bin`，mtime 毫秒→本地日期），徽标 `PX4 ULog` / `ArduPilot DataFlash`，只读提示、刷新/空/缺失/错误态，**无勾选/删除/清理**；原文件 51 个 sha256/size/mtime E2E 前后一致。`log.qgc.list/open` 扩为 `.ulg`+`.bin`（`.tlog`/`.px4`/大写仍拒绝；`.bin` 走 `parse_any_file`→dataflash/ArduPilot；`test-qgc-feed` 12 项、server 184+3）。
- **自动匹配**：打开文件页列表条目（RGCS 或 QGC）→ 留文件页、自动显示匹配分析：`kind==='ulog'` → `Px4ReviewView`（自动运行），`kind==='dataflash'`/tlog → 现有 AP 飞行概要（`.an`，`log.analysis`）。「分析」按钮 title 随类型变（PX4 飞行回顾 / 飞行概要）。工具页：`toolsForLogKind` → ulog 仅「PX4 飞行回顾」1 项（自动选中并出结果）、dataflash 17 个 AP 工具（隐藏 PX4 回顾；已上线 14/规划中 3；当前是 PX4 时切回上次 AP 工具，默认 MAGFit，并写回 config）、tlog/无日志 18 项；状态行「当前日志：PX4 ULog · 已匹配 1 个工具」「当前日志：ArduPilot DataFlash · 已匹配 17 个工具」「未打开日志 · 显示全部 18 个工具」。
- **Px4ReviewView 下拉**：保留，仅列 `.ulg`（49 项；计数注明另有 2 个 `.bin`；提示完整 PX4 日志列表见文件页）；工具页下拉选 `.ulg` 仍留工具页自动重跑。
- **E2E**：`.tmp/px4-panel-e2e.mjs` **44 PASS/0 FAIL**（真实 gcsd+web/dist+真实 QGC 目录，全新 profile）：QGC 51 行/徽标/日期/只读；QGC `.ulg` 自动 PX4 回顾；QGC 2 份 `.bin` 自动 AP 概要（ArduPlane V4.7.0-dev、5 卡、无 `.pxv`）；RGCS `.bin` 自动 AP 概要、`px4-log11.ulg` 自动 PX4 回顾；分析开/关/再开；工具页 1↔17 项自动切换/选中/回退；无 console error。`.tmp/px4-panel-binsonly-e2e.mjs` **16 PASS/0 FAIL**（QGC 目录仅 2 `.bin`）：未打开日志 18 项、PX4 下拉禁用提示、文件页 2 条 `.bin` 自动 AP 概要、config 写回。
- **最终门禁**：Rust workspace **972 passed / 0 failed / 2 ignored**；前端 **294 passed / 0 failed**；`pnpm check` 0 errors/7 既有 warning、eslint/prettier/build 通过；clippy/fmt 通过；面板 50、工具 18/已上线 15 不变；预设 22（§7.8）。

### 7.8 界面统一「PX4 日志」+ 预设「PX4 日志回顾」（2026-12-15 用户追加）

- **命名**：用户要求「QGC 日志应该叫 px4 日志」「做好面板预设」。所有用户可见文案统一 **PX4 日志**（`PX4 日志（只读）` 来源、`PX4 日志` 下拉/目录/错误/空态/提示、catalog 提示、server 错误文案、脚注）；技术标识不改：`QGroundControl/Logs` 目录、`RGCS_QGC_LOG_DIR`、WS `log.qgc.*`、`source:"qgc"`、`logState.qgc`、CSS `qgc*`。列表仍含 `.ulg`+`.bin`，按解析 kind 自动匹配。
- **预设**：`presets.ts` 新增第 22 套 `px4-log`「PX4 日志回顾」（group 规划与数据，位于「日志分析」前）：`row([0.6,0.4], [panel('log', {fileSource:'qgc', analysisTool:'px4_review'}), panel('plot', plotSeries(120))])` → 导出网格 **log | plot 两列**；不摆地图（2026 PX4 日志大多无 GPS topic，空地图占地方；要看航迹切「日志分析」预设）。`LogPanel` 的 `fileSource` 初值从 `config.fileSource` 读取（`'qgc'`→PX4 日志只读来源，默认 `rgcs`）。选该预设后直接显示 PX4 日志 51 行，点 `.ulg`→PX4 回顾、点 `.bin`→AP 概要；原「日志分析」预设（log+map+plot、RGCS 来源）保留。
- **计数/测试**：预设 21→**22**；面板仍 50；`check-doc-counts` 预设 22（14 处）通过；`test-edition` 12/12（21→22）；`test-presets` 108→**114/114**；前端 `pnpm test` **294**；README/SUMMARY/STUDIO/DEVELOPMENT/GAP-MP-QGC/MP-PLUGINS-COMPARISON/ACCEPTANCE §44 同步。
- **E2E**：`.tmp/px4-panel-e2e.mjs` **54 PASS/0 FAIL**（含预设断言；改名后文案）；`.tmp/px4-panel-preset-e2e.mjs` **8 PASS/0 FAIL**（切 `px4-log` → PX4 日志来源 51 行；QGC `.ulg`→PX4 回顾、`.bin`→AP 概要；切「日志分析」→RGCS 来源）；`.tmp/px4-panel-binsonly-e2e.mjs` **18 PASS/0 FAIL**；QGC 51 文件 sha256/size/mtime 不变；无 console error。

### 7.9 图表单独放大（弹层 + 缩放 + PX4 按视口高分辨率）+ 侧栏裁剪修复（2026-12-15 /grill-me 确认）

- **需求确认（7 问）**：单图放大成全应用视口遮罩弹层（不做左右切换；Esc/×/点遮罩关）；共用 `AnalysisChart` 升级（PX4 18 图 + AP 11 视图 61 处）；手势与「日志分析」大曲线 Plot 同级（左键框选/右键或 Shift 平移/滚轮缩放/双击复位/触屏 pinch+单指平移/Y 自适应/悬浮读数/复位按钮与范围）；PX4 缩放后按可见时间区间向后端重取高分辨率（`max_points=2000`，只更新弹层，主界面不变；AP 本地缩放）；顺手修侧栏 5 页签裁剪。
- **实现**：`AnalysisChart.svelte` 新增 `button.chart-expand`、`.chart-modal`（title/legend/plot/canvas/hint/range/status/tip）、props `label/loadRange/onmodalclose/onreset`、手势与悬浮读数（主图 draw/范围不变）；`chartZoom.ts` 纯函数 + `test-chart-zoom.mjs` 33 单测；`analysisFeed.svelte.ts` 新增 `runAuxAnalysis/cancelAuxAnalysis`（独立 aux job/reqId，不改 `current[tool]`、不套全局时间窗，断线/取消/迟到/清理）；`Px4ReviewView.svelte` 18 个纯 series builder + `CHART_LABELS` + `LOAD_RANGE`（夹主窗口→aux `px4_review` time 区间+2000→同 builder）；`LogPanel.svelte` 仅侧栏 CSS（`.tab flex:1 1 0; min-width:0`、来源可换行；1440/1280/896 下 tabs scrollWidth=clientWidth=224、5 页签完整、来源完整）。
- **验证**：前端 **327 passed**（294+33 chart-zoom）；preset 114/114；edition 12/12；svelte-check 0/7 既有 warning；lint/format/build OK；Rust **972 passed/2 ignored**、clippy/fmt OK（后端未改）；真实 E2E `.tmp/px4-chart-zoom-e2e.mjs` **41 PASS**（18 图；缩放后 aux `max_points=2000`→vibration 2000 点 > 主图全段 1600；主界面 mainSnap 深比较不变、主 WS payload sha256 不变；取消/防抖/重跑关弹层；AP 流统计本地缩放无 aux；无 console error）；独立 harness **63 PASS**；aux harness **26 PASS**；回归 panel 54 + preset 8 + binsonly 18；合计本轮复跑 **184 PASS/0 FAIL**。
- **限制**：aux 仍复用完整 `px4_review`（多算 summary/checks 但丢弃；防抖 220ms；无新后端协议）；AP 弹层本地缩放；弹层无上一张/下一张；触屏为合成事件验证，未真机；高分辨率失败路径由 mock 覆盖；仍 50 面板/22 预设/18 工具。

### 7.10 日志按固件分类 + 列表移除/磁盘删除 + 导入自动识别打开 + 消息关闭分析 + 高缩放下拉（2026-12-16）

- **用户要求**：点消息字段自动取消分析展示原始消息；按固件（ArduPilot/PX4）识别成两个列表，不要按地面站/RGCS 日志区分；列表可移除，也可选择删磁盘；导入自动识别 AP/PX4 并打开；另报 UI 缩放 >100% 下拉被截断。
- **实现**：服务端 `sniff_kind` + `log.list`/`log.qgc.list` entries `kind` + `import_file` `kind` + `delete_qgc_files`/`log.delete source:"qgc"`；logFeed `QgcLogEntry.kind`/`LogFileInfo.kind`/`requestQgcDelete`/`log.deleted source`（并修 error 清理竞态）；`logCatalog.ts`（固件分类/隐藏键/恢复）；LogPanel 两固件页签 `.fwtab`（`ArduPilot 日志`/`PX4 日志`，合并 app+qgc、按 kind 自动切、`<details class=otherfiles>` 其它文件）、徽标、排序/分组、隐藏恢复条、两选项移除弹层（仅列表移除 localStorage / 同时删磁盘 app+qgc）、清理只清本机目录、导入自动打开+匹配、消息/字段/＋/组切换关闭分析（点消息自动首条）；Px4ReviewView 下拉聚合两来源 PX4 日志；预设 `px4-log`→`firmware:'px4'`、`log`→`firmware:'ap'`；`fancySelect.ts` 高缩放 `vw/vh = innerWidth/innerHeight / uiScale()` 修复（原按视觉 px 当布局 px 导致弹层超出视口无滚动）；catalog hint 去只读。
- **验证**：`firmware-lists-e2e.mjs` **67 PASS**；`zoom-dropdown-e2e.mjs` **17 PASS**（125/150/175/200%）；前端 **339 passed**；preset 114/114；edition 12/12；server **191+3 perf**；clippy/fmt；svelte-check 0/7 既有 warning；build OK。
- **限制**：仅列表移除=本机 localStorage（非跨设备）；QGC 原文件删除不可恢复（显式确认）；混选 app+qgc 单侧失败时错误摘要可能覆盖；旧 `.tmp/px4-panel-*` 脚本未逐条更新（新 E2E 覆盖关键回归）；tlog/mcap 折叠其它文件。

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
| `crates/logtools/src/stream_stats.rs` | `StreamStats/StreamStats.js`、`mavlink_msgs.js`、`index.html`、`modules/JsDataflashParser` | 消息流率/带宽/占比；仅 .bin；总字节为已解析记录之和（与 composition 一致） |
| `crates/logtools/src/rotation_check.rs` | `RotationCheck/RotationCheck.js`、`Matrix3.js`、`index.html` | 46 项旋转目录、矩阵/欧拉/轴映射；修正万向锁欧拉不可回代；日志 AHRS/COMPASS 一致性为 RGCS 扩展 |
| `crates/logtools/src/scurve_tool.rs` | `SCurveTool/SCurveTool.js`、`ardupilot/*`、`index.html`、`params.json` | ArduPilot `SCurve.cpp`/`AC_WPNav` 的 f32 逐式移植；不内嵌 wasm |
| `crates/logtools/src/kinematic_tool.rs`、`kinematic_tool/ruckig.rs` | `KinematicTool/KinematicTool.js`、`ardupilot/control.js`、`Ruckig/ruckig.js`、`index.html` | 角运动学 sqrt/SCurve/Ruckig；Ruckig 1-DoF 自研重写（上游 Ruckig MIT，来源记录在 ruckig.rs） |
| `crates/logtools/src/airspeed_fit.rs` | `AirspeedFit/airspeedfit.js`、`airspeedfit_core.js`、`index.html`、`params.json` | 空速比联合拟合（常风/噪声/ISA）；Open-Meteo/METAR 不移植，离线 ISA/baro/custom |
| `crates/logtools/src/geofence_generator.rs` | `GeofenceGenerator/GeofenceGenerator.js`、`index.html` | 几何校验/简化/QGC WPL 110/RGCS 围栏 JSON；不移植 Overpass/Leaflet；修正上游自交/经度 wrap bug |
| `crates/logtools/src/thrust_expo.rs` | `ThrustExpo/ThrustExpo.js`、`index.html`、`ThrustExpo.css`、`params.json` | 推力表拟合/悬停/建议参数；修正 `.param` MOT_SPIN_MIN 不生效 bug；固定 expo 确定性 |
| `crates/logtools/src/analytic_tune.rs` | `AnalyticTune/AnalyticTune.js`、`index.html`、`params.json`、`modules/fft.js` | 频响/闭环预测/候选/启发式指标（指标为 RGCS 扩展）；合成合法 DataFlash 黄金（无真实 SysID 日志）；修正上游数组越界/长度 bug |
| `crates/logtools/src/px4_review.rs` | PX4 ULog 话题语义 + Flight Review 公开绘图/规则（`app/plot_app/configured_plots.py`、`config_tables.flight_modes_table`，BSD-3-Clause，仅参考不复制）；本机 pyulog 1.2.4 独立参考 | PX4 飞行回顾：12 checks/10 图表/modes 三套枚举分源/NaN 过滤/failsafe；不内嵌 Flight Review/pyulog/不上传 |
| `crates/logtools/tests/fixtures/*` | 上述参考页面（Edge headless 真实输出） | 参考版本/日志 SHA-256/容差/期望值随 fixture 保存；参考页面与 WebTools 源码不随 RGCS 分发。 |

其他随算法保留的第三方数据/许可：WMM 系数（NOAA，公有领域）；ArduPilot 参数元数据（GPL-3.0）；FFT/矩阵/四元数等数学为自行实现，不引入其 JS 库。`nusb` 为 MIT OR Apache-2.0，与 GPL 兼容；`osd_meta.json` 的内容仅参数范围/步进，无上游 UI 资源。
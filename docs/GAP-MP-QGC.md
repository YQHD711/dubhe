# 完全对标 MP / QGC 的功能缺口盘点

> 日期：2026-12-14
> 问题：如果目标是「功能完全对标 Mission Planner + QGroundControl」，RGCS（rgcs）还有哪些没做好？
> 方法：逐文件核对 40 个面板 / 12 个 crate / 11 份 proto 契约 / 命令白名单，
> 对照 MP 官方功能页（DATA/PLAN/SETUP/CONFIG/SIMULATION/Advanced）与 QGC 5.x 用户指南（Fly/Plan/Vehicle Config/Analyze/Settings）。
> 纪律：每条缺口都落到「有没有代码 / 代码走到哪一步」，不靠印象。

---

## 1. 一句话结论

**核心飞行闭环已经对齐 MP 的高频部分，部分维度（曲线字段、预设布局、PX4 版本选择、RTK）甚至超出。
但「完全对标」还差得远——缺口集中在四块：任务规划的高级工具、Analyze 的类目、飞控设置的长尾、以及若干明确不做的功能域。**

按缺口性质分三类：

| 类别 | 含义 | 数量 |
|---|---|---|
| 🟢 已对标/超出 | 有实现且有证据 | ~30 项 |
| 🟡 半做/未验证 | 有代码但没走完整回路，或缺外部条件 | ~14 项 |
| 🔴 未做 | 完全没有，其中一部分是**明确不做** | ~18 项 |

> 注意：现有文档（README / SUMMARY / HANDOFF）的自我定位是「对标 MP 日常高频部分，
> 不追求全部」。本文件是**按你要求把标准抬到「完全对标」**后重新盘点的结果——
> 因此下面很多 🔴 项是项目主动选择不做的，不是遗漏。

---

## 2. 已经对标甚至超出的（不展开，只列证据锚点）

| 域 | 能力 | 证据 |
|---|---|---|
| 飞行监控 | HUD / 地图(GCJ-02) / 3D 场景 / 原始消息 / 数值表 | registry 40 面板；[ACCEPTANCE §14](ACCEPTANCE.md) 完整飞行闭环 |
| 曲线 | **任意 MAVLink 消息任意字段**（D-020 后）、订阅并集 | `DECISIONS D-020`；`git log 3cc4df5` |
| 参数 | 4691(AP)/3092(PX4) 元数据、参数树、Ctrl+F、按位 requires、备份 | SUMMARY §3 / §5 |
| 声明式面板 | 17 份 DSL / 155 项 | [PANEL_DSL](PANEL_DSL.md) |
| 固件刷写 | AP/PX4 官方索引 + 版本选择 + URL + 本地文件，擦/写/CRC/重启 | [D-014](DECISIONS.md)；真机各一次 |
| RTK | NTRIP + RTCM 注入，5 种数据源，固定/浮点/基线 | `proto/rtk.md`；RtkPanel |
| 布局 | 17 套预设 + 自由拆分 | `presets.ts`（MP/QGC 都没有对等物） |
| 多端 | Win / Linux x64+arm64 / Android / Web | README |
| AI | MCP 15 工具 + 站内 AI | [AGENT-MCP](AGENT-MCP.md) |

---

## 3. 🔴 核心缺口：任务规划（Plan View）——差距最大的一域

MP 的 PLAN 页和 QGC 的 Plan View 是「功能完全体」的主战场，这里缺口最集中。

| # | 功能 | MP / QGC | RGCS现状 | 补齐难度 |
|---|---|---|---|---|
| 3.1 | **多边形围栏** | 都有（QGC `+Polygon` / MP 多边形） | 🔴 SITL 拒绝 `Invalid FENCE_TOTAL`；只有圆围栏 | 中，需 ArduPilot 源码定位判据，`fence_probe.rs` 已留探针 |
| 3.2 | **Rally 集结点** | 都有（QGC 独立 Rally 页 / MP 右键加集结点） | 🔴 无。翻译文件里出现「集结点」只是飞行模式说明，**没有编辑功能** | 中，MAVLink 有 `RALLY_POINT` 协议 |
| 3.3 | **Survey / 走廊 / 结构扫描测绘模式** | QGC Pattern 工具一键生成蛇形航线 | 🔴 完全没有（代码里 `survey/corridor/scan` 零命中） | 中高，算法+参数面板 |
| 3.4 | **地形剖面图 / 地形跟随规划** | QGC 底栏 Terrain Profile | 🔴 无（只有飞行模式里的「地形跟随」枚举翻译） | 高，需地形高程数据源 |
| 3.5 | **任务统计**（总距离/预计时间/最大遥测距离/耗电） | 都有 | 🔴 无 | 低，纯前端计算 |
| 3.6 | **任务变换**（平移 / 旋转 / 重定位 / 改高度） | QGC Transform mission | 🔴 无 | 低，纯前端几何 |
| 3.7 | **任务模板** | QGC 按机型筛选模板 / MP 多套生成向导 | 🔴 无 | 中 |
| 3.8 | **KML 导入导出** | QGC `Save as KML` | 🔴 无 | 低 |
| 3.9 | **任务文件 Open / Save** | 都有（本地存航线文件） | 🟡 有 local 草稿，但没有独立的存/开文件动作 | 低 |
| 3.10 | ROI 地图工具 | QGC ROI 工具 | 🟡 命令层支持 `DO_SET_ROI`(205 已映射)，但无地图点选工具；SITL 不回执 | 低 |
| 3.11 | 航线与 MP 互传 | — | 🟡 自测闭环通过，缺 MP 客户端实测 | 需外部条件 |
| 3.12 | 高级命令（跳转/延时/改变速/样条） | 都有 | 🟢 `CMD_NAMES` 已覆盖 16/17-19/82/93/112/177/178 等 | — |

> 航点编辑基础（双击加点、右键菜单、拖拽、上传后自动回读核对）**已经做得很扎实**，
> 见 `MapPanel.svelte` 顶部三条安全措施注释。缺的是「生成」和「分析」这一层。

---

## 4. 🔴 核心缺口：Analyze / 日志分析

| # | 功能 | MP / QGC | RGCS现状 |
|---|---|---|---|
| 4.1 | Log Viewer（参数变化过滤 + GPS 飞行轨迹地图 + 状态消息） | QGC 5.1 统一 Log Viewer | 🟡 有 `.bin/.tlog/.mcap` 解析 + 曲线；**但无「参数变化」tab、无 GPS 轨迹地图视图** |
| 4.2 | 机载日志下载（FTP 优先，legacy 回退，单条删除） | QGC 5.1 | 🟡 `mavftp.rs` 有下载实现（日志导入链路在用），**但「列出机载日志目录 / 单条删除 / UI 入口」未确认完整** |
| 4.3 | 日志按日期/大小排序 + 自动清理 N 天前 | MP Sort TLogs / Age Map Data | 🔴 无（`MP-PLUGINS-COMPARISON §2②` 列为值得做，约 2h） |
| 4.4 | GeoTAG 影像（照片打 GPS 坐标） | QGC Analyze | 🔴 无 |
| 4.5 | 日志与 MP 解析结果对比 | — | 🟡 自测通过，缺 MP 结果样本 |

---

## 5. 🔴 核心缺口：飞控设置 / 系统

| # | 功能 | MP / QGC | RGCS现状 |
|---|---|---|---|
| 5.1 | **MAVLink Console**（直接发命令到飞控） | QGC Analyze 独立工具 | 🔴 无。命令只能走 Actions 面板的白名单按钮 |
| 5.2 | **SITL / HIL 启动管理** | MP SIMULATION / QGC 外部 | 🔴 明确不做（PLAN §1.2），但有只读 mock 源不违反边界 |
| 5.3 | **视频流 + 仪表叠加** | 都有（QGC 核心特性 / MP HUD 视频） | 🔴 明确不做 |
| 5.4 | **多机管理** | QGC 支持多载具 / MP Follow Me 等 | 🔴 明确不做（单机地面站） |
| 5.5 | **语音播报**（事件/低电量语音） | MP Speech | 🔴 无（前端无 speechSynthesis） |
| 5.6 | **插件机制 / Python 脚本** | MP 插件 dll + Python 脚本 | 🔴 明确不做（有意的取舍，行为可审计） |
| 5.7 | **NMEA 输出** | MP Ctrl-G 输出 2Hz NMEA 到串口 | 🔴 无 |
| 5.8 | **天线跟踪器** | MP Antenna Tracker | 🔴 无 |
| 5.9 | **GPS 欺骗/干扰指示** | QGC 5.1 | 🔴 无 |
| 5.10 | **MAVLink 签名指示 + 密钥管理** | QGC 5.1 | 🔴 无（`mav-core` 无 signing） |
| 5.11 | 参数 Favorites tab | QGC 5.1 Full/Modified/Favorites | 🟡 有 Ctrl+F 五态提示，但无「收藏」概念 |
| 5.12 | 冷门参数组 SERVO_* / RELAY_* | MP 全覆盖 | 🟡 未做（NTF_* 已做，优先级低） |
| 5.13 | PX4 component metadata 在线下发 | QGC 会解析缓存 | 🔴 未做（老板子才需要） |
| 5.14 | macOS / iOS 客户端 | QGC 全平台 | 🔴 明确不做 macOS；iOS 无 |

---

## 6. 🔴 固件刷写的长尾

| 功能 | MP / QGC | RGCS现状 |
|---|---|---|
| SiK 电台 / PX4 Flow 固件升级 | QGC 有 | 🔴 无 |
| Reboot to ROM Bootloader（USB DFU）/ Flash ChibiOS Bootloader | QGC Advanced | 🔴 无（厂家私有 DFU 链明确不做） |
| PX4 `bootloader.bin` 首刷独立入口 | QGC 有 | 🔴 无（AUDIT §11.1 已记录，老板子升级 PX4 1.18 需要先刷 BL） |

> 主流程（AP/PX4 互刷 + 版本索引）**超出 MP**，别误判为缺口。

---

## 7. 🟡 半做 / 未验证（有代码，但没走完）

这几项文档已如实标注，按纪律不标记为完成，但也不是「完全没做」：

| 项 | 卡在哪 |
|---|---|
| 六面加速度计校准完整回路 | 需人翻转机身；只验证了触发 |
| 电机真的转动 / 相机云台动作 | 需硬件；SITL 无电机/云台，命令不回执 |
| 遥控通道**有数据**时的渲染 | 需 RC 接收机；只验证过空状态 |
| 校准命令完整回路 | 会改 SITL 传感器状态，未执行 |
| 位标签与固件一致性 | 用面板 `bits` 覆盖，但没匹配 4.x pdef 交叉验证 |
| 与 MP 参数零差异 | 脚本就绪，缺 MP ConfigRawParams 导出 |
| 几小时级稳定性 | 只测到 10 分钟 |
| Android APK | Rust 侧编译通过，缺 Gradle 依赖下载（网络） |

---

## 8. 明确的取舍（做得到但选择不做）

这些不是「没做好」，是产品边界。要完全对标就得推翻这些决定：

1. 冷门配置面板、SITL 启动管理、视频流、多机编队（README 硬边界）
2. MP 插件机制（扩展性 vs 可审计，有意取舍）
3. AI 不接管控制回路、不做「AI 自动飞」、不做多机 agent（AGENT-MCP §11）
4. 恢复出厂等无回滚路径的操作

---

## 9. 补齐路线图（按性价比排序）

如果目标是**尽可能接近完全对标**，建议顺序：

**第一梯队（低难度、纯前端、见效快）**
1. 任务统计（3.5）+ 任务变换（3.6）+ KML 导入导出（3.8）—— 都在 `MapPanel`/`missionFeed`，改前端几何与计算
2. 自定义告警阈值（对应 MP Warning Manager，`MP-PLUGINS-COMPARISON §2①`，约半天）
3. 日志按日期/大小管理 + 自动清理（4.3，约 2h）
4. 消息速率目标/实际并排反馈 —— 已有 streamrates 面板，**确认是否已合并此项**

**第二梯队（中难度，需要协议实现）**
5. Rally 集结点（3.2）—— MAVLink 有 `RALLY_POINT` 协议
6. 任务文件 Open/Save + 航线模板（3.9 / 3.7）
7. 多边形围栏（3.1）—— 先解决 `Invalid FENCE_TOTAL`，探针已留
8. MAVLink Console（5.1）—— 白名单之外的受控命令入口
9. Log Viewer 的参数变化 tab + GPS 轨迹视图（4.1）

**第三梯队（高难度 / 需外部条件）**
10. Survey / 走廊 / 结构扫描生成（3.3）
11. 地形剖面图（3.4）—— 需高程数据源
12. 固件长尾（第 6 节）、GeoTAG、NMEA 输出、语音播报
13. 视频流 / 多机 / SITL 管理 / 插件机制 —— 这些要推翻既有产品边界，先做决策（DECISIONS）再动手

**需要外部条件、写代码解决不了的**（按 HANDOFF §6）：多边形围栏判据需 ArduPilot 源码；
位标签交叉验证需 4.x pdef；与 MP 零差异需 MP 导出样本；校准/电机/云台需硬件。

---

## 10. 校准「完全对标」的预期

严格说，**MP 和 QGC 本身也不是功能对等的两款产品**：
- QGC 强在 Plan View 的模式生成、Vehicle Config 引导、Analyze 工具集、多机与跨平台；
- MP 强在长尾配置、插件/脚本、SITL 管理、语音/NMEA/天线跟踪这类「极客」功能。

RGCS目前是「单机、飞行闭环扎实、监控与参数体验好」的形态。要宣称完全对标，
**最小可感知差距是 Plan View 的高级工具（第 3 节）和 Analyze 的类目（第 4 节）**——
这两块补齐，用户从 MP/QGC 迁移时的「功能缺失感」会大幅下降；
剩下的是长尾与产品取舍，按 DECISIONS 流程逐条决策即可。

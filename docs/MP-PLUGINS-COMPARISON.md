# MP 插件对照：哪些我们已有、哪些值得做、哪些不做

> 来源：`Mission Planner/temp/` 目录里的第三方插件列表（约 60 个 dll）。
> 结论先给：**大部分是 MP 特有的插件机制，对我们没有直接对应物；
> 但有 3 个概念值得吸收，2 个明确不做。**

---

## 1. 已有对应物（功能已覆盖，实现不同）

| MP 插件 | 我们这边 |
|---|---|
| MAVLINK Inspector | 「原始消息」面板（限流 + 频率统计 + 全部字段） |
| Message Interval | `def-stream-rates`（SR0/SR1 各类消息 Hz） |
| Param Restore / Param gen | 「参数备份」面板 + `export-param-file.mjs` |
| 3D map | 「3D 场景」面板 |
| Dashboard | 22 套预设布局（含 PX4 日志回顾）+ 自由拆分 |
| Toggle Safety Switch | 「动作」面板的模式/解锁按钮 |
| Force Accel Cal / Force Compass Cal / mag cal log | 「传感器校准」+ `INS_ACCOFFS` 判据 |
| gimbal test | 「相机/云台」面板 |
| hex Mavlink decode | 「原始消息」的 fields 展开 |
| Log 相关（Sort TLogs / logindex / Age Map Data） | 「日志分析」面板（文件列表 + 解析 + 曲线） |

## 2. 值得做（我们确实没有）

### ① 自定义警告（对应 Warning Manager）

MP 这个插件允许用户定义「某个字段超过阈值就弹警告」。
我们没有——现在的告警都是写死的（HUD 的电池 <10V、振动 >30）。

**为什么值得做**：不同机型的合理阈值不同（大桨振动和 5 寸桨不是一回事），
写死的阈值一定会误报或漏报。

实现思路：`node.config.alarms = [{ fieldId, op, value, level, text }]`，
在 HUD 状态行和「起飞前检查」里各接一遍。**约半天**。

### ② 日志按日期/大小管理（对应 Sort TLogs / Age Map Data / rip all tv）

我们有日志列表和解析，但**没有**：
  - 按时间/大小排序与批量清理
  - 自动删除 N 天前的日志

**为什么值得做**：飞控或地面站跑久了 `data/logs` 会堆到几 GB，
现在只能手动去文件管理器删。**约 2 小时**。

### ③ 消息频率的可视化反馈（Message Interval 的进阶）

我们现在能改 `SR*_*`，但**改完不知道实际效果**。
「原始消息」的统计视图能看到实际 Hz，但两者不在一个屏。

**为什么值得做**：调流速率最容易犯的错就是"改完把链路堵死"。
把「目标 Hz」和「实际 Hz」并排显示就没这个问题。**约 3 小时**。

## 3. 明确不做

| MP 插件 | 为什么不做 |
|---|---|
| **Bootloader Upgrade / DFU Mode** | **已实现**（D-014）：`.apj`/`.px4` 的 bootloader 擦写 + CRC 校验；厂家的私有 DFU 工具链仍不做 |
| **Follow Me / Swarm / Sequence Swarm / Follow the Leader** | 需要多机或手机 GPS。我们是单机地面站，做一半的编队功能比没做更危险。 |
| NMEA / MicroUblox / Moving Base | 基站/RTK 专用，需要 NTRIP 客户端与串口透传。受众极窄。 |
| OSDVideo / VLC / rip all tv | 视频叠加与播放，属于另一个产品方向。 |
| Shp to Poly | 围栏多边形导入。**我们连多边形围栏本身都还没跑通**（SITL 拒绝 FENCE_POINT），先做导入是本末倒置。 |
| CoT / ADSB / Proximity | 需要外部目标源（ADS-B 接收机、战术电台）。 |

## 4. 一句话结论

**那批插件里没有一个是我们「必须有但没有」的核心能力。**
真正值得吸收的是三个**做法**（可配置告警、日志治理、速率反馈），
而不是那三个 dll。

> 顺带一提：MP 的插件机制本身（往 temp 里丢 dll 就多一个功能）我们**不打算学**——
> 那套机制的好处是扩展性，代价是**没人知道装了哪些插件、谁改了什么行为**。
> 我们的面板是编译进前端的，行为可审计。这是一个有意的取舍。

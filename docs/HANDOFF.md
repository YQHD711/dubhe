# 交接说明

> 如果你是接手这个项目的人，**先读这一页**，10 分钟能把它跑起来并知道该改哪里。
> 更详细的内容按需跳转：结论看 [ACCEPTANCE](ACCEPTANCE.md)，过程看 [PROGRESS](PROGRESS.md)，
> 坑看 [PITFALLS](PITFALLS.md)，取舍看 [DECISIONS](DECISIONS.md)。

---

## 1. 十分钟跑起来

```powershell
# 0) 前置：Rust 1.85+（MSRV，见 Cargo.toml）/ Node 20+（前端）+ 可选 SITL

# 1) 一条命令确认验证工具都活着（约 90 秒；UI/Foxglove 两项会自动拉 SITL 实例）
node scripts/probe-check.mjs
#    期望：6/6 通过。找不到 SITL 时这两项记 SKIP、退出码 3 —— 3 不是失败，是「没验」

# 2) 提交前门禁（不需要 SITL，约 60 秒）
powershell -File scripts/pre-commit.ps1
#    期望：RESULT: 全部通过

# 3) 端到端回归（需要 SITL + gcsd，约 60 秒）
node scripts/regression.mjs
#    期望：12/12 通过
```

这三步全绿，说明代码、工具链、业务功能都没问题。**任何一步红，先别改代码，先查那一步的前提**（见 §5）。

### 起 SITL（回归需要）

```powershell
$env:HOME = "$env:USERPROFILE\Documents\Mission Planner\sitl\copter"   # 必须设，否则 copter 起不来
cd "$env:USERPROFILE\Documents\Mission Planner\sitl"
# 注意：--defaults 的路径**不能加引号**，ArduPilot 会把引号当路径的一部分（PITFALLS E5）
.\ArduCopter.exe --model "+" --home "47.3977419,8.5455939,488,270" --defaults "$env:USERPROFILE\Documents\Mission Planner\sitl\default_params\copter.parm" --serial0 tcp:0

# 另开一个窗口
gcsd --source tcp:127.0.0.1:5760 --listen 127.0.0.1:8080 --web web/dist
#    成功标志：参数拉取结束 received=1351 total=1351
```

---

## 2. 代码地图：改什么去哪里

| 你想改 | 去哪里 | 注意 |
|---|---|---|
| MAVLink 编解码 / 版本 | `crates/mav-core` | v1/v2 必须逐帧判断（PITFALLS A1） |
| 传输（tcp/udp/串口/文件） | `crates/transport` | 串口在 Windows 要反斜杠反斜杠点反斜杠前缀（E2b） |
| 遥测字段 | `crates/telemetry/src/fields.rs` + `proto/frames.md` | **两处必须同时改**，用 `check-raw-contract.mjs` 验证 |
| 前后端帧格式 | `proto/frames.md` → `protocol.rs` + `decode.ts` | 契约单点维护，改一处要同步三处 |
| 参数 | `crates/params` | 拉取状态机 + 写入队列（串行） |
| 任务 | `crates/mission` | seq=0 是 home，飞控会静默丢弃（A7） |
| 日志解析 | `crates/logparse` | DataFlash 的 type 号会随固件变（A8） |
| 面板 | `web/src/studio/panels/defs/*.json` | **加面板只写 JSON**，不写组件（PANEL_DSL） |
| 参数元数据 | `data/apm.pdef.xml` | **不要手改**，用 `scripts/convert-mp-metadata.mjs` 从 MP 生成 |
| 位标签与 pdef 不符 | 面板定义的 `bits` 字段 | pdef 是外部数据，别改它；在定义里覆盖并标注来源 |
| 面板分组 | `web/src/studio/registry.ts` 的 `group` | 分组是**设计决定**，不要从名字推导 |
| 面板里读参数 | 先 `acquireParams()` | 否则 `getParamValue` 恒为 null（踩过两次） |
| 写空状态 / 错误态文案 | 先查 `docs/UI-STATES.md` | 有一半的分支是死分支，别描述不会发生的事 |
| 地图 | `web/src/render/map.ts` | GCJ-02 是「先偏移再投影」（PROVIDERS §0） |
| 原生壳 | `desktop/` | 桌面 spawn sidecar；移动端内嵌 `gcsd::run` |

---

## 3. 三条必须知道的铁律

1. **契约单点维护**：`proto/*.md` 是真相。改帧格式必须同时改 `protocol.rs` + `decode.ts`，
   并用对应的 probe 验证（`check-raw-contract.mjs` / `security-probe.mjs`）。
2. **面板不许写一次性界面**：所有面板 = 一份 JSON + `PanelEditor.svelte`。
   需要新字段类型时**先论证**（PANEL_DSL §1 解释过为什么）。
3. **测出来的才算数**：任何「应该没问题」的判断都要落到一条命令或一个数字上。
   `docs/ACCEPTANCE.md` 里每条结论都配了复现命令。
4. **看到「没有数据」先确认是不是读错了源**。这条是踩出来的：
   「（无元数据）」这个提示曾经分别对应过三种完全不同的根因
   （面板读错定义 / pdef 缺整段 / 解析格式错）。现在这个提示已经拆成五态，
   但遇到任何"什么都没有"的界面，第一件事仍然是确认**它读的是不是它该读的东西**。

---

## 4. 已知边界（**别当成已完成**）

| 项 | 状态 | 缺什么 |
|---|---|---|
| 与 MP 参数零差异 | 🟡 脚本就绪 | MP 的 ConfigRawParams 导出文件 |
| 与 MP 互传航线 | 🟡 自测闭环通过 | MP 客户端操作 |
| 与 MP 日志解析对比 | 🟡 自测通过 | MP 的解析结果 |
| iPad / 真机局域网 | 🟡 服务端+鉴权已验证 | 真设备（防火墙那层只能提示） |
| Jetson Orin 串口 | 🟡 用户态已验证（qemu） | 硬件（电平/流控/dialout） |
| Android APK | 🔴 Rust 侧编译通过 | Gradle 依赖下载（网络） |
| 前端 CPU 真实值 | ✅ **飞行预设 14.9%**，噪声 0.4 点 | 已用 CDP TaskDuration 测准（ACCEPTANCE §15） |
| 多边形围栏 | 🔴 **SITL 拒绝了 FENCE_POINT** | ArduPilot 源码（判据未知，见 ACCEPTANCE §19） |
| 遥控通道渲染 | 🔴 只验证过空状态 | RC 接收机 |
| 校准完整回路 | 🔴 只验证了触发 | 会改变 SITL 传感器状态 |
| 相机/云台动作 | 🔴 命令不回执 | 硬件（SITL 无相机/云台） |
| pdef 位定义准确性 | 🟡 用面板 `bits` 覆盖 | 匹配 ArduCopter 4.x 的 pdef（两份外部数据都是 3.x） |

补法：有 MP 就跑 `compare-mp-params.mjs`；有硬件就插上跑 `serial:`；有网络就 `tauri android build`。
**都不需要改代码**。

---

## 5. 出问题先看哪里

| 现象 | 先查 | 多半是 |
|---|---|---|
| 回归某项超时 | SITL 是否还在跑 | SITL 在最后一个 GCS 断开后会退出 |
| 探针自检红 | gcsd 能否启动 | 端口 18120-18124 被占 / 二进制没编译 |
| 页面空白 | 浏览器 console | 多半是后端没起（先看 `/healthz`） |
| 参数表空 | 首页顶栏的链路状态 | 没连上飞控，或 token 未提供 |
| 局域网打不开 | 三道门 | `--listen 0.0.0.0` → `--token` + `?token=` → **防火墙** |

---

## 6. 下一步建议（按性价比排序）

**当前状态见 [SUMMARY.md](SUMMARY.md)**（一页看完能干什么、凭什么这么说）。

### 需要外部条件才能推进的（写代码解决不了）

| 项 | 缺什么 |
|---|---|
| **多边形围栏** | ArduPilot 源码，用来定位 `Invalid FENCE_TOTAL` 的判据。探针已留在 `crates/gcsd/examples/fence_probe.rs` |
| 遥控通道有数据时的渲染 | RC 接收机（SITL 无） |
| 校准完整回路 | 会改变 SITL 传感器状态，需要一台可以随便折腾的 SITL |
| 电机真的转动 / 相机云台动作 | 硬件 |
| 位标签交叉验证 | 一份匹配 ArduCopter 4.x 的 pdef（手上两份外部数据都是 3.x） |
| 与 MP 参数零差异 | MP 的 ConfigRawParams 导出文件（脚本已就绪） |
| Android APK | 能连 Google Maven 的网络 |

### 还能写代码做的（优先级递减）

1. 继续补 DSL 定义：`MOT_*`（电机/桨）、`LAND_*`（降落）、`CIRCLE_*`（绕圈）
2. 面板联动（点 PID 的某项跳到参数树对应位置）
3. 更长时长的稳定性测试（现在只测到 10 分钟）

> **已经做完的**（都有可复现证据，见 ACCEPTANCE）：真实 CPU 14.9%（§15）、
> PID 写入往返 + eeprom 持久化（§16）、Ctrl+F 高级参数（§17）、按位 requires（§18）、
> pdef 换源到 4691 个参数（§19）、完整飞行闭环（§14）、装机六项判断（§21）、
> 600 秒浸泡九次采样恒定（§24）、8 套预设全量走查（§21，当时 8 套，现 18 套）、三层验证全绿（§28）。

---

## 7. 这个项目刻意**不做**的事

冷门配置面板、SITL 启动管理、视频流、多机编队。
遇到这些需求用 Mission Planner 兜底——**明确不做比半做更好**。

### 7.1 曾经的硬边界「固件刷写」现在做了（D-014）

现场没有第二台电脑时，只能靠这台地面站刷固件。契约见 [proto/firmware.md](../proto/firmware.md)，
现支持 ArduPilot（官方索引 / URL / 本机文件）与 **PX4（GitHub Releases 的版本列表，按 board_id 自动匹配板型）**，两者可互刷 —— 同一套 bootloader，board_id 也同一套。2026-12 在 ArduCopter 4.7.3 与 PX4 1.18.0 上各真机刷写一次。
实现在 [crates/firmware](../crates/firmware)（协议 / APJ / 下载器）+ 
[crates/server/src/firmware_api.rs](../crates/server/src/firmware_api.rs)（REST + 链路编排）。

改这一块之前必须知道的三件事：

1. **刷写会主动断开链路**：串口被独占，不先断开会 `Access denied` / `EBUSY`。
2. **擦除前必须校验 `board_id`**：`CHIP_ERASE` 是整片擦，顺序写死在 `service.rs::flash_inner`。
3. **默认不分片下载**：实测 8 分片在慢链路上可能比单连接慢 3.3×（8 次 TLS 握手）。
   要复现/对比：`cargo run -p firmware --example fetch_probe -- <url> --conc 8 --chunk-kb 256`。

没有硬件时能验证的部分：`cargo test -p firmware`（26 项，含 mock bootloader 的完整
擦→写→CRC→重启端到端）。不能验证的：真机时序、擦写耗时、重启后 COM 号变化。

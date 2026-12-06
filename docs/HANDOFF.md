# 交接说明

> 如果你是接手这个项目的人，**先读这一页**，10 分钟能把它跑起来并知道该改哪里。
> 更详细的内容按需跳转：结论看 [ACCEPTANCE](ACCEPTANCE.md)，过程看 [PROGRESS](PROGRESS.md)，
> 坑看 [PITFALLS](PITFALLS.md)，取舍看 [DECISIONS](DECISIONS.md)。

---

## 1. 十分钟跑起来

```powershell
# 0) 前置：Rust 1.100+ / Node 20+（前端）+ 可选 SITL

# 1) 一条命令确认验证工具都活着（不需要 SITL，约 90 秒）
node scripts/probe-check.mjs
#    期望：5/5 通过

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
| 前端 CPU 真实值 | 🟡 相对值可用 | 真实浏览器（headless 噪声 ±8 点） |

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

1. **拿到 MP 导出文件** → 跑 `compare-mp-params.mjs`，关掉最大的一个未知项（半天）
2. **map 面板性能**：真实浏览器量一次，若 >20% 再优化（离屏缓存那条路已试过，更慢）
3. **Android APK**：换一台能连 Google Maven 的机器打包（代码侧已就绪）
4. 阶段 2 剩余：面板 DSL 的 generator 支持更多实例写法（现有 compass 一个实例）

---

## 7. 这个项目刻意**不做**的事

固件刷写 / bootloader、冷门配置面板、SITL 启动管理、视频流、多机编队。
遇到这些需求用 Mission Planner 兜底——**明确不做比半做更好**。

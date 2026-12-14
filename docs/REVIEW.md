# 审阅意见：PLAN / TASKS / PITFALLS v1.0

> 审阅者：Lead Agent
> 日期：2026-12-06
> 结论：**三份文档的方向可以直接执行**，但有 7 处会导致返工的硬伤、5 处表述性错误、4 个缺失任务。下面按"必须改 / 建议改 / 已按此执行"三档给出。

---

## 0. 一句话结论

架构（前后端分离 + Rust 后端 + Web 前端）**不需要改**；范围裁剪（**当时**不做固件刷写）**判断正确** —— 后续按 D-014 补做，见 ACCEPTANCE §29。
需要改的是：**交叉编译的现实路径**、**帧协议的形态**、**几处会写错代码的协议描述**、**缺回放夹具**。

---

## 1. 必须改（不改会返工或写错）

### 1.1 交叉编译：原计划的第四个目标不可能（现已取消）

PLAN §9 要求 `scripts/cross-build.ps1` "一键出四个目标产物"，但 §3.1 又禁止 Docker。加上第四个目标 **`aarch64-apple-darwin`** 后是不可能三角：

| 目标 | 从 Windows 主机可达的路径 | 备注 |
|---|---|---|
| `x86_64-pc-windows-msvc` | 原生 | ✅ |
| `x86_64-unknown-linux-gnu` | `cargo-zigbuild`（zig 自带 libc） | ✅ 不需要 docker |
| `aarch64-unknown-linux-gnu` | `cargo-zigbuild`，或在 Orin 上原生编译 | ✅ |
| ~~`aarch64-apple-darwin`~~ | **无**（macOS SDK 受 Apple 许可限制） | **已取消，不做 macOS** |

**结论（2026-12-06 更新）**：需求方已确认 **macOS 不在目标平台内**。于是这个矛盾直接消失，不需要"三本地 + 一 CI"的折中：

* `cross-build.ps1` 三个目标全在 Windows 本机可达（x64 用 MSVC，两个 Linux 用 zigbuild）
* CI 矩阵只跑 `windows-latest` + `ubuntu-latest`，另加一个 `linux-arm64` 的交叉编译 job
* 目标平台收敛为 **Windows x64 / Linux x64 / Linux aarch64（Jetson Orin）**

> 已按此执行：CI 与脚本里已无 macOS 相关内容，见 `docs/DECISIONS.md` D-003。

### 1.2 阶段 0 的验收 5「姿态差异 < 0.5°」不可判定

"与 MP 并排对照，姿态角差异 < 0.5°" 缺三个口径：同一时刻、同一消息、同一弧度/角度换算。两个人肉眼盯两个屏幕，这个验收永远无法给出确定结论。

**改法**：改成**对拍脚本**——两边同时录同一段 MAVLink 流（TCP 5771/5770 各一份），按 `time_boot_ms` 对齐,比较 `roll/pitch` 的 **deg 值**，容差 0.5°。MP 侧用 `ConfigRawParams` 之外的 `ATTITUDE` 消息直接抠，不读 MP 的 UI。

### 1.3 帧协议：msgpack map 是错的第一形态

PLAN §3.2 定 `@msgpack/msgpack`，T0-006 写"MessagePack 编码、只推变化字段"。这两条组合起来是最慢的做法：

- msgpack 的 map 每帧都要建 key 字符串表 + 对象分配，30 Hz × N 客户端 = 每秒上千次分配；
- "只推变化字段"如果用 map 表达（`{"roll":0.1}`），前端还要查表 + 分配，PITFALLS F2 说的正是要避免这个。

**改法（已执行）**：帧分两类

1. **数据帧**：定长二进制 —— `[u8 type][u8 slot_count][u16 payload_len] + [u16 field_id, f32 value] * …`，前端解析成写进预分配的 `Float32Array`，零对象分配。
2. **控制帧**：msgpack/JSON —— 订阅、命令、应答、错误。频率 < 1 Hz，随便用什么。

msgpack 保留在**控制面**，不承担 30 Hz 数据面。这是对 PLAN §3.2 的修正，理由记录在 `docs/DECISIONS.md` D-002。

### 1.4 缺"回放/合成源"任务 —— 前端无法离线自测（合成源部分已于 2026-12-14 撤销）

> 合成源已删除，见 `docs/DECISIONS.md` D-016。现在需要遥测的探针由
> `scripts/lib/sitl.mjs` 自动拉 SITL，找不到 SITL 时显式 SKIP。

TASKS 阶段 0 全部依赖 SITL（T0-010 才建）。这意味着 T0-007/008/009 的前端 Agent 在没有 SITL 的机器上**没有任何数据可测**，只能盲写。并发开发时这是最直接的阻塞。

**改法（已执行）**：`gcsd --source replay:data/logs/sample.tlog` 与 `gcsd --source synth`（内置合成姿态源）。合成源不是"SITL 启动管理"（那在禁止清单里），它是**测试夹具**：只发 ATTITUDE/GLOBAL_POSITION_INT/SYS_STATUS/VFR_HUD 几条消息，无飞控语义。新增任务 **T0-013 回放/合成源**。

### 1.5 UDP 端口描述错误

TASKS T0-003 写"UDP 实现（SITL 默认 14550/5760）"。事实是：

- **SITL 默认是 `tcp:5760`**（`sim_vehicle.py` 的 serial0）；
- **14550 是 MAVProxy / QGC 的默认 UDP 输出口**，不是 SITL 的入口。

按原文写代码，会让"连 SITL"这个词在实现里指向错误的传输。**改法**：默认参数 `--source tcp:127.0.0.1:5760`，`udpin:0.0.0.0:14550` 只作为 QGC 兼容项存在。

### 1.6 安全边界完全缺失

阶段 2 之后前端可以**写参数**。但 §2.3 的杀手级特性是"iPad 连笔记本的 WiFi 就能用"，且未定义任何鉴权。等于同网段任何设备打开浏览器就能改飞控参数。

**改法（已执行）**：默认只监听 `127.0.0.1`；必须显式 `--listen 0.0.0.0` 才对局域网开放，且此时强制要求 `--token`（首次启动随机生成并打印），写操作一律要求 token。读操作在 `--listen 0.0.0.0` 下也要求 token（防止旁人围观）。

### 1.7 "7 个空 crate"与目录结构表不一致

T0-001 说 7 个 crate 并列出 7 个（无 `logparse`），§4 目录结构里有 `logparse`。

**改法（已执行）**：建 8 个。空 crate 的编译成本近乎零，留着占位比以后插队改 workspace 便宜。

---

## 2. 表述性错误（会让人写出 bug，但仍可执行）

### 2.1 PITFALLS A1：「v2 的 CRC_EXTRA 参与位置不同」——**错误**

CRC_EXTRA 是一个**按 msgid 查的常量表**，v1/v2 完全相同，算法也相同（`crc = crc_accumulate(byte, crc)` 后与 `crc_extra` 异或）。真正的差别在 **CRC 覆盖的字节范围**：

| | v1 | v2 |
|---|---|---|
| 起始符 | `0xFE` | `0xFD` |
| 被 CRC 的头 | `len, seq, sysid, compid, msgid(1B)` | `len, incompat, compat, seq, sysid, compid, msgid(3B)` |

按原文去"调整 CRC_EXTRA 位置"会直接算错校验和，症状是**所有包被丢弃但日志里看不出原因**。已订正为"**CRC_EXTRA 表相同；CRC 覆盖的头部字节不同**"。

### 2.2 PITFALLS C2：「高德的 y 轴与 OSM 相反」——**误导**

y 翻转是 **TMS（y 向上）vs XYZ（y 向下）** 的差别，与"哪家地图"无关。高德的 `appmaptile` 接口用的是标准 XYZ（y 向下），**不需要翻转**。

按原文写，会在高德地图上得到上下颠倒的世界。已订正为：「**y 翻转取决于瓦片源的 tile scheme（XYZ/TMS），逐 provider 实测并写进 provider 表，不做全局假设**」。

### 2.3 PITFALLS C1：GCJ-02 与投影的顺序没写清

原文说"在渲染层做对应转换"，但没说**先偏移再投影**。正确顺序：

```
WGS84 经纬度 --(GCJ-02 偏移)--> GCJ-02 经纬度 --(Web Mercator)--> 世界像素 --> 瓦片 (z,x,y)
```

顺序错了，偏移量会随缩放级别变化，看上去"越放大越偏"。

### 2.4 PITFALLS B2 缺 `VFR_HUD.groundspeed` 与 `GPS_RAW_INT.vel` 的口径

两者一个是 m/s（地速），一个是 cm/s（三维速度模）。telemetry 聚合时如果混用，会出现"地速从 12 变成 1200"。

### 2.5 PLAN §7.3 假设的计量单位错了

原文"30 Hz × 510 字段"。510 是 MP `CurrentState` 的**字段数**，不是每帧消息数。实际空口速率（SITL 默认流率）：

```
ATTITUDE 50 Hz, VFR_HUD 10 Hz, GPS_RAW_INT 5 Hz, SYS_STATUS 2 Hz, BATTERY_STATUS 1 Hz
```

约 **68 msg/s**，不是 15,300 field/s。真正的瓶颈不是带宽（< 10 KB/s），而是**每帧分配**与**渲染层是否读 TypedArray**。假设应改述为"**68 msg/s、去重后约 30 个可变字段 @ 50 Hz，不得产生每帧堆分配**"。

---

## 3. 缺少的任务（建议加入 TASKS）

| 新任务 | 理由 |
|---|---|
| **T0-013 回放 + 合成源** | 见 1.4，前端离线自测的唯一出路（已实现；合成源部分已于 2026-12-14 删除） |
| **T0-014 帧协议契约单点维护** | `proto/frames.md` 是前后端唯一契约，任何人可改 = 必然漂移。规定只有 Lead 能改，改必带版本号 |
| **T0-015 provider 坐标系实测表** | 见 2.2/2.3，必须"实测一行写一行"，不允许凭印象填 |
| **T0-016 高 DPI / 移动端渲染基线** | iPad 是 §2.3 的核心卖点，必须有可量化的 fps 基线，否则 T0-V2 无法判定 |

---

## 4. 已确认无误、可以放心实现的部分

- MAVLink 必须 v1+v2 双栈、心跳 1 Hz、参数逐条请求应答、DataFlash 原样兼容 —— **全部正确**，且都是实测踩过的坑。
- 航点 `int32` 度×1e7、向零截断 —— **正确**。
- 各种高度/电压单位表 —— **正确**（`VFR_HUD.alt` 米、`GLOBAL_POSITION_INT.alt` 毫米、`SYS_STATUS.voltage_battery` 毫伏、`GPS_RAW_INT.cog` 厘度）。
- 用显示名做逻辑判断的反例（`FindIndex(x => x.Name == "BingHybridMap")`）—— **正确**，是新项目最容易复发的坑。
- 面板必须走声明式 DSL（T2-P）—— **判断正确**，这是 MP 体积失控的真正根因。
- "验收带宽是瓶颈，不是 agent 数量" —— **正确**，且是这份计划里最有价值的一句。

---

## 5. 补一条 PITFALLS 没写的、最阴的坑

**MAVLink v2 的 payload 尾部零截断（trailing-zero truncation）**：发送端会把 payload 末尾的 `0x00` 去掉，`len` 字段是**实际长度**，不是消息定义长度。解析时必须按 `msgid` 查到的**固定长度补零**，否则：

- 定长 `struct` 拷贝会读越界（panic 或读到邻帧数据）；
- 某些字段看起来"随机值"，且**只在特定消息上出现**（恰好尾部有零的那些），极难定位。

`mavlink` crate 内部处理了这件事，但**自己写 v1/v2 帧解析或做 zero-copy 时必踩**。已写入 `docs/PITFALLS.md` 的 A5。

---

## 6. 审阅后的执行结论

按"必须改"的 7 条落地，其余照原计划推进。第一阶段（阶段 0 的 T0-001/002/003/005/006/007/013）本轮已实现，见 `docs/PROGRESS.md`。
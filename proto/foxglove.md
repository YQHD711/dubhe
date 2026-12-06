# Foxglove 契约 v1（第二前端）

> **只有 Lead 能改这个文件。** 任何改动必须升版本号，并同步 `crates/recorder/src/payload.rs`（序列化）与 `crates/recorder/src/lib.rs` 的 `TOPIC_*` / `*_ENCODING` 常量。
> 方案与协议依据见 `docs/FOXGLOVE.md`；字段唯一来源见 `proto/frames.md` §3；决策依据见 `docs/DECISIONS.md` D-001。
>
> **本版状态：已与 `crates/recorder` 的实现核对（2026-12-06）。** 下文所有结构均取自可运行代码，不是设计意图。

本文档只定义**契约**：topic、消息结构、时间戳语义、变更规则。不含实现与选型。

---

## 0. 定位：两条通道并存

| | `/ws`（主前端） | Foxglove（本契约） |
|---|---|---|
| 契约文件 | `proto/frames.md` | **本文件** |
| 传输 | axum `/ws`，端口 8080 | SDK `WebSocketServer`，独立端口（部署默认 8765，可配） |
| 编码 | 定长二进制（magic `0x4E`） | JSON（UTF-8） |
| 频率 | 20–50 Hz，只推脏字段 | 独立采样（见 §5.3） |
| 消费者 | 自研 Web 前端 | Foxglove Studio |
| 实现 | `crates/server` | `crates/recorder` |

**两条通道不互相替代，也不共享编码。** 本契约的内容**不进入** `/ws` 的帧布局，反之亦然。

| 共同点 | 说明 |
|---|---|
| 字段字典 | **唯一来源** `telemetry::FIELDS`，即 `proto/frames.md` §3 的 60 个 `field_id / name / unit` |
| 字段名 | 本契约的 JSON key **逐字等于** `proto/frames.md` §3 的 `name` 列（`payload.rs` 直接读 `def(id).name`，不重新定义） |

---

## 1. Channel 定义

| topic | message encoding | schema encoding | schemaName | 用途 |
|---|---|---|---|---|
| `/gcs/telemetry` | `json` | **空（实测）** | **空（实测）** | 遥测数值字段 |
| `/gcs/status` | `json` | **空（实测）** | **空（实测）** | 链路状态变化 |

> **实测修正**：`LazyRawChannel` 不挂 schema，advertise 里 `schema` 为空字符串、`schemaName` 为 `undefined`
> （2026-12-06 用 `scripts/foxglove-probe.mjs` 在 SDK 0.32.1 上验证）。
> 设计意图曾是 `jsonschema`；要落地它必须改用带 schema 的通道构造方式。当前状态：**无 schema**。

常量出处（`crates/recorder/src/lib.rs`）：

| 常量 | 值 |
|---|---|
| `TOPIC_TELEMETRY` | `"/gcs/telemetry"` |
| `TOPIC_STATUS` | `"/gcs/status"` |
| `MESSAGE_ENCODING` | `"json"` |
| `SCHEMA_ENCODING` | `"jsonschema"` |
| `MCAP_PROFILE` | `"rgcs"`（写进 MCAP Header.profile，用于一眼识别产物） |

| 项 | 约定 |
|---|---|
| 方向 | **仅 server → client**。端点只读，不启用 `clientPublish`/`services`/`parameters`/`assets`/`connectionGraph` |
| payload | 一律 UTF-8 JSON **object**（不是数组） |
| channel id | 由 SDK 分配，**不属契约**。消费方按 topic 选，不得依赖数值 |
| 未在本文档出现的 topic | 一律未定义，客户端应忽略 |
| `/raw/mavlink` | **明确不做**（本轮）。不要在文档或代码里预留 |

### 1.1 Schema 的内容约定

两个 channel 都带 JSON Schema（draft 2020-12），由 `payload.rs` 生成：

| 属性 | `/gcs/telemetry` | `/gcs/status` |
|---|---|---|
| `$schema` | `https://json-schema.org/draft/2020-12/schema` | 同 |
| `title` | `rgcs.Telemetry` | `rgcs.LinkStatus` |
| `additionalProperties` | **`true`** | **`true`** |
| 每个属性 | `{"type":"number","description":"field_id <id>, unit <unit>"}` | 见 §3 |
| `required` | 无 | `["link","endpoint"]` |

**`additionalProperties: true` 是契约的一部分**：它保证将来加字段时旧 Schema 仍能读数据，Foxglove 不会因为 schema 没列出新字段就丢弃。改它为 `false` 属于破坏性变更。

`description` 里带 `field_id` 与 `unit`：Studio 的 Plot 面板会显示它，这是「单位不出门」的落地方式。

---

## 2. `/gcs/telemetry`

### 2.1 结构

```json
{"roll":0.0412,"pitch":-0.0187,"yaw":1.5708,"battery_voltage":12.42,"gps_sats":14}
```

| 项 | 约定 |
|---|---|
| 顶层 | JSON object |
| key | `proto/frames.md` §3 的 `name`（见 §2.2） |
| value | JSON number（f32 值，IEEE754 double 无损表示）；**非有限值写 `null`**（§2.3） |
| **无元数据键** | payload 内**不含**时间戳、序号、版本号。时间戳只走传输帧头（§4） |
| 空对象 | 合法（`{}`）。表示「本帧没有可用字段」，消费方不得报错 |

> **禁止**：在 payload 内添加 `t_ns`/`ts`/`time`/`seq` 等元数据键。理由：时间戳在帧头里已是精确的 `uint64`；若在 JSON 里再放一个 **number**，会因 JS `Number` 上限 `2^53`（9.007e15）远小于纳秒时间戳（≈1.77e18）而静默丢精度。要加也只能是十进制字符串——但正确的做法是不加。

### 2.2 字段表（60 项，key 全部来自 `frames.md` `name` 列）

> 单位列原样复制，**单位是契约的一部分**。实际发送哪些 key 取决于该帧的 valid 位（§2.4）。

| id | JSON key | 单位 | 备注 |
|---|---|---|---|
| 1 | `roll` | rad | |
| 2 | `pitch` | rad | |
| 3 | `yaw` | rad | |
| 4 | `rollspeed` | rad/s | |
| 5 | `pitchspeed` | rad/s | |
| 6 | `yawspeed` | rad/s | |
| 7 | `lat` | deg | |
| 8 | `lon` | deg | |
| 9 | `alt_msl` | m | |
| 10 | `alt_rel` | m | |
| 11 | `vx` | m/s | |
| 12 | `vy` | m/s | |
| 13 | `vz` | m/s | |
| 14 | `hdg` | deg | |
| 15 | `groundspeed` | m/s | 与 `gps_vel` 口径不同，勿混用 |
| 16 | `airspeed` | m/s | |
| 17 | `throttle` | % | |
| 18 | `climb` | m/s | |
| 19 | `heading` | deg | |
| 20 | `alt_vfr` | m | |
| 21 | `battery_voltage` | V | |
| 22 | `battery_current` | A | -1 = 未知 |
| 23 | `battery_remaining` | % | -1 = 未知 |
| 24 | `load` | % | |
| 25 | `voltage_2` | V | ext |
| 26 | `current_2` | A | ext |
| 27 | `gps_fix` | - | enum 值 |
| 28 | `gps_sats` | - | |
| 29 | `gps_eph` | m | |
| 30 | `gps_epv` | m | |
| 31 | `gps_lat` | deg | |
| 32 | `gps_lon` | deg | |
| 33 | `gps_alt` | m | |
| 34 | `gps_vel` | m/s | 三维速度模，与 `groundspeed` 口径不同 |
| 35 | `gps_cog` | deg | |
| 36 | `armed` | 0/1 | |
| 37 | `custom_mode` | - | ArduPilot 模式编号 |
| 38 | `system_status` | - | enum 值 |
| 39 | `autopilot` | - | enum 值 |
| 40 | `heartbeat_age` | s | 本地计算 |
| 41 | `link_quality` | % | 本地计算 |
| 42 | `attitude_age` | s | 本地计算 |
| 43 | — | — | **`mode_name` 是字符串，不在本 topic**（见 §3.2） |
| 44 | `press_abs` | hPa | |
| 45 | `press_alt` | m | barometric 反算 |
| 46 | `temp` | °C | |
| 47 | `ekf_vel_ratio` | - | **占位**（`TODO(unknown-spec)`，§2.5） |
| 48 | `ekf_pos_horiz` | m | **占位** |
| 49 | `vibe_x` | m/s² | |
| 50 | `vibe_y` | m/s² | |
| 51 | `vibe_z` | m/s² | |
| 52 | `rc_rssi` | % | |
| 53 | `home_dist` | m | 本地计算 |
| 54 | `home_alt` | m | |
| 55 | `wp_dist` | m | |
| 56 | `wp_index` | - | |
| 57 | `sats_visible` | - | 历史别名，值同 `gps_sats`；仍发送以保持与 `frames.md` 一一对应 |
| 58 | `ekf_flags` | bitmask | |
| 59 | `power_status` | bitmask | |
| 60 | `clocksync_offset` | s | **占位** |

### 2.3 数值与缺字段规则

| 规则 | 约定 | 依据 |
|---|---|---|
| **NaN / ±Infinity** | 写 **`null`**（JSON 无 NaN 字面量）。不写 `0`——编造零比 null 更不诚实 | `payload.rs` `push_f32` |
| **缺 key** | 表示「本帧该字段无效/未收到」，**不是 0** | §2.4 |
| **null** | 表示「字段存在但值非有限」 | 同上 |
| 未知 key | 接收方**忽略**，不得报错（向前兼容） | `additionalProperties: true` |
| 数值格式 | 最短可回读表示（`write!("{v}")`），不保证固定小数位 | `payload.rs` 注释 |
| 字段顺序 | 不保证（按 `telemetry::FIELDS` 表序 + 传入顺序）；JSON 对象无序，**不得做字节级相等比较** | — |
| 不在 `FIELDS` 表的 id | 序列化时**直接丢弃**（不写 key） | `telemetry_json` |

### 2.4 发送哪些 key：全量 vs 增量（**实现有两条入口，必须选对**）

`crates/recorder` 提供两个语义不同的写入口：

| 入口 | 内容 | 适用 |
|---|---|---|
| `record_aggregator(t, &agg)` | **全量有效字段**：遍历 `FIELDS`，只写 `all_valid` 位为 1 的字段 | ✅ **Foxglove 通道应该用它** |
| `record_telemetry(t, &[(id,v)])` | 调用方给什么写什么（可能是脏字段子集） | 增量场景；**不建议给 Studio** |

**契约立场**：`/gcs/telemetry` 语义上是**全量镜像**。用增量入口会让「值不变 → 不推 → 曲线断开」，看起来像丢包。若必须用增量入口，消费方应理解为「该帧是一次增量更新」，但本契约**不推荐**这种用法，且实现侧应优先用 `record_aggregator`。

（`record_aggregator` 的注释写「只在低频 ≤10 Hz 采样时用」，因为多一次字段遍历——所以 Foxglove 通道的采样率按 ≤10 Hz 设计，与 `/ws` 的 20–50 Hz 解耦。）

### 2.5 占位字段（明确的不确定项）

`ekf_vel_ratio`(47) / `ekf_pos_horiz`(48) / `clocksync_offset`(60) 在 `proto/frames.md` §3 标注为 `TODO(unknown-spec)`。

| 约定 | 说明 |
|---|---|
| 未实现时**不发送** | 按 §2.3「缺 key = 无值」。它们不在 valid 位里，自然不写 |
| 不得臆造 | 不得为「让曲线好看」填猜测值 |
| 消费方义务 | 必须能容忍三者**长期缺失** |

---

## 3. `/gcs/status`

### 3.1 结构（与实现一致）

```json
{"link":"connected","endpoint":"tcp:127.0.0.1:5760","mavlink_version":2}
```

| key | 类型 | 必需 | 说明 | 来源 |
|---|---|---|---|---|
| `link` | string | ✅ | `"connected"` / `"disconnected"` / `"reconnecting"`（实现默认 `"unknown"` 兜底） | `proto/frames.md` §2.1 `status` |
| `endpoint` | string | ✅ | 例如 `tcp:127.0.0.1:5760`；可能为空串 | 同上 |
| `mavlink_version` | number | ❌ | `1` / `2`（跟随最近收到的帧版本，D-002） | 同上 |

字段名**逐字取自** `proto/frames.md` §2.1 的 `status` 控制帧。实现通过 `record_control()` 直接吃服务端那条 JSON，只取 `type == "status"` 的帧（其他控制帧原样忽略、返回 `true`）。

### 3.2 `mode_name`（id 43）：**当前未实现，预留**

`proto/frames.md` §3 规定 id 43 `mode_name` 因是字符串而不进 f32 帧、改走控制帧。本契约据此把它安排在 `/gcs/status`：

| 项 | 约定 |
|---|---|
| key | `mode_name`（与 `frames.md` `name` 列一致，**不新造名字**） |
| 类型 | string（如 `"STABILIZE"`），可选 |
| 现状 | ⚠️ **`payload::status_json` 尚未发送它**（当前只有 3 个字段） |
| 加它时 | 只需在 `status_json` 增加一个可选参数并更新 §1.1 的 schema；不构成破坏性变更（`additionalProperties: true`） |

**这不是遗漏而是记录**：契约先写明归属（否则 `frames.md` 的 60 个字段在 Foxglove 侧只落地 59 个，没人知道第 60 个去哪了），实现补齐时按本节处理。

### 3.3 发送时机

| 时机 | 说明 |
|---|---|
| 链路状态变化时 | 立即发一帧（`record_control` 转发） |
| 采样周期内无变化 | 不强制重发（现状） |

---

## 4. 时间戳语义

### 4.1 定义

| 项 | 约定 |
|---|---|
| 位置 | **只在传输帧头**（MCAP 的 `log_time` / WebSocket 帧的 `uint64`），**不在 payload 内** |
| 单位 | **纳秒** |
| 纪元 | **UTC Unix epoch**（1970-01-01T00:00:00Z） |
| 语义 | **消息的产生时间**（采样/解析出该值的时刻），不是发送时刻、不是收包时刻 |
| 来源 | `recorder::now_unix_ns()`，或调用方传入的 `log_time_ns` |
| 单调性 | 同一录制内**不应回退**。`now_unix_ns()` 直接取 `SystemTime`，若系统时钟被回拨会产生倒退；需要强单调时由调用方保证（见 `docs/FOXGLOVE.md` §9.2） |

依据：`ws-spec.md` 行 611（`uint64 log/receive timestamp (nanoseconds)`）；纪元已由 MCAP `log_time` 实测确认为 Unix（`docs/FOXGLOVE.md` §0.2）。

### 4.2 硬规则：JSON 里不放时间戳

| 事实 | 数值 |
|---|---|
| JS `Number` 精确整数上限 | `2^53 - 1` = **9,007,199,254,740,991**（≈9.007e15） |
| 2026 年纳秒时间戳 | ≈ **1.77e18** |
| 后果 | 用 JSON number 表达会**静默丢精度**（末 3–4 位不可靠），`JSON.parse` 不报错 |

所以 payload 内**不放**任何时间戳。若未来某个版本非要放（例如为了脱离帧头自描述），**只允许十进制字符串**，禁止 number。

### 4.3 相对时间（离线 `.bin` 场景）

DataFlash `.bin` 只有 `time_boot_ms`/`TimeUS`，**没有 UTC**（与 PLAN §7.2 同源）：

| 情形 | `log_time` 取值 |
|---|---|
| 有 UTC 基准（`.tlog`、实时） | 真实 UTC Unix 纳秒 |
| **无 UTC 基准**（`.bin`） | **相对时间**：首帧 = 0，后续为相对纳秒偏移 |

无基准时**必须在文件名或旁侧说明标注**「相对时间，起点未知」。**禁止**把 `time_boot_ms` 当 Unix 毫秒写入——Studio 会把整段日志显示成 1970 年，症状像「Studio 坏了」，排查成本极高。

---

## 5. 版本与变更规则

### 5.1 版本承载

| 项 | 约定 |
|---|---|
| 契约版本 | `1` |
| 承载方式 | `schemaName`（`rgcs.Telemetry` / `rgcs.LinkStatus`）；payload 内**没有**版本字段 |
| 破坏性变更 | 换 `schemaName`（如 `rgcs.TelemetryV2`），旧 topic 保留一段时间 |

### 5.2 变更规则（对齐 `proto/frames.md` §5）

| 变更 | 允许 | 做法 |
|---|---|---|
| **新增字段**（`frames.md` 新增 id） | ✅ | 加进 `FIELDS` + schema 自动覆盖；版本 minor+1。旧 Schema 因 `additionalProperties: true` 仍能读 |
| **删除字段** | ❌ | 只能**停止发送**，key 与语义永久保留占位；不得把该名字复用给别的语义 |
| **改单位** | ❌ | 永不。单位是契约的一部分 |
| **改字段语义** | ❌ | 永不。要么新增字段，要么升 major + 换 `schemaName` |
| **改 key 名** | ❌ | 永不。key 与 `frames.md` 的 `name` 绑定，改一个要改两个 |
| **改 message encoding**（json → protobuf 等） | ⚠️ | 视为 major：换 `schemaName`，旧 topic 保留 |
| **改 topic 名** | ⚠️ | 视为 major |
| **在 payload 内加时间戳/序号** | ❌ | 见 §4.2 |
| **`additionalProperties` 改 false** | ❌ | 破坏向前兼容 |

### 5.3 与 `proto/frames.md` 的同步义务

| 事件 | 必须同步 |
|---|---|
| `frames.md` 新增字段 id | 本文件 §2.2 加一行（同 id / 同 name / 同 unit）；`FIELDS` 改则 schema 自动跟上 |
| `frames.md` 改某字段单位 | **禁止**（两边都是契约）；真发生则两文件同时升 major |
| 本文件新增元数据键 | 不得占用 `frames.md` §3 里任何 `name` |

**同步检查点**：`frames.md` §3 的 **60** 行 ↔ 本文件 §2.2 的 **60** 行（其中 id 43 标注为「不在本 topic，见 §3.2」）。

### 5.4 变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| 1 | 2026-12-06 | 首版；已与 `crates/recorder` 实现核对（`payload.rs` / `lib.rs` 常量） |

---

## 6. 完整示例

`/gcs/telemetry`（节选；实际含全部 valid 字段）：

```json
{"roll":0.0412,"pitch":-0.0187,"yaw":1.5708,
 "lat":39.9068,"lon":116.3975,"alt_msl":512.34,"alt_rel":12.34,
 "battery_voltage":12.42,"battery_remaining":87,
 "gps_fix":3,"gps_sats":14,"armed":0,"custom_mode":2,
 "heartbeat_age":0.12,"link_quality":97.5}
```

`/gcs/status`：

```json
{"link":"connected","endpoint":"tcp:127.0.0.1:5760","mavlink_version":2}
```

注意示例里 `ekf_vel_ratio`/`ekf_pos_horiz`/`clocksync_offset` **缺席**（§2.5 的占位行为），`mode_name` 也**缺席**（§3.2 尚未实现）。

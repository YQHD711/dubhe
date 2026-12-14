# 接入 Foxglove：方案、协议依据与落地现状

> 版本：v4.0（2026-12-06，据「recorder crate 已落地」重写）
> 状态：**已落地并可启用**（`crates/recorder` + gcsd 接线，拓展版 `domain-recorder`）：`--record <path.mcap>` 录制、`--foxglove-listen <addr>` 提供只读实时 WebSocket。
> 当前接入范围（2026-12-15 核对）：2 个通道 —— `/gcs/telemetry`（10 Hz 全量有效字段快照，60 个遥测字段，JSON Schema `rgcs.Telemetry`）与 `/gcs/status`（链路状态变化：link / endpoint / mavlink_version，Schema `rgcs.LinkStatus`）；参数、任务、原始 MAVLink、事件消息等尚未接入。
> 协议权威来源：`G:\RGCS\.tmp\ws-spec.md`（Foxglove WebSocket protocol v1，677 行）
> 配套契约：`proto/foxglove.md`
>
> 方向说明：本文件讲的是 RGCS **向外**提供 Foxglove 端点 / MCAP 的选择性互通；**向内**在拓展版内置消费 ROS 2（作为 Foxglove Bridge 客户端、Topic/Raw/曲线都在 RGCS 里）见 `proto/ros.md`，那条路径不依赖外部 Foxglove Studio。

**版本演变**

| | v1.0 | v2.0 | v3.0 | **v4.0（本版）** |
|---|---|---|---|---|
| 路线 A | 手写/第三方 mcap | 官方 `McapWriter` | 实测通过 | **已实现**（`crates/recorder`） |
| 路线 B | 手写协议 | 官方 `WebSocketServer` | 实测通过 | **已实现** |
| 关系 | 两套 | 两套接线 | 一次接线双 sink（推断） | **一次接线双 sink（已实现并测试）** |
| 契约状态 | 草案 | 草案 | 与实现未核对 | **已逐行核对 `payload.rs`** |

---

## 0. 七个事实（前六个是已核实/已实测，第七个是当前缺口）

### 0.1 spec 自己声明「已过时，别手写」（原文，行 1–5）

> This specification is outdated. We do not recommend implementing your own websocket server for
> Foxglove, as the protocol will continue to evolve. The libraries in this repository are
> deprecated and no longer maintained. Please migrate to the [Foxglove
> SDK](https://github.com/foxglove/foxglove-sdk).

**手写 `foxglove.websocket.v1` 标注为「不推荐」**（理由见 §3.2）。规范继续作为**语义参考与验收清单**（§6），不作为实现依据。

### 0.2 【已实现】一条依赖同时覆盖两条路线

```toml
foxglove = { version = "0.32.1", default-features = false, features = ["websocket"] }
```

已在 workspace `Cargo.toml` 落地（`crates/recorder` 使用）。Lead 的本机实验（rustc 1.100）确认：`McapWriter` 写出的文件被 python `mcap` 回读校验通过（`channels {1: 20}`、`message_count 20`、encoding `json`、`log_time` 为纳秒 Unix）。

### 0.3 【已实现】两路输出来自同一个 `Context`

`crates/recorder/src/lib.rs` 的实际结构：

| 步骤 | 实现 |
|---|---|
| 建上下文 | `let ctx = Context::new();`（每个 recorder 一个独立 Context，多实例互不串扰） |
| 挂归档 sink | `McapWriter::with_options(opts)` → `McapWriterHandle<BufWriter<File>>` |
| 注册通道 | `ChannelBuilder::new(topic).message_encoding("json").schema(Some(Schema::new(name,"jsonschema",json))).context(&ctx).build_raw()` → `Arc<RawChannel>` |
| 挂实时 sink（可选） | `self.ctx.websocket_server().name("rgcs").bind(host, port).start().await` → 返回 `server.port()` |
| 写数据 | 同一个 `RawChannel::log()` 一次，两个 sink 各取一份 |

> 注意：Lead 的探针用了更简单的 `LazyRawChannel::new(topic, "json")`；**正式实现走 `ChannelBuilder` + `RawChannel` + `Schema`**，因为要带 jsonschema。两者都能用，选型见 §8。

### 0.4 【已实测】`RawChannel::log` 是同步阻塞的

实现文件头写得很清楚：

> `RawChannel::log_with_meta()` 是**同步阻塞**的：它拿 McapSink 的锁，直接往 `BufWriter<File>` 里写。每帧 20 Hz 的推送循环如果直接调它，磁盘一慢就把实时链路拖死（PITFALLS F2：热路径禁止阻塞）。

实际解法（已实现）：

```text
采样方(tokio 任务) --push--> [有界环形队列 4096，满则丢最旧] --pop_blocking--> [专属写盘线程 "mcap-writer"] -> RawChannel::log
```

`QUEUE_CAPACITY = 4096`（约 700 B/帧 ≈ 2.8 MB 上界）；丢帧计入 `RecorderStats::dropped`，语义与 server 的慢客户端 `Lagged` 一致。

**这是本方案唯一必须自己写的一层**，而且已经写完了。

### 0.5 【已实测】`finish` 是必需的

`McapWriterHandle::finish` 负责写 footer/summary；**少了它文件是坏的（Foxglove 打不开）**。`Recorder::finish()` → 停采样 → 排空队列 → finish MCAP → sync，必须调用。

### 0.6 【已实测】时间戳纪元是 Unix 纳秒

MCAP `log_time` 回读确认为纳秒 Unix。payload 内**不含**时间戳（正确设计，见契约 §4.2）。

### 0.7 【缺口】gcsd 还没接线

| 已具备 | 尚缺 |
|---|---|
| `crates/recorder`：结构、通道、双 sink、环形队列、finish、roundtrip 测试（用 `mcap 0.26` 做 dev-dependency 真回读） | ① `gcsd` 里没有任何 `record_*` 调用（未接采样循环）；② CLI 无 `--mcap-out` / `--foxglove-listen`；③ 未决定采样率；④ `mode_name`（id 43）未发送；⑤ `.bin` 离线导出路径未接 |

**本文档的价值一半是协议依据，一半是把上面这张"缺口表"变成可执行的任务（§11）。**

---

## 1. 核心结论：一次接线，双路输出（已实现）

### 1.1 架构

```
                    ┌─────────────────────────────────────────────┐
   磁盘日志 ──解析──> │  telemetry::Aggregator / (id, f32) 序列       │
   (.bin/.tlog)      │              ↓                              │
                    │  payload::telemetry_json()  → JSON bytes     │
   实时 Hub ────────> │              ↓                              │
   (唯一真相)          │  Arc<RawChannel>("/gcs/telemetry","json")   │
                    │        .log(log_time_ns, bytes)             │
                    └───────────────┬─────────────────────────────┘
                                    │ 同一个 Context 分发
                    ┌───────────────┴───────────────┐
                    ↓                               ↓
        WebSocketServer (host:port)          McapWriter (xxx.mcap)
                    ↓                               ↓
        Foxglove Studio 实时查看            Studio 打开做离线回放
```

| 要点 | 说明 |
|---|---|
| 序列化只有一份 | `payload::telemetry_json(&[(u16,f32)])`（`crates/recorder/src/payload.rs`） |
| sink 由启动参数组合 | 只录不实时 / 只实时不录 / 边录边看，见 §1.2 |
| 时间戳只有一份口径 | Unix 纳秒，`recorder::now_unix_ns()` 或调用方传入 |
| 字段字典唯一 | `telemetry::FIELDS`（`proto/frames.md` §3）——A 与 B 看到同一条曲线的保证 |

### 1.2 三种运行形态（CLI 待实现，此处是建议形态）

| 形态 | 命令行 | 数据源 | 产出 |
|---|---|---|---|
| 实时 + 边看边录 | `gcsd --source tcp:... --mcap-out run.mcap --foxglove-listen 127.0.0.1:8765` | 实时 Hub | `.mcap` + 8765 端点 |
| 纯离线导出 | `gcsd --export-mcap data/logs/x.bin -o x.mcap` | 磁盘日志解析器 | 只有 `.mcap` |
| 只实时不录 | `gcsd --source ... --foxglove-listen 127.0.0.1:8765` | 实时 Hub | 只有端点 |

**默认全部关闭。** 两个开关都不给时 recorder 不创建（`RecorderConfig::live_only()` 之外不建 MCAP 文件），端口与文件都不产生——「零成本接入」的保证（验收项见 §11.2 T0-019 第 ⑥ 条）。

### 1.3 端口对照（使用者最容易混的一点）

| 端口 | 提供者 | 谁连它 | 用途 | 默认 |
|---|---|---|---|---|
| **8080** | 我们的 axum（`crates/server`） | 浏览器打开 `http://<host>:8080` | **自研 Web 前端**（HUD/地图/参数/任务），定长二进制 `/ws` | 现有默认 |
| **8765** | SDK 的 `WebSocketServer` | Foxglove Studio →「Open connection → Foxglove WebSocket」 | **Studio 第二前端**（曲线/3D/回放），JSON | 新增，默认关闭 |

记忆规则（建议同时写进 `--help` 与启动日志）：

> **8080 = 我们的网页（浏览器打开）。8765 = 给 Foxglove 的（Studio 里填）。**
> 浏览器打开 8765 是空白/握手失败——它不是网页服务器。Studio 里填 8080 是协议不符。

| 常见误用 | 现象 | 正确做法 |
|---|---|---|
| 浏览器开 `http://127.0.0.1:8765` | 空白/无法连接 | 8765 只在 Studio 里填 |
| Studio 里填 `ws://127.0.0.1:8080` | 连上但协议不符，无数据 | Studio 填 8765 |
| Studio 里填 `http://...` | 协议前缀错 | 用 `ws://` |

建议启动日志打一行：
`Foxglove 端点在 ws://127.0.0.1:8765（在 Foxglove Studio 里填这个；浏览器请开 http://127.0.0.1:8080）`

---

## 2. 两条路线解决的是完全不同的问题

| 维度 | 路线 A：MCAP 归档（离线） | 路线 B：实时端点（在线） |
|---|---|---|
| 一句话 | 录成文件，Studio 打开看 | 起 `WebSocketServer`，Studio 当第二前端 |
| 数据源 | 磁盘日志（`.bin`/`.tlog`）或实时 Hub | 实时 Hub |
| 谁发起 | 无连接（文件） | Foxglove 作为客户端连我们 |
| 替换掉什么 | **PLAN 阶段 4 的自研曲线 UI 与地图回放** | 什么都不替换，纯增量 |
| 时间轴 | 实时快照（纳秒 Unix）或日志相对时间（§10.5） | 纳秒 Unix |
| SDK 参与 | `McapWriter` | `WebSocketServer` |
| 共用部分 | **同一个 Context + 同一个 `RawChannel` + 同一份序列化**（§1.1） | 同左 |
| 实现状态 | ✅ 底座完成 | ✅ 底座完成 |

**为什么 A 优先验收**：A 只在文件上工作，碰不到实时链路；产出（看曲线、能回放）正好是 PLAN 阶段 4 要花 1–2 个月自研的东西。**一份 recorder 换掉一整个阶段的自研 UI，是本方案最大收益点。**

**为什么 B 几乎免费**：由于共用一个 Context，B 只是多一次 `.start()` 调用。

---

## 3. 实现方式选型：官方 SDK vs 手写

### 3.1 对比表（Lead 要求）

| 维度 | **方案 S：官方 `foxglove` SDK**（已采用并落地） | **方案 H：手写 `foxglove.websocket.v1`**（备选，目前无必要） |
|---|---|---|
| 实测/实现状态 | ✅ 编译运行 + 文件回读校验 + crate 已落地 | 未尝试，仅兜底预案 |
| 依赖体积 | 一个 crate（`default-features=false, features=["websocket"]`）；量化增量未测 → `TODO-SDK-4` | 零新依赖 |
| 与现有栈一致性 | 新增一个第三方 crate，PLAN §3.1 选型表未覆盖 → **需 Lead 批准**（已在 workspace 落地，需补 ADR） | 完全贴合 axum/tokio |
| 维护成本 | **低**。协议演进、握手、订阅状态机、schema 落盘、chunk 划分、footer 全由上游 | **高**。行 1–5 明确协议会继续演进，且库已弃用、不再维护 |
| feature 覆盖 | 两路线全包；`Schema::new(name,"jsonschema",json)` 允许任意 JSON schema | 需自己实现 §6 全部内容 + channel→subId 映射 + mcap 编码 |
| 未来兼容性 | 跟随 SDK 升级；Studio 新特性由 SDK 打通 | 停在 v1；Studio 若升 v2 语义要独自应对 |
| 已知风险 | ① `log()` 同步阻塞（**已用环形队列解决**）；② WebSocketServer 自身对慢订阅者的策略未测（`TODO-SDK-5`）；③ 体积未量化 | ①②不存在，但把自己钉在一份官方弃用的规范上 |
| 结论 | **采用** | **仅当 SDK 出现无法绕过的缺陷时启用**；目前没有必要 |

### 3.2 为什么「手写」不推荐，且目前没有必要

1. **原文劝退**（行 2–3：「We do not recommend implementing your own websocket server」）——规范维护者的明确立场。
2. **弃用即无修复**（行 3–4：库 deprecated，「no longer maintained」）。手写的每行协议代码都是永久负债。
3. **已实现证明毫无必要**（§0.3）。手写能省下的只有一个依赖，代价是 §6 全部内容 + mcap 编码自己实现并长期维护。

> **"目前没有必要"的精确含义**：不是"永远不做"，而是「在 SDK 0.32.x 的 `websocket` 能力边界内，手写带来的每一点收益都低于它的成本」。**重估触发条件**（写下来免得以后凭感觉翻案）：
>
> | 触发条件 | 若成立 |
> |---|---|
> | SDK 无法表达我们需要的数据形态 | 目前不成立：`jsonschema` + 任意 JSON 已跑通 |
> | SDK 停止维护，或引入与我们冲突的许可证/依赖 | 此时才把手写提上流程 |
> | `TODO-SDK-5` 证明 SDK 的慢订阅者处理会拖死实时链路，且无法绕过 | 重估。更可能的解法是降采样频率而非手写 |

### 3.3 手写方案仍然保留的部分

| 保留项 | 用途 |
|---|---|
| §6 的协议事实表（子协议名、ServerInfo、advertise、二进制布局、opcode） | ① 抓包核对 SDK 实际行为；② Studio 连不上时判断是「我们的数据」还是「SDK/协议」问题；③ 手写兜底时的规格 |
| 「subscription id ≠ channel id」（§6.5） | 排查「能连上但不出曲线」的第一怀疑对象 |
| 行 151 的四元组不变式 | 决定 channel/schemaName 版本策略（§8.4） |

---

## 4. 路线 A：MCAP 归档（已实现）

### 4.1 目标

把解析后的遥测写进 `.mcap`，拖进 Studio 直接得到曲线、3D、时间轴回放。**不写一行前端渲染代码。**

### 4.2 边界（必须写清，否则会被当成「阶段 4 完成了」）

| 项 | 结论 |
|---|---|
| 替换 T4-003（uPlot 曲线） | ✅ 可以 |
| 替换 T4-004（地图回放） | ✅ 可以（Studio 的 3D/地图面板接管） |
| 替换 T4-001（`.bin` 解析器） | ❌ **绝对不行**。Foxglove 与 SDK **都不懂 ArduPilot DataFlash**；`.bin` 必须先由我们解析成规范化字段 |
| 替换 T4-002（`.tlog` 解析） | ❌ 同上 |
| 参数/任务编辑 | ❌ 范围外 |

**一句话：砍掉的是「渲染」，不是「解析」。** 这条必须进 TASKS 注释，否则下一个 Agent 会以为整个阶段 4 都不用做了。

### 4.3 已实现的能力清单

| 能力 | 实现 |
|---|---|
| 建文件 | `McapWriter::with_options` + `McapWriteOptions`（profile=`rgcs`） |
| 写元数据 | `mcap.write_metadata("rgcs", md)`，含 `channels: "/gcs/telemetry(json), /gcs/status(json)"` + `source`/`git_version`（可选） |
| 写通道 | 两个 `RawChannel`，带 jsonschema |
| 写数据 | `record_telemetry` / `record_aggregator` / `record_status` / `record_control` → 环形队列 |
| 正确收尾 | `finish()`：停采样 → 排空 → footer/summary → sync（**必需**） |
| 统计 | `RecorderStats`（written / telemetry_messages / status_messages / dropped …） |
| 验证 | `tests/roundtrip.rs` 用 `mcap 0.26` 真回读（外部读者视角，不是 SDK 自说自话） |

### 4.4 明确不做

| 项 | 说明 |
|---|---|
| `/raw/mavlink` 原始帧通道 | 本轮**不做**（实现注释已写明「等真需要时再加，避免体积失控」） |
| 手写 mcap 编码器 | 永不。格式细节留在依赖里 |
| 压缩/chunk 策略调优 | 交给 `McapWriteOptions`，不在本轮 |

---

## 5. 路线 B：实时端点（已实现）

### 5.1 实现形态

```rust
// crates/recorder/src/lib.rs —— 已实现
pub async fn start_websocket(&self, host: &str, port: u16) -> Result<u16, RecorderError> {
    let server = self.ctx.websocket_server().name("rgcs").bind(host, port).start().await?;
    let actual = server.port();   // 端口可传 0 让系统分配，返回实际值
    *self.ws.lock()... = Some(server);
    Ok(actual)
}
```

| 事实 | 含义 |
|---|---|
| 用 `self.ctx`（与 MCAP 同一个 Context） | ✅ **这就是"一次接线双路输出"的机制**：通道注册在 Context 上，两个 sink 都能看到 |
| `.bind(host, port)` | **独立监听端口**，不是挂 axum 路由（已确认） |
| `.name("rgcs")` | 对应 spec 行 74 的 `serverInfo.name` |
| `server.port()` | 支持传 `port=0` 由系统分配并回报实际端口（测试友好） |
| capabilities | 我们**不启用** `clientPublish`/`services`/`parameters`，端点天然只读 |

## 6. 协议事实：SDK 内部按此实现，我们保留用于校验与兜底

**全部抄自 `ws-spec.md` 原文，逐条给行号。** 走 SDK 时这些不是实现任务，而是**验收清单**——抓包或日志对不上就说明接错了。

> ### ⚠ 实测修正（2026-12-06，跑在 SDK 0.32.1 上）
>
> 下面这些是**实测数字**，与旧 `ws-spec.md` 不一致的地方以实测为准：
>
> | 项 | ws-spec.md 说 | **SDK 0.32.1 实测** |
> |---|---|---|
> | 子协议名 | `foxglove.websocket.v1` | **`foxglove.sdk.v1` / `foxglove.sdk.v1.1`**（`src/websocket/handshake.rs:6-7`），客户端发两个时服务端选 `.v1.1` |
> | 说错子协议 | 未说明 | 服务端回 **`HTTP 400 Missing expected sec-websocket-protocol header`**，不是静默断开 |
> | `serverInfo.capabilities` | 可选能力数组 | `[]`（空——我们是只读端点，不开 clientPublish/services/parameters） |
> | advertise 的 `schema` | 字符串 | **空**（WS 端点：`schemaLen=0`、`schemaName=undefined`） |
> | MCAP 里的 schema | — | **有**：`rgcs.Telemetry` / `rgcs.LinkStatus`，`encoding=jsonschema`（`cargo run -p gcsd --example mcap_info -- data/sitl-8s.mcap --json` 实测） |
> | 数据频率 | 协议不规定 | `/gcs/telemetry` 实测 **10 Hz**（与 `--record` 采样率一致） |
>
> 用 `scripts/foxglove-probe.mjs` 可复现：
> ```text
> [ok] open, subprotocol = foxglove.sdk.v1.1
> [ok] serverInfo: {"name":"rgcs","capabilities":[],"sessionId":"1796541420532"}
> [ok] advertise channel id=2 topic=/gcs/status encoding=json schemaLen=0
> [ok] advertise channel id=1 topic=/gcs/telemetry encoding=json schemaLen=0
> messageData received: 40 {"2":40}
> RESULT: PASS
> ```
>
> **这意味着三件事**：
> 1. 想手写兼容端，必须用 SDK 的子协议名，不是 spec 里的那个；
> 2. **两条 sink 的 schema 行为不一致**：MCAP 文件里 schema 齐全（`rgcs.Telemetry` + jsonschema），
>    但 WS 的 `advertise` 里 schema 是空的。也就是说——**归档能被 Schema 面板看懂，实时流不能**。
> 3. 要让实时流也带 schema，得改用带 schema 的通道构造方式（`Channel::new` + `Encode` 派生，
>    或显式给 jsonschema 字符串），而不是 `LazyRawChannel`。
>    这是当前的真实缺口，不是笔误。

### 6.1 握手与子协议

| 项 | 原文 | 内容 |
|---|---|---|
| 子协议名 | 行 13 | `foxglove.websocket.v1` |
| 谁发起 | 行 13 | 客户端握手时列出支持的子协议 |
| 服务端义务 | 行 13 | 「**must select a subprotocol with which it is compatible for the connection to continue**」 |
| 客户端示例 | 行 15–18 | `new WebSocket("ws://...", ["foxglove.websocket.v1"])` |
| 消息形态 | 行 20–24 | 文本帧 = JSON（必有 `op`）；二进制帧 = 1 字节 opcode + 余下 |

### 6.2 ServerInfo（连接后第一条消息）

| 项 | 原文 | 内容 |
|---|---|---|
| 时机 | 行 26、69 | 连接建立后**必须**发；「always sent to new clients upon connection」 |
| 必须含 | 行 26 | 能力列表 `capabilities` |

字段表（行 73–85）：

| 字段 | 类型 | 必需 | 说明 |
|---|---|---|---|
| `op` | string | ✅ | 固定 `"serverInfo"` |
| `name` | string | ✅ | 自由文本；SDK 的 `.name()` 填这里 |
| `capabilities` | string[] | ✅ | 见下表 |
| `supportedEncodings` | string[] | 条件 | **仅当支持 clientPublish 或 services 时才需设** |
| `metadata` | map | ❌ | 可选键值对 |
| `sessionId` | string | ❌ | 可选；让客户端分辨「重连」还是「连到新实例」 |

`capabilities` 的 7 个合法值（行 76–82）：

| 值 | 我们要不要 |
|---|---|
| `clientPublish` | ❌ |
| `parameters` | ❌ |
| `parametersSubscribe` | ❌ |
| `time` | ⚠️ 第一版不主动用（§10.4） |
| `services` | ❌ |
| `connectionGraph` | ❌ |
| `assets` | ❌ |

**不声明 = 客户端不会来请求**（行 75）。端点**只读**。

### 6.3 Advertise

| 项 | 原文 | 内容 |
|---|---|---|
| 时机 | 行 145 | 「**At least one Advertise message is always sent to new clients upon connection**」 |
| op | 行 149 | `"advertise"` |
| 载荷 | 行 150 | `channels`：数组 |

channel 字段（行 151–158）与我们的值：

| 字段 | 必需 | 原文约束 | 我们的值 |
|---|---|---|---|
| `id` | ✅ | 可复用，但**仅当 topic/encoding/schemaName/schema 四者不变** | SDK 自动分配（实测从 1 起） |
| `topic` | ✅ | — | `/gcs/telemetry`、`/gcs/status` |
| `encoding` | ✅ | 合法值 `json`/`protobuf`/`ros1`/`cdr`（行 154） | `"json"` |
| `schemaName` | ✅ | — | `rgcs.Telemetry` / `rgcs.LinkStatus` |
| `schema` | ✅ | 行 156 未标可选 | JSON Schema 文本（draft 2020-12） |
| `schemaEncoding` | ❌ | 仅当无法从 encoding 推断时需要 | `"jsonschema"` |

Unadvertise（行 177–193）：`{"op":"unadvertise","channelIds":[1,2]}`。

### 6.4 数据消息二进制布局（手写兜底时照抄）

行 598：二进制消息必以 1 字节 opcode 起头；行 600：**「All integer types ... little-endian」**。

**server → client，Message Data**（行 607–612）：

| 偏移 | 长度 | 类型 | 字段 | 字节序 |
|---|---|---|---|---|
| 0 | 1 | `u8` | opcode = **`0x01`** | — |
| 1 | 4 | `uint32` | **subscription id**（不是 channel id） | **LE** |
| 5 | 8 | `uint64` | log/receive timestamp（纳秒） | **LE** |
| 13 | 余下 | `uint8[]` | payload | 由 encoding 定 |

- 头固定 **13 字节**，总长 `13 + payload_len`。
- 偏移 1 的 `uint32` **非对齐**：手写时须 `u32::from_le_bytes(buf[1..5].try_into()?)`，不能用 `#[repr(C)]` cast。
- 行 611「log/receive timestamp」=**消息产生时间**，不是发送时间。

**client → server，Client Message Data**（行 654–663）：`0x01` + `uint32 channel id`(LE) + payload。我们不实现，只需能安全丢弃。

**Time**（行 614–623）：`0x02` + `uint64 ns`(LE)。

| 硬约束（行 617、618） | 内容 |
|---|---|
| 时间源一致性 | 若发 Time，则**所有** Message Data 时间戳必须同源 |
| 声明前置 | 只有 `capabilities` 声明 `time` 才允许发 |

### 6.5 客户端能发什么 / opcode 全表

| 消息 | 依据 | 我们要不要 |
|---|---|---|
| `subscribe`（`subscriptions[]{id, channelId}`） | 行 351–373 | ✅ 必须（SDK 处理） |
| `unsubscribe`（`subscriptionIds[]`） | 行 375–391 | ✅ 必须（SDK 处理） |
| 客户端 `advertise`/`unadvertise` | 行 393–440 | ❌ 需 `clientPublish` |
| Client Message Data | 行 654–663 | ❌ 同上 |
| `getParameters`/`setParameters` | 行 442–494 | ❌ 需 `parameters` |
| `subscribe/​unsubscribeParameterUpdates` | 行 496–542 | ❌ 需 `parametersSubscribe` |
| `subscribe/​unsubscribeConnectionGraph` | 行 544–574 | ❌ 需 `connectionGraph` |
| `fetchAsset`（`uri`, `requestId`） | 行 576–594 | ❌ 需 `assets` |
| Service Call Request（二进制 `0x02`） | 行 665–677 | ❌ 需 `services` |

**subscribe 两条约束**（行 354、360）：① 同一 channel 同时只能一个活动订阅；② 客户端不得复用 id，服务端**可以**忽略并回 error `status`。

**两个方向的 opcode（务必分开记）**：

| server → client | | client → server | |
|---|---|---|---|
| `0x01` | Message Data（行 609） | `0x01` | Client Message Data（行 661） |
| `0x02` | Time（行 622） | `0x02` | Service Call Request（行 672） |
| `0x03` | Service Call Response（行 633） | | |
| `0x04` | Fetch Asset Response（行 647） | | |

> 编号撞车是故意的（按方向各自成表）。**`0x01` 在两个方向含义毫无关系。**

### 6.6 心跳

| 问题 | 结论 |
|---|---|
| spec 有应用层 ping/pong 吗 | **没有**。26 种消息（行 30–61）不含任何 keepalive |
| 那怎么保活 | 只剩 WebSocket 协议自身的控制帧（RFC 6455 层，非本 spec） |
| Studio 是否发 WS ping、间隔、超时阈值 | **未查到** → `TODO-spec-3` |

**禁止**：因为我们 `/ws` 有 JSON `ping`/`pong`（`proto/frames.md` §2.2），就以为 Foxglove 协议也有。两者无关。

---

## 7. 60 个字段怎么变成 channel：方案 X / Y

### 7.1 两方案

| | 方案 X：一帧全量（1 个数据 channel）——**已实现** | 方案 Y：一字段一 channel（60 个） |
|---|---|---|
| channel 数 | 2 | 61 |
| 带宽 | **订阅即收全部**，哪怕只看 roll | **按 channel 订阅** |
| Plot 里选曲线 | 一个 topic 下多个数值字段，列表长；**多字段叠加天然同时间轴** | 一 topic 一曲线，列表短 |
| 时间对齐 | 同帧同时间戳，结构正确 | 60 条独立流，需手工保证一致 |
| 实现成本 | 低（已落地） | 中（60 个 channel + 60 次 log） |

### 7.2 结论：X 已定（不再是待选）

理由：
1. 已实现并通过回读测试，**沉没成本已转化为既成事实**。
2. X 的时间对齐**结构正确**：同帧字段共用一个 `log_time`。Y 里 60 条消息时间戳一致要靠我们保证，多一个出错面。
3. Foxglove 是**第二前端**，不承担 30 Hz × 60 字段的预算（采样率按 ≤10 Hz 设计）。「多收一点」在 1–3 个客户端上不构成问题。

**方案 Y 的触发条件**：实测发现 Studio 的 Plot 无法从单 channel 多字段选 series，**且**降采样也无法接受 → 才上 Y。届时 X 与 Y 可并存。

### 7.3 全量镜像 vs 脏字段：已提供正确入口，接线时必须选对

| 入口 | 内容 | 评价 |
|---|---|---|
| `record_aggregator(t, &agg)` | **全量有效字段**（遍历 `FIELDS`，只写 valid 位为 1 的） | ✅ **Foxglove 应该用它** |
| `record_telemetry(t, &[(id,v)])` | 调用方给什么写什么（可能只是脏字段） | ⚠️ 增量；给 Studio 会让「值不变 → 不推 → 曲线断开」，看起来像丢包 |

**约束**：`record_aggregator` 多一次字段遍历，其文档注明「只在低频（≤10 Hz）采样时用」——所以 **Foxglove 采样率按 ≤10 Hz 设计，与 `/ws` 的 20–50 Hz 解耦**。

> 这**不违反 D-001**。D-001 针对 `/ws` 主前端的定长帧（每字节都要省）；Foxglove 是另一个消费者，可以有自己的采样策略。

---

## 8. schema 选择（已定，实测通过）

### 8.1 现状：jsonschema，不是 protobuf，也不是"无 schema"

`crates/recorder/src/payload.rs` 生成 JSON Schema（draft 2020-12）：

| 项 | 值 |
|---|---|
| schema encoding | `"jsonschema"`（`SCHEMA_ENCODING` 常量） |
| schemaName | `rgcs.Telemetry` / `rgcs.LinkStatus` |
| `additionalProperties` | `true`（加字段时旧 Schema 仍能读） |
| 每个属性 | `{"type":"number","description":"field_id <id>, unit <unit>"}` |

### 8.2 三个形态的代价（对比后已选 jsonschema）

| 形态 | 优点 | 代价 | 结论 |
|---|---|---|---|
| **jsonschema** | 人可读；与 D-001「控制面 JSON 便于调试」同向；单位写进 `description`，Plot 面板直接显示 | 与 `proto/foxglove.md` 手工表双份真相，需 review 约束 | ✅ **采用** |
| 无 schema | 最省事 | Studio 无字段提示/校验，Plot 的 series 选择可能退化；未实测空 schema 是否被接受 | 不采用 |
| protobuf | 类型最严谨、体积小 | 需 `prost`/`build.rs`（PLAN §3.1 未覆盖）；改字段要重新生成；可调试性最差 | **不采用**：实测已证明 json 足以落地，protobuf 的代价失去理由 |

### 8.3 契约仍是唯一真相

schema 是**机器可读的投影**，`proto/foxglove.md` 是**语义真相**（单位、时间戳语义、变更规则、占位字段）。两者必须同步；schema 由 `FIELDS` 自动生成，所以真正的单一来源是 `telemetry::FIELDS`。

### 8.4 四元组不变式（行 151）

`(topic, encoding, schemaName, schema)` 一旦发布**不可变**。要变就换 `schemaName`（`rgcs.Telemetry` → `rgcs.TelemetryV2`）并开新 channel。

---

## 9. 与现有架构的接口（缺口与签名建议）

### 9.1 现状台账

| 能力 | 位置 | 状态 |
|---|---|---|
| `Recorder::create(cfg)` | `crates/recorder` | ✅ |
| `Recorder::start_websocket(host, port)` | 同上 | ✅ |
| `RecorderHandle::record_aggregator(t, &agg)` | 同上 | ✅ |
| `record_status` / `record_control(t, json)` | 同上 | ✅ |
| `Recorder::finish()` | 同上 | ✅ |
| `now_unix_ns()` | 同上 | ✅ |
| **gcsd 调用 recorder** | `crates/gcsd` | ❌ **缺** |
| **CLI `--mcap-out` / `--foxglove-listen`** | `crates/gcsd` | ❌ **缺** |
| **从 Hub 取一帧全量快照交给 recorder** | `crates/server` | ❌ **缺** |
| `Hub` 的 wall-clock 访问 | `crates/server/src/hub.rs` | ❌ 缺（但可用 `recorder::now_unix_ns()` 替代，见 §9.2） |

### 9.2 唯一真正的缺口：Hub → recorder 的桥接

`Hub` 现有的对外能力（`crates/server/src/hub.rs` 实测）：

| 能力 | 签名 | 能否直接用 |
|---|---|---|
| 帧广播 | `subscribe_frames(&self) -> broadcast::Receiver<Arc<Bytes>>` | ⚠️ 给的是**已编码定长帧**（magic `0x4E`），要先解码才能拿到 `(id,f32)` |
| 快照 | `snapshot(&self) -> Arc<Bytes>`（async） | ⚠️ 同上 |
| 控制面 | `subscribe_control(&self) -> broadcast::Receiver<Arc<String>>` | ✅ 直接喂 `record_control()` |
| 字段字典 | `field_meta(&self) -> Vec<FieldMeta>` | ✅ |
| 聚合状态 | `state: Mutex<Aggregator>`（**私有**） | ❌ 无读取接口 |

**两条可选路径**：

| 路径 | 做法 | 评价 |
|---|---|---|
| **① 加只读访问器**（推荐） | `Hub::with_aggregator(|&Aggregator| -> T)`，recorder 直接 `record_aggregator(t, &agg)` | ✅ **零编解码往返**，与 `snapshot()` 同源；一行访问器解决 |
| ② 订阅帧后解码 | 加 `protocol::decode_frame()`，把 13 字节头 + 6 字节 entries 解回 `(u16,f32)` | 可行但多一次 encode→decode；只有在「不想动 hub.rs」时才选 |

**建议签名（只给形状，不写实现）**：

```rust
// crates/server/src/hub.rs —— 路径 ①
impl Hub {
    /// 只读访问聚合状态（与 snapshot 同源，但不编码）。
    /// 用于 Foxglove/recorder 采样：拿全量 valid 字段，零拷贝语义。
    pub async fn with_aggregator<T>(&self, f: impl FnOnce(&telemetry::Aggregator) -> T) -> T;
}
```

```rust
// crates/server/src/protocol.rs —— 路径 ②（备用）
pub struct FrameView<'a> { pub seq: u32, pub t_uptime_s: f32, pub entries: &'a [(u16, f32)] }
pub fn decode_frame(buf: &[u8]) -> Option<FrameView<'_>>;
```

```rust
// crates/gcsd —— 接线（建议）
/// 起 Foxglove 采样循环：每周期取一帧全量 → record_aggregator。
/// 采样率独立于 /ws 的 push_hz（见 §7.3：record_aggregator 建议 ≤10 Hz）。
fn spawn_foxglove_sampler(
    hub: std::sync::Arc<server::hub::Hub>,
    rec: recorder::RecorderHandle,
    sample_hz: f32,
) -> tokio::task::JoinHandle<()>;
```

### 9.3 时间戳：不用给 Hub 加 wall clock

`recorder::now_unix_ns()` 已提供 Unix 纳秒。采样时**直接用它作为 `log_time`**，不需要 Hub 的 UTC 锚点：

| 做法 | 评价 |
|---|---|
| `now_unix_ns()` 作为采样时刻 | ✅ 推荐。它就是「这条消息产生的时刻」 |
| 用帧头 `f32 t`（uptime 秒）× 1e9 | ❌ 精度差（f32 尾数 24 位 → 1 小时后约 0.25 ms），且纪元不对 |
| 给 Hub 加 `utc_ns()` | ⚠️ 仅在需要**强单调**时才值得（`now_unix_ns()` 直接取 `SystemTime`，时钟回拨会倒退），见 `TODO-SDK-10` |

---

## 10. 风险与边界

### 10.1 桌面版 vs 网页版

| | Studio 桌面版 | 网页版（studio.foxglove.dev） |
|---|---|---|
| 打开本地 `.mcap` | ✅ 直接文件访问 | ⚠️ 需上传/文件选择器 |
| 连 `ws://127.0.0.1:8765` | ✅ | ⚠️ 页面是 `https`，明文 `ws://` 受混合内容策略拦截（`localhost` 通常有例外） |
| 连 `ws://192.168.x.x:8765` | ✅ | ⚠️ 无 localhost 例外，一般需 `wss://` |
| 结论 | **A、B 都以桌面版为验收目标** | 仅在 `https`+`wss`（或 localhost 例外）下可用 |

依据：**浏览器安全策略与产品行为**，`ws-spec.md` 对传输安全一字未提（`TODO-spec-9`）。

**推论**：PLAN §2.3 的「iPad 用 Safari 直连」**不能**靠 Foxglove 网页版实现（Studio 网页版在 https，与 `http://<笔记本IP>:8080` 跨源 + 明文 ws 双重障碍）。该特性仍由自研 `/ws` + 自研前端承担。**不要指望 Foxglove 替代它。**

### 10.2 依赖体积与构建时间（未量化）

`foxglove` crate 带 `websocket` feature 会引入 WebSocket/序列化相关依赖。**未测量**加依赖前后的 `cargo build --release` 时间与二进制增量 → `TODO-SDK-4`。当前 workspace 已启用 `default-features = false` 以尽量小。

### 10.3 慢订阅者（Studio 卡顿会不会拖死实时链路）

已解决一半，仍未测一半：

| 环节 | 状态 |
|---|---|
| `RawChannel::log` 阻塞 → 磁盘慢拖死推送 | ✅ **已解决**：有界队列 4096 + 专属写盘线程，满则丢最旧 |
| `WebSocketServer` 对慢客户端（网络慢的 Studio）如何处理 | ❌ **未测** → `TODO-SDK-5`。若它会反压 `log()`，则丢帧会经队列溢出表现出来，需确认 `RecorderStats::dropped` 的语义 |

### 10.4 时间戳：三个坑

| 坑 | 说明 | 处理 |
|---|---|---|
| 纪元 | ✅ 已实测：纳秒 Unix | 直接用 |
| f32 精度 | 帧头 `t` 是 `f32` 单调秒 | **只用 wall clock**，不要 `t * 1e9` |
| 系统时钟跳变 | `now_unix_ns()` 取 `SystemTime`，回拨会让时间轴倒退 | 若不接受，加 `Hub::utc_ns()` 做单调推算（`TODO-SDK-10`）；或在 `/gcs/status` 暴露锚点供排查 |
| Time 消息 | 若声明 `time`，行 617 要求所有消息时间戳同源 | 第一版**不主动发** |

### 10.5 路线 A 的时间轴：DataFlash 没有 UTC

| 数据源 | 时间字段 | 能换算到 UTC 吗 |
|---|---|---|
| `.tlog` | 记录时的时间戳（含 wall clock） | ✅ 一般可以 |
| DataFlash `.bin` | `time_boot_ms` / `TimeUS`（**开机毫秒/微秒**） | ❌ **不能**（与 PLAN §7.2 同源） |
| 实时 Hub | `now_unix_ns()` | ✅ 可 |

**处理**：`.bin` 导出写**相对时间**（首帧 0），文件名/旁侧说明标注「相对时间，起点未知」；或让用户导出时手给起始 UTC。**绝不允许**把 `time_boot_ms` 当 Unix 毫秒写入——Studio 会把整段日志显示成 1970 年，症状像「Studio 坏了」，排查成本极高。

### 10.6 局域网 + token（与 D-004 的冲突，必须直面）

D-004：绑定非回环必须给 `--token`，未认证连接只收到 `auth_required`，拿不到任何数据帧。

**冲突**：`auth_required` 与 `{"type":"auth","token":"..."}` 是**我们私有**的控制帧（`proto/frames.md` §2.2），Foxglove 客户端不认识。它只会按 spec 等 `serverInfo`。

| 场景 | 结果 |
|---|---|
| `--foxglove-listen 127.0.0.1:8765` | ✅ 可用（Studio 跑本机） |
| `--foxglove-listen 0.0.0.0:8765` | ⚠️ **同网段任何人连上就能看全部遥测（含实时位置）** |
| 想让 Studio 连局域网 | 见下 |

| 解法 | 做法 | 代价 |
|---|---|---|
| ① 只回环（**推荐默认**） | `--foxglove-listen` 仅接受回环地址 | 局域网用不了；可 SSH 端口转发或在飞行笔记本上直接看 |
| ② 显式危险开关 | `--foxglove-listen 0.0.0.0:8765 --foxglove-no-auth`（名字就要吓人） | 启动日志必须打警告 |
| ③ 查询参数 token | `ws://host:8765?token=xxx` | token 进浏览器历史/代理日志/Studio 配置；SDK 是否支持自定义握手校验未知；Foxglove 是否保留查询串 = `TODO-spec-7` |

**推荐**：① 为默认与唯一支持路径；② 作为用户明确要求时的逃生口。③ 不作为方案（把 token 放进 URL 是错的）。

**铁律**：Foxglove 端点**不得**为兼容 Studio 悄悄削弱 D-004。D-004 的理由是「同网段的人不能改飞控」，而 Foxglove 端点只要连上就能看全部遥测，削弱它的收益远小于风险。

### 10.7 版本升级

| 情形 | 策略 |
|---|---|
| 客户端只说 `foxglove.websocket.v1` | 接受（行 13） |
| 客户端说不支持的子协议 | 中止握手，**不降级**（行 13） |
| 未来 v2 | 由 SDK 处理；我们只保持 `RawChannel` 的 encoding 与 payload 契约 |
| 上游标 v1 deprecated | **已发生**（行 1–5）——这正是用 SDK 的最强理由 |
| SDK 升级 | 锁 `0.32.x`；升级前跑 §11.2 的验收脚本 |

**我方版本策略**：topic 固定；`(topic, encoding, schemaName, schema)` 四元组不可变；只增字段不改语义。

---

## 11. `TODO` 汇总

### 11.1 `TODO-SDK-*`

| # | 待确认 | 影响 | 状态 |
|---|---|---|---|
| ~~SDK-1~~ / ~~SDK-2~~ / ~~SDK-3~~ / ~~SDK-6~~ | McapWriter API / 端点形态 / 自定义 schema / MSRV | — | ✅ **已关闭**（实现 + 实测） |
| ~~SDK-7~~ | raw channel 的 schema 怎么给 | — | ✅ **已关闭**：`ChannelBuilder.schema(Some(Schema::new(name,"jsonschema",json)))` |
| ~~SDK-8~~ | 同一 channel 能否同时喂两个 sink | — | ✅ **已关闭**：同一 `Context`，`tests/roundtrip.rs` 回读验证 |
| ~~SDK-9~~ | `log()` 是否阻塞 | — | ✅ **已关闭**：实测同步阻塞，已用环形队列 + 写盘线程解决 |
| **SDK-4** | 加依赖后的构建时间与二进制体积增量 | 部署体积结论 | ⬜ 待测 |
| **SDK-5** | `WebSocketServer` 对慢客户端/网络的背压行为；是否会反压 `log()` | 是否会污染 `RecorderStats::dropped` 语义 | ⬜ 待测 |
| **SDK-10** | 是否需要强单调时间戳（`now_unix_ns()` 遇时钟回拨会倒退） | 是否要给 Hub 加 `utc_ns()` | ⬜ 待决策 |

### 11.2 `TODO-spec-*`

> spec 里找不到或属产品行为。**本文档没有给出任何猜测值。**

| # | 待确认 | 状态 |
|---|---|---|
| ~~spec-2~~ | 纳秒是否 Unix epoch | ✅ **已关闭**（实测） |
| ~~spec-5~~ | `schema` 能否为空串 | ✅ **不适用**（我们始终提供 schema） |
| spec-3 | 应用层心跳：Studio 是否发 WS ping、间隔、超时 | ⬜ |
| spec-4 | Studio 是否识别 `schemaEncoding: "jsonschema"`（并显示 `description` 里的单位） | ⬜ **值得优先验**（决定 §8.2 的收益是否兑现） |
| spec-6 | Studio 的 Plot 能否从**单个 json channel 的多字段**选 series | ⬜ **决定方案 Y 是否必要** |
| spec-7 | Foxglove 客户端是否保留 WS URL 的 `?token=` | ⬜（仅影响 §10.6 解法③） |
| spec-9 | Studio 网页版对 `ws://`（局域网 IP）的拦截行为与 `wss` 要求 | ⬜ |
| spec-10 | 60 个 channel 全量 advertise 时是否有上限/卡顿 | ⬜（仅方案 Y） |
| spec-11 | 单 channel JSON 在 ≤10 Hz × 60 字段下的 Studio 负载 | ⬜ |
| spec-12 | 值长期不变（不发消息）时 Plot 画「保持」还是「断开」 | ⬜ |

### 11.3 统计

| 类别 | 开放 | 已关闭/不适用 |
|---|---|---|
| `TODO-SDK-*` | **3**（4 / 5 / 10） | 7（1 / 2 / 3 / 6 / 7 / 8 / 9） |
| `TODO-spec-*` | **8** | 2（2 关闭、5 不适用） |
| **合计** | **11** | 9 |

---

## 12. 对 PLAN / TASKS 的修改建议

> **本节只写建议，未修改任何文件。**

### 12.1 对 PLAN 阶段 4 的建议

| 原内容 | 建议 | 理由 |
|---|---|---|
| 曲线（uPlot，T4-003） | **改为「MCAP 导出（首选）+ uPlot 兜底（可选）」**。若 `spec-6`/`spec-11` 实测 Studio 够用，uPlot 从交付项降为降级视图 | 一份 recorder 换掉一个自研图表模块 |
| 地图回放（T4-004） | **建议砍掉**，由 Studio 的地图/3D 面板承担 | 回放还要再处理一遍 GCJ-02（PLAN §7.2），成本与风险都高于收益 |
| `.bin`/`.tlog` 解析器（T4-001/002） | **保留，且是前置**。强调「Foxglove 与 SDK 都不懂 DataFlash」 | 否则阶段 4 会被误判为「不用做了」 |
| 验收标准 | **拆成两条**：① 解析器对拍（条数/关键字段 vs MP，原标准不变）；② 导出的 mcap 能被 Studio 桌面版打开，任意抽 3 个字段的曲线与解析器原始输出**逐点一致** | 原标准只覆盖解析，不覆盖「导出」 |

**建议在 PLAN 阶段 4 正文加一句边界**：Foxglove 只承担**渲染与回放**；任何「能在 Studio 里改数据/发命令」的设想不在范围内（端点只读，不启用 `clientPublish`/`services`/`parameters`）。

### 12.2 建议新增的任务

| 新任务 | 依赖 | 写范围（建议） | 验收标准 |
|---|---|---|---|
| **T0-018 · Studio 实测探针** | 无 | `docs/FOXGLOVE-PROBE.md`（新文件），**不改代码** | 逐条关闭 `spec-3/4/6/11/12` 与 `SDK-5`，每条给「结论 + 证据（截图/抓包）」。**必须出结论**：Plot 能否从单 channel 多字段选 series（决定方案 Y 是否必要） |
| **T0-019 · gcsd 接线（实时 + 归档）** | `crates/recorder`（已就绪）、T0-020 | `crates/gcsd`（CLI + 采样循环）、`crates/server/src/hub.rs`（**仅**加 `with_aggregator`） | ① Studio 桌面版连 8765 能连上；② 两个 topic 都能看到；③ `roll` 值合理；④ 断开重连能恢复；⑤ **`/ws` 主前端行为与帧格式零变化**（`scripts/verify-e2e.mjs` 仍通过）；⑥ **两个开关都不给时无新监听端口、无新文件**；⑦ 启动日志打印端口对照（§1.3）；⑧ `gcsd` 退出时 `.mcap` 能被打���（`finish` 被调用） |
| **T0-020 · `Hub::with_aggregator`** | 无 | `crates/server/src/hub.rs` | 单测：与 `snapshot()` 取到的字段值一致；不引入新的锁顺序（与 `spawn_pusher` 复用同一把 `Mutex`） |
| **T4-005 · `.bin`/`.tlog` → mcap 导出** | T4-001 或 T4-002 至少通、T0-019 | `crates/gcsd` 的导出子命令（复用 `recorder`） | 用历史日志导出 `.mcap`，Studio 打开 ≥3 条曲线，与解析器输出逐点一致；`.bin` 导出为相对时间（§10.5） |
| **T4-006 · 导出-回放对拍脚本** | T4-005 | `scripts/verify-mcap.mjs` | 自动化：导出 → 用 mcap 读取库回读 → 与原解析结果 diff，**零差异** |

### 12.3 需要同步修改的既有文档（同样**未改**，仅建议）

| 文件 | 建议改动 |
|---|---|
| `docs/DECISIONS.md` | 新增 ADR：① 「引入 `foxglove` crate 0.32.x（`default-features=false, features=["websocket"]`），A/B 两路线共用」——PLAN §3.1 选型表未覆盖，需 Lead 批准/追认；② 「Foxglove 端点只读」；③ 「Foxglove 端点默认只回环，不为兼容 Studio 削弱 D-004」；④ 「Foxglove 采样率 ≤10 Hz，与 `/ws` 的 20–50 Hz 解耦」 |
| `docs/TASKS.md` | 追加附录 B（本方案 5 个任务） |
| `proto/frames.md` | **不改**。Foxglove 契约独立在 `proto/foxglove.md`，只把 §3 字段字典当唯一真相 |
| `docs/PITFALLS.md` | 建议加两条：① 「下行 Message Data 用 **subscription id**，不是 channel id；两方向 opcode `0x01` 含义不同」；② 「`RawChannel::log()` 同步阻塞，热路径必须过队列」 |

### 12.4 剩余工作量

| 项 | 状态 | 预估 |
|---|---|---|
| `crates/recorder` | ✅ 完成（含 roundtrip 测试） | — |
| `Hub::with_aggregator`（T0-020） | ✅ 已实现（`crates/server/src/hub.rs`） | — |
| gcsd 接线（T0-019） | ✅ 已实现（`--record` / `--foxglove-listen`） | — |
| Studio 实测探针（T0-018） | ✅ `scripts/foxglove-probe.mjs` | — |
| 离线导出（T4-005/006） | 🟡 未做（不影响主线：自研工作台已是主力，见 D-011） | 1–2 天 |

> 2026-12-06 更新：上表中三项「待做」实际早已完成，此处曾长期未同步。
> 现在 `gcsd --record x.mcap` 与 `--foxglove-listen 127.0.0.1:8765` 都可用，
> MCAP 能被 Foxglove Studio 打开（人工验证过 3.6.1）。

---

## 13. 一页速查

| 问题 | 答案 |
|---|---|
| 手写还是用 SDK | **用 SDK**。spec 行 1–5 原文劝退手写；已实现并回读验证；手写「目前没有必要」（§3.2 有重估条件） |
| 依赖 | `foxglove = { version = "0.32.1", default-features = false, features = ["websocket"] }` |
| 核心架构 | **一个 `Context`，两个 sink**：`McapWriter` + `ctx.websocket_server()`，共用 `Arc<RawChannel>` |
| 端口 | **8080 = 我们的网页；8765 = 给 Studio 的** |
| topic | `/gcs/telemetry`（60 字段里 59 个）+ `/gcs/status`（`link`/`endpoint`/`mavlink_version`） |
| 编码/schema | message `json`；schema `jsonschema`；schemaName `rgcs.Telemetry` / `rgcs.LinkStatus` |
| 时间戳 | Unix 纳秒，**只在帧头**；payload 内禁止放时间戳（JS `2^53` 精度） |
| 字段映射 | 方案 X（已定）：两个 channel，一帧全量；用 `record_aggregator` 而非脏字段增量 |
| 采样率 | **≤10 Hz**（`record_aggregator` 的遍历成本），与 `/ws` 的 20–50 Hz 解耦 |
| 阶段 4 砍什么 | 砍 uPlot 与地图回放的**渲染**；**保留解析器** |
| 当前真正的缺口 | 离线导出（T4-005/006）；`mode_name`(43) 仍恒为 0 |
| 最该先做 | 无。Foxglove 互操作已闭环，主线在自研工作台（D-011） |

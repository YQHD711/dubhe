# 内置 ROS 2 数据源（Foxglove Bridge 只读）协议契约（proto/ros.md）

> 仅拓展版（`domain-ros`）启用：`crates/gcsd/src/ros2.rs`（schema 解析 + CDR 解码）、
> `crates/gcsd/src/ros_bridge.rs`（Foxglove WebSocket 客户端 + 管理器）、`crates/server/src/ros_cmd.rs`、
> `web/src/studio/rosFeed.ts` + `web/src/studio/panels/RosPanel.svelte`。
> 这是在 RGCS 内部直接消费 ROS 2 话题的能力，不依赖外部 Foxglove Studio；
> 仓内 `--foxglove-listen` 端点（`proto/foxglove.md`）只是可选的外向互通，与本契约方向相反。

## 1. 上游：Foxglove Bridge（foxglove.websocket.v1）

RGCS 作为 **WebSocket 客户端**连接 `foxglove_bridge`（ROS 2 示例：
`ros2 launch foxglove_bridge foxglove_bridge_launch.xml`，默认 `ws://0.0.0.0:8765`）。

- 地址仅支持 `ws://HOST[:PORT][/path]`；管理器规范化为 `ws://HOST[:PORT]/`；`wss://` 暂不支持（不引 TLS 栈）。
- 文本帧（服务端 → RGCS）：解析 `serverInfo`（name）、`advertise`（channels[]：id/topic/encoding/schemaName/schemaEncoding/schema）、`unadvertise`（channelIds[]），其余 op 忽略。
- 文本帧（RGCS → 服务端）：`{"op":"subscribe","subscriptions":[{"id":<sub_id>,"channelId":<channel_id>}]}` 与 `{"op":"unsubscribe","subscriptionIds":[<sub_id>]}`；`sub_id == channel_id`。
- 二进制帧（服务端 → RGCS）：opcode `0x01`（MessageData）：`u32 LE subscriptionId | u64 LE timestamp_ns | payload`；opcode `0x02`（Time）与未知帧忽略；短于 13 字节为协议错误。
- 只读：不发送 `advertise`（发布）、`serviceCallRequest`、`getParameters/setParameters`。
- 心跳由 WebSocket 协议层 Ping/Pong 处理；收到 Close/错误/EOF 后进入重连，间隔 3 秒。

## 2. 解码支持（`ros2.rs`）

| 项 | 支持 |
|---|---|
| `encoding` | `json`（原样解析）、`cdr` / `ros2` |
| `schemaEncoding` | `ros2msg`（空字符串也按 ros2msg 处理）；`ros2idl` / `idl` / 其它明确报“不支持” |
| 基础类型 | bool、byte/uint8/char、int8/16/32/64、uint8/16/32/64、float32/float64、string、wstring |
| 复合类型 | `pkg/msg/Type` / `pkg/Type` 规范化解析；`std_msgs/Header`、`builtin_interfaces/Time|Duration`；依赖段 `MSG: ...` 用 `================================================================================` 分隔 |
| 数组 | `[N]` 定长、`[]` 与 `[<=N]` 变长；`string<=N` 边界；常量（`NAME=VALUE`）忽略 |
| CDR | 4 字节 encapsulation header（小端 00 01 00 00 / 大端 00 00 00 00）或裸 CDR 默认小端；对齐按 encapsulation 之后的相对偏移；字符串长度含结尾 NUL |
| 截断保护 | 原始数值数组超过 4096 项时返回 `{ "$type": "float64[]", "$length": N, "$truncated": true, "$preview": [前 64 项] }`；字符串数组/结构数组同样只保留前 4096 项；嵌套深度上限 32 |
| 错误 | 数据提前结束、未知类型、嵌套过深、非 JSON、不支持的编码 → `ros.decodeError`（同频道 5 秒最多一次），不影响连接 |

限制：暂不支持 `ros2idl`、ROS 1（`ros1msg`）、protobuf / flatbuffers / msgpack；wstring 按 UTF-16 序列解码；超大数组为截断预览而非完整值。

## 3. Web 控制面（主 `/ws` 的 JSON 帧，均在鉴权后）

| 客户端 → gcsd | 字段 | 说明 |
|---|---|---|
| `ros.configure` | `url`(string) | 连接/重新连接桥；会中止旧连接任务、清空频道/样本/订阅并进入 `connecting`；地址非法时 `ros.state` 为 `error` 并附带原因 |
| `ros.disconnect` | — | 停止任务并回到 `idle`，清空频道、订阅与缓存 |
| `ros.subscribe` | `channelId`(u32) `enabled`(bool，默认 true) | 订阅/取消订阅 advertise 中存在的频道；不存在时广播 `ros.error code=no_channel` |
| `ros.get` | — | 重发 `ros.state`、`ros.channels`，再重发已订阅频道当前最新一条 `ros.message` |

非拓展版后端（无 `domain-ros`）收到这些命令时回 `{"type":"ros.error","code":"not_supported","message":"仅拓展版（domain-ros）支持内置 ROS 数据源"}`。
命令通道容量 64：满时 `ros.error code=busy`。

## 4. 广播事件（gcsd → 所有客户端）

| type | 字段 | 说明 |
|---|---|---|
| `ros.state` | `url` `status` `error` `serverName` `channelCount` `subscribed[]` `droppedFrames` | `status`: `idle` / `connecting` / `connected` / `reconnecting` / `error`；连接、断开、订阅集合变化、丢弃计数通知（≤1 Hz）时广播 |
| `ros.channels` | `channels[]`: `{id,topic,encoding,schemaName,schemaEncoding,messageCount}` | advertise/unadvertise 后广播完整列表；**不包含完整 schema 文本**；`messageCount` 为成功解码的消息数 |
| `ros.message` | `channelId` `topic` `seq` `timestampNs` `truncated` `droppedFrames` `value` | 解码后的 JSON 值（`value` 可能含上述 `$truncated` 预览占位对象）；`seq` 每频道从 1 递增 |
| `ros.decodeError` | `channelId` `topic` `message` | 解码失败；每频道 5 秒最多一次，成功后清除页面记录的该频道错误 |
| `ros.error` | `code` `message` | 命令/订阅错误：`bad_request` / `busy` / `not_supported` / `no_channel` |

### 4.1 限速与内存

- 每频道向页面广播上限 **10 Hz**（100 ms 间隔）；间隔内到达的样本直接丢弃并累计 `droppedFrames`（不发 `ros.message`）；
- 丢弃计数最多 1 Hz 通过 `ros.state` 通知一次；
- 前端每频道保留最近 **300** 个样本（`MAX_SAMPLES`），用于数值曲线；
- 后端只保留每频道最新一条已广播消息用于 `ros.get` 快照，不缓存完整历史。

## 5. 前端面板 `ros`（仅拓展版，调试分析预设）

- 地址输入、连接/断开/刷新、状态徽标、服务端错误与命令错误；
- Topic/Schema 过滤列表与订阅复选框，显示每个频道成功消息数，解码错误标红；
- 右侧 `Raw 消息`：递归 JSON 树（`RosJsonTree.svelte`），对象/数组可折叠，截断占位对象带标签；
- 右侧 `数值曲线`：从最新消息提取数值叶子路径（跳过 `$` 预览占位对象），最多同时选择 4 条共享 Y 轴的实时曲线，显示每个样本最近值与图例；
- 页面刷新 200 ms 读取快照；`ros.get` 用于重载补齐；数据源不依赖飞控链路或回放源（只需页面 ↔ gcsd 在线且拓展版）。

## 6. 验证

- `cargo test -p gcsd --offline --lib -- ros2:: ros_bridge::`：解码器单测 + 管理/客户端假桥端到端测试；
- `.tmp/ros-smoke.mjs`（开发期脚本）：假 Foxglove Bridge + 真实 debug gcsd + 主 `/ws`，验证配置、频道、CDR/JSON 解码、10 Hz 节流与丢弃上报、解码错误、快照、退订、无效频道与断开；
- `web/scripts/test-ros.mjs`：前端快照、数值路径与命令封装单测；
- 未在真实 ROS 2 / foxglove_bridge 环境实测（需安装 ROS 2 与 foxglove_bridge）。

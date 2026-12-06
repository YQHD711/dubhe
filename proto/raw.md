# 原始消息通道 v1（控制面）

> 用途：工作台的 **Raw Messages 面板**（对标 Foxglove 的 Raw Messages）。
> 调试协议时唯一救命的面板 —— 能看到"飞控到底发了什么"，而不是我们聚合后想让用户看到的 60 个字段。
>
> 只有 Lead 能改这个文件；改动升版本并同步 `crates/server`、`crates/gcsd`、`web/src/studio/panels/RawPanel*`。

---

## 1. 为什么不复用遥测数据帧

遥测帧（`proto/frames.md`）是**定长二进制 + 60 个字段 id**，为 20–50 Hz 渲染优化，
信息是"已经聚合过的"。Raw 面板要的是**每条 MAVLink 消息的原样**，且是低频调试用途，
所以走 JSON 文本帧、并且**必须限流**（否则 68 msg/s × 每条几百字节会把 WS 打满，还会拖慢渲染）。

## 2. 客户端 → 服务端

### `raw.subscribe`
```json
{ "type": "raw.subscribe", "names": ["ATTITUDE", "GPS_RAW_INT"], "max_hz": 20 }
```
- `names`：按 MAVLink 消息名过滤（即 `MavMessage` 的变体名，如 `HEARTBEAT`、`SYS_STATUS`）。
  **空数组或省略 = 全部消息**（调试时常用，但务必配小 `max_hz`）。
- `max_hz`：每个客户端的总推送上限，默认 **10**，有效范围 **1–50**。服务端按"该客户端已推条数 / 秒"限流，
  超出部分**直接丢弃并计数**，不排队（调试面板不需要完整性）。

  > **超出范围是 clamp 不是报错**：`unwrap_or(10).clamp(1, 50)`（`crates/server/src/lib.rs`）。
  > 传 `max_hz: 999` 会得到 50，传 0 会得到 1，**不会回 `raw.error`**。
  > 早先这份文档在这里写了一个 `raw.error` 的例子，但那段代码根本不存在——已删。

### `raw.unsubscribe`
```json
{ "type": "raw.unsubscribe" }
```
关闭该连接的 raw 推送。

## 3. 服务端 → 客户端

### `raw` —— 一条原始消息
```json
{ "type": "raw",
  "msg": "ATTITUDE",
  "sysid": 1, "compid": 1,
  "seq": 1234,
  "t": 1796541608.798,
  "fields": { "time_boot_ms": 123456, "roll": 0.00119, "pitch": 0.00107, "yaw": -1.5553,
              "rollspeed": 0.00019, "pitchspeed": 0.00035, "yawspeed": 0.00144 } }
```
- `t`：服务器收到该帧的 Unix 秒（f64）。**不是** `time_boot_ms`（那是开机毫秒，会回绕）。
- `fields`：该消息的**全部字段**，名字取自 MAVLink 方言定义（snake_case）。
  字段值保持**原始单位**（`GLOBAL_POSITION_INT.alt` 是毫米，不是米）——
  这正是 raw 面板的价值：不做任何归一化。

### `raw.dropped` —— 限流统计（1 Hz，仅在有丢弃时发）
```json
{ "type": "raw.dropped", "dropped": 37, "window_s": 1 }
```

### 没有 `raw.error`

`raw.subscribe` 的非法输入**不会回错误帧**：`max_hz` 越界被 clamp，`names` 不是数组会被丢成"全部"。
只有整条 WS 消息不是合法 JSON 时才走通用的连接级错误处理。

> 这份文档之前在这里列了一个 `raw.error` 的例子，但 `crates/` 里 grep 不到这个字符串。
> **文档声称了一个不存在的帧**——已经删掉，改成如实描述。

## 4. 规则

1. **未订阅不推**。没有 `raw.subscribe` 的连接，一条 raw 帧都收不到（带宽是共享的）。
2. **限流优先于完整性**。丢帧是预期行为，通过 `raw.dropped` 让用户知道。
3. **服务端只序列化一次**：多客户端共享同一份 JSON（不能每个连接各序列化一次，那是 CPU 灾难）。
4. **字段名用方言原名**，不做驼峰转换 —— 用户要拿它去对照 ArduPilot 源码与 MAVLink 文档。
5. 原始单位，**绝不归一化**。要归一化的是遥测通道（`frames.md`），两条通道各司其职。

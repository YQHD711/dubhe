# 帧协议 v1（前后端唯一契约）

> **只有 Lead 能改这个文件。** 任何改动必须升版本号并同步 `crates/server/src/protocol.rs` 与 `web/src/lib/decode.ts`。
> 决策依据见 `docs/DECISIONS.md` D-002。

WebSocket 上跑**两类帧**，用途完全分开：

| 类型 | WebSocket 帧类型 | 方向 | 频率 |
|---|---|---|---|
| **数据帧** | Binary | server → client | 20–50 Hz |
| **控制帧** | Text (JSON) | 双向 | < 1 Hz |

---

## 1. 数据帧（二进制，定长布局，零分配）

```
偏移  类型   字段          说明
 0    u8    MAGIC  = 0x4E  'N'
 1    u8    KIND   = 0x01  1 = TELEMETRY
 2    u16   count          entry 个数（小端）
 4    u32   seq            服务器递增帧序号（小端）
 8    f32   t              服务器单调时钟秒（小端，f32 精度足够 20Hz 用 1 小时）
12    ...   entries
```

每个 entry 6 字节：

```
 0    u16   field_id      见 §3
 2    f32   value         已按 §3 的单位归一
```

帧总长 = `12 + 6 * count`。

**规则**

1. 只推**自上次推送以来发生变化**的字段（脏字段）。首帧推全部已知字段（count = N）作为快照。
2. 不做字段压缩、不做差分编码——定长读入 `Float32Array[field_id]` 即完成。
3. 客户端必须能处理 count 变小的帧（早期字段少，后期补齐）。
4. 未知 field_id 直接忽略（向前兼容）。

前端解码（`web/src/lib/decode.ts`）：

```ts
const MAGIC = 0x4e, KIND_TELEMETRY = 0x01;
export function decodeTelemetry(buf: ArrayBuffer, out: Float32Array, dirty: Uint8Array) {
  const v = new DataView(buf);
  if (v.getUint8(0) !== MAGIC || v.getUint8(1) !== KIND_TELEMETRY) return null;
  const count = v.getUint16(2, true);
  const seq   = v.getUint32(4, true);
  const t     = v.getFloat32(8, true);
  let o = 12;
  for (let i = 0; i < count; i++, o += 6) {
    const id = v.getUint16(o, true);
    const val = v.getFloat32(o + 2, true);
    if (id < out.length) { out[id] = val; }
  }
  return { seq, t, count };
}
```

---

## 2. 控制帧（JSON 文本）

所有控制帧都是 JSON 对象，带 `"type"` 字段。

### 2.1 server → client

#### `hello`（连接后立即发一次）
```json
{ "type": "hello", "proto": 1, "server": "gcsd/0.1.0", "fields": [ {"id":1,"name":"roll","unit":"rad"}, ... ] }
```
`fields` 是**字段字典**，客户端用它把 id 映射成名字与单位。不在字典里的 id 客户端忽略。

#### `status`（链路状态变化时）
```json
{ "type": "status", "link": "connected" | "disconnected" | "reconnecting",
  "endpoint": "tcp:127.0.0.1:5760", "mavlink_version": 2, "sysid": 1, "compid": 1 }
```

#### `stats`（1 Hz）
```json
{ "type": "stats", "rx_msgs": 1234, "rx_bytes": 45678, "drop_frames": 0,
  "clients": 2, "uptime_s": 42.5 }
```

#### `error` —— 连接级错误
```json
{ "type": "error", "code": "auth_failed", "message": "需要先发送 auth 帧" }
```

目前只会因为**未鉴权就先发别的帧**而出现（`crates/server/src/lib.rs` 里几处前置检查都回这个）。

| `code` | 何时 |
|---|---|
| `auth_failed` | 服务端要求 token，而客户端在 `auth` 之前发了业务帧 |

> 这份文档之前写的是 `code: "bad_frame"`，但代码里 grep 不到这个字符串——
> 那是早期设计稿里的名字，实现时改成了 `auth_failed` 没同步过来。已改。
> 帧级的解析失败走的是各业务自己的 `xxx.error`（如 `params.error`），不是这个。

### 2.2 client → server

#### `auth`（仅在 server 启用了 token 时，必须作为第一条消息）
```json
{ "type": "auth", "token": "xxxx" }
```

#### `ping` / server 回 `pong`
```json
{ "type": "ping", "t": 12345.6 }
{ "type": "pong", "t": 12345.6, "server_t": 12345.7 }
```

#### `snapshot`（请求完整快照，server 回一帧 count=N 的数据帧）
```json
{ "type": "snapshot" }
```

#### `link.connect` —— 运行期切换数据源
```json
{ "type": "link.connect", "source": "tcp:192.168.1.10:5760" }
```
客户端请求把后端接到另一个数据源。服务端**先回一帧 `link.switching`**（表示已接受、正在切），
成功与否随后体现在 `status` 帧的 `link` 字段上。

失败时回：
```json
{ "type": "link.error", "code": "bad_endpoint", "message": "..." }
```
`code` 有两种：`bad_endpoint`（端点格式不对）与 `bad_request`（缺 `source` 字段）。

> **这组帧之前完全没有写在这份文档里**（`crates/` 里有，`proto/` 里 grep 不到）。
> 前端做数据源切换时只能去读代码——补上。

---

### 2.5 其他会主动推送的帧（之前漏记的）

| 帧 | 何时发 |
|---|---|
| `link.switching` | 收到 `link.connect` 后立刻发，表示开始切 |
| `command.queued` | `command.send` 入队成功，带后端分配的 `id` |
| `raw.unsubscribed` | 收到 `raw.unsubscribe` 后的确认 |
| `log.closed` | 日志文件关闭（切换文件或结束时） |

这几个都是**服务端主动发、前端必须能处理**的帧，缺了会让前端在做状态机时卡住。

---

## 3. 字段字典（field_id → 名称 / 单位 / 来源消息）

> **单位铁律**：内部一律 SI。角度 rad、距离 m、速度 m/s、电压 V、电流 A。
> 原始消息单位写在 `source` 列的括号里，转换在 `telemetry` crate 内完成。

| id | name | unit | 来源消息（原始单位） |
|---|---|---|---|
| 1 | roll | rad | ATTITUDE.roll (rad) |
| 2 | pitch | rad | ATTITUDE.pitch (rad) |
| 3 | yaw | rad | ATTITUDE.yaw (rad) |
| 4 | rollspeed | rad/s | ATTITUDE.rollspeed |
| 5 | pitchspeed | rad/s | ATTITUDE.pitchspeed |
| 6 | yawspeed | rad/s | ATTITUDE.yawspeed |
| 7 | lat | deg | GLOBAL_POSITION_INT.lat (deg×1e7) |
| 8 | lon | deg | GLOBAL_POSITION_INT.lon (deg×1e7) |
| 9 | alt_msl | m | GLOBAL_POSITION_INT.alt (**mm**) |
| 10 | alt_rel | m | GLOBAL_POSITION_INT.relative_alt (**mm**) |
| 11 | vx | m/s | GLOBAL_POSITION_INT.vx (**cm/s**) |
| 12 | vy | m/s | GLOBAL_POSITION_INT.vy (**cm/s**) |
| 13 | vz | m/s | GLOBAL_POSITION_INT.vz (**cm/s**) |
| 14 | hdg | deg | GLOBAL_POSITION_INT.hdg (**cdeg**) |
| 15 | groundspeed | m/s | VFR_HUD.groundspeed (m/s) |
| 16 | airspeed | m/s | VFR_HUD.airspeed (m/s) |
| 17 | throttle | % | VFR_HUD.throttle (0-100) |
| 18 | climb | m/s | VFR_HUD.climb (m/s) |
| 19 | heading | deg | VFR_HUD.heading (deg) |
| 20 | alt_vfr | m | VFR_HUD.alt (m) |
| 21 | battery_voltage | V | SYS_STATUS.voltage_battery (**mV**) |
| 22 | battery_current | A | SYS_STATUS.current_battery (**cA**, -1 = 未知) |
| 23 | battery_remaining | % | SYS_STATUS.battery_remaining (-1 = 未知) |
| 24 | load | % | SYS_STATUS.load (d%) |
| 25 | voltage_2 | V | SYS_STATUS.voltage_battery_2 (mV) *(ext)* |
| 26 | current_2 | A | SYS_STATUS.current_battery_2 (cA) *(ext)* |
| 27 | gps_fix | - | GPS_RAW_INT.fix_type (enum) |
| 28 | gps_sats | - | GPS_RAW_INT.satellites_visible |
| 29 | gps_eph | m | GPS_RAW_INT.eph (**cm**) |
| 30 | gps_epv | m | GPS_RAW_INT.epv (**cm**) |
| 31 | gps_lat | deg | GPS_RAW_INT.lat (deg×1e7) |
| 32 | gps_lon | deg | GPS_RAW_INT.lon (deg×1e7) |
| 33 | gps_alt | m | GPS_RAW_INT.alt (**mm**) |
| 34 | gps_vel | m/s | GPS_RAW_INT.vel (**cm/s**) |
| 35 | gps_cog | deg | GPS_RAW_INT.cog (**cdeg**) |
| 36 | armed | 0/1 | HEARTBEAT.base_mode & 0x80 |
| 37 | custom_mode | - | HEARTBEAT.custom_mode（ArduPilot 飞行模式编号） |
| 38 | system_status | - | HEARTBEAT.system_status (enum) |
| 39 | autopilot | - | HEARTBEAT.autopilot (enum) |
| 40 | heartbeat_age | s | 本地计算：距上次 HEARTBEAT 秒数 |
| 41 | link_quality | % | 本地计算：最近 1s 收到帧数 / 期望帧数 |
| 42 | attitude_age | s | 本地计算：距上次 ATTITUDE 秒数 |
| 43 | mode_name | - | 保留：字符串无法进 f32 帧，走控制帧 `status` 的 `mode` 字段 |
| 44 | press_abs | hPa | SCALED_PRESSURE.press_abs |
| 45 | press_alt | m | SCALED_PRESSURE.press_abs 反算（**barometric formula，见 telemetry 注释**） |
| 46 | temp | °C | SCALED_PRESSURE.temperature (**cdegC**) |
| 47 | ekf_vel_ratio | - | EKF_STATUS_REPORT 或 LOCAL_POSITION_NED 派生（**TODO(unknown-spec)**） |
| 48 | ekf_pos_horiz | m | EKF_STATUS_REPORT.pos_horiz_variance 派生（TODO） |
| 49 | vibe_x | m/s² | VIBRATION.vibration_x |
| 50 | vibe_y | m/s² | VIBRATION.vibration_y |
| 51 | vibe_z | m/s² | VIBRATION.vibration_z |
| 52 | rc_rssi | % | RC_CHANNELS.rssi |
| 53 | home_dist | m | HOME_POSITION 与 GLOBAL_POSITION_INT 距离（本地计算） |
| 54 | home_alt | m | HOME_POSITION.altitude (**mm**) |
| 55 | wp_dist | m | NAV_CONTROLLER_OUTPUT.wp_dist |
| 56 | wp_index | - | MISSION_CURRENT.seq |
| 57 | sats_visible | - | 同 28（历史别名，保留占位） |
| 58 | ekf_flags | bitmask | EKF_STATUS_REPORT.flags |
| 59 | power_status | bitmask | POWER_STATUS.flags |
| 60 | clocksync_offset | s | TIMESYNC 派生（**TODO(unknown-spec)**） |

**字段 43 / 47 / 48 / 60 是明确的不确定项**，按 PITFALLS「G. 臆造规格」处理：先占位、注释 `TODO(unknown-spec)`、不填臆测值，前端必须能容忍它们恒为 0。

---

## 4. 连接与重连语义

| 场景 | 约定 |
|---|---|
| 客户端连上 | server 立即发 `hello` 再发一帧完整快照 |
| 客户端断线 | server 释放订阅，不保留状态 |
| 后端到飞控断线 | server 发 `status: disconnected`，数据帧停止；重连成功后先发 `status: connected` 再发快照 |
| iOS 后台唤醒 | 客户端自动重连 + 主动 `snapshot`，不依赖 server 记住它 |
| 慢客户端 | server 每连接独立队列，**满了丢最旧帧**，绝不阻塞广播（PITFALLS F2） |

---

## 5. 版本

`proto: 1`。字段 id 一经分配**永不复用、永不改语义**；废弃字段只能保留占位或停止发送。
# 任务（航点）协议 v1

> 阶段 3。数据模型在 `crates/mission`，协议编解码也在这里；**地图端交互**在前端。
>
> 只有 Lead 能改这个文件。

---

## 1. 坐标：**int32 度的 1e7 倍**

`MISSION_ITEM_INT` 的 `x`/`y` 是 `int32`，单位是**度 × 1e7**（PITFALLS B1）。

| 浮点度 | int32 |
|---|---|
| `47.3977419` | `473977419` |
| `-122.0800351` | `-1220800351` |
| `-0.0000001` | `-1` |

**截断方向是向零（trunc），不是 floor**。用 `as i32` 在 Rust 里就是向零，符合要求；
但**不要**用 `f64::floor()`——负数会偏一个单位（`-0.0000001` 会变成 `-1` 而 floor 给 `-1`…
注意 `-1.5e-7` floor 得 `-1`、trunc 得 `0`，两者不同）。

反过来（int32 → 度）直接除 1e7，**不要做任何取整**。

## 2. 载具命令（`MAV_CMD`）

| 命令 | 含义 | 关键参数 |
|---|---|---|
| `NAV_WAYPOINT` (16) | 航点 | param1 = 停留秒数，2 = 接受半径 |
| `NAV_TAKEOFF` (22) | 起飞 | param1 = 最小俯仰，param7 = 高度 |
| `NAV_LAND` (21) | 降落 | param7 = 高度（通常 0） |
| `NAV_RETURN_TO_LAUNCH` (20) | 返航 | — |
| `NAV_LOITER_UNLIM` (17) | 无限盘旋 | param3 = 半径 |
| `NAV_LOITER_TURNS` (18) | 盘旋 N 圈 | param1 = 圈数 |
| `NAV_LOITER_TIME` (19) | 盘旋 N 秒 | param1 = 秒数 |
| `NAV_SPLINE_WAYPOINT` (82) | 样条航点 | — |
| `DO_JUMP` (177) | 跳转 | param1 = 目标序号，param2 = 次数 |

**frame 字段**（坐标系）必须原样保留：`MAV_FRAME_GLOBAL_RELATIVE_ALT_INT`(6) 是相对 home 的高度，
`MAV_FRAME_GLOBAL_INT`(5) 是绝对高度。**混用会让飞机飞错高度**，且界面上看不出差别。

## 3. 协议流程（不许"现代化"）

```
下载：
  地面站 → MISSION_REQUEST_LIST
  飞控   → MISSION_COUNT { count }
  地面站 → MISSION_REQUEST_INT { seq=0 }
  飞控   → MISSION_ITEM_INT { seq=0 }
  ...逐条...
面积小、条数少，但**必须逐条**——这是协议本身，不要发明批量。

上传：
  地面站 → MISSION_COUNT { count }
                  飞控 → MISSION_REQUEST_INT { seq=0 }   ← 注意方向：飞控来要
  地面站 → MISSION_ITEM_INT { seq=0 }
  ...
  飞控 → MISSION_ACK { type=MAV_MISSION_ACCEPTED }
```

**超时重传**：每条 `MISSION_REQUEST_INT` 3 秒无应答重发，最多 3 次，之后放弃并回。
飞控对重复的 seq 是幂等的（会再发一次 item），所以重传安全。

## 4. 与地图的交互（阶段 3 前端）

- 增删改航点后**必须重新上传**，不要假设飞控会自动同步
- 上传前与飞控端的现有任务做 diff（下载一份比对），避免覆盖别人的编辑
- 航点序号从 0 开始，`seq=0` 通常是 home 或第一个航点（依 `MISSION_COUNT` 的语义）

## 5. 验收
与 Mission Planner 互传同一航线，**飞控端下载后逐点坐标精确相等**（int32 完全相等，不是"差不多"）。

---

## 6. WebSocket 控制帧（前后端契约）

> 与 `proto/params.md` 同级：任务操作是低频、带状态机的，走 JSON 控制帧，不走遥测定长帧。

### 客户端 → 服务端

| 帧 | 含义 |
|---|---|
| `{"type":"mission.download"}` | 从飞控下载当前任务 |
| `{"type":"mission.upload","items":[{...}]}` | 上传一条任务（items 为空 = 清空任务） |
| `{"type":"mission.current"}` | 查询服务端缓存的任务与当前航点 |
| `{"type":"mission.stats",...}` | 统计当前草稿（纯计算，不碰飞控） |
| `{"type":"mission.transform",...}` | 对当前草稿做几何变换，返回新 items（纯计算） |
| `{"type":"mission.export",...}` | 把本地草稿导出成任务文件 / KML（纯计算） |
| `{"type":"mission.import",...}` | 从任务文件 / KML 导入草稿（纯计算） |

### 统计与变换（纯计算帧）

> **请求关联 `req_id`（可选）**：`mission.stats`、`mission.transform`、`mission.templates`、
> `mission.template.apply`、`mission.export`、`mission.import` 六条纯计算请求都接受可选的顶层
> `req_id`（数字或字符串，原样保留）。服务端在对应的成功答复帧（`mission.stats.result` /
> `mission.transform.result` / `mission.templates.result` / `mission.template.result` /
> `mission.export.result` / `mission.import.result`）以及这些请求产生的 `mission.error` 帧
> （含 `internal` 计算异常）的顶层原样回显 `req_id`，用于客户端丢弃过期/乱序答复。
> 请求不带 `req_id` 时应答也不带该字段——向后兼容，旧客户端可省略。

这两条**不读写飞控**：前端把本地草稿 items 发过来，服务端调 `mission::stats` 的纯函数算完，
把结果**定向发回发起的这个客户端**（不广播——别的客户端在编辑自己的草稿）。
算法、单测在 [crates/mission/src/stats.rs](../crates/mission/src/stats.rs)。

`mission.stats` 请求（速度/电量由前端从飞控参数读出，0 = 未知）：
```jsonc
{ "type": "mission.stats",
  "items": [ /* upload 同款元素 */ ],
  "home": { "lat": 47.3977, "lon": 8.5456 },   // 可为 null
  "cruise_mps": 12, "climb_mps": 5, "descend_mps": 3,
  "capacity_mah": 5000, "cruise_a": 10 }
```
答复 `mission.stats.result`：
```jsonc
{ "type": "mission.stats.result",
  "waypoints": 8, "distance_m": 1234.5, "max_home_m": 980.2,
  "climb_m": 120, "descend_m": 120,
  "time_s": 210.5, "energy_mah": 584.7, "batteries": 0.12,
  "note": "巡航速度未知，按 12 m/s 估算" }
```
`null` 的字段表示**未知**（没给电量参数、没 home），前端显示"—"并给出原因，不拿默认值冒充真值。

`mission.transform` 请求（`op` 四选一；`center` 缺省用 home，再缺省用带坐标航点的质心）：
```jsonc
{ "type": "mission.transform", "items": [ ... ],
  "op": { "kind": "translate", "north_m": 10, "east_m": 20 } }
{ "type": "mission.transform", "items": [ ... ],
  "op": { "kind": "rotate", "deg": 90 }, "center": { "lat": 47.0, "lon": 8.0 } }
{ "type": "mission.transform", "items": [ ... ],
  "op": { "kind": "scale", "factor": 1.5 } }
{ "type": "mission.transform", "items": [ ... ],
  "op": { "kind": "altitude", "mode": "set", "value": 80 } }   // mode: set | offset
```
答复 `mission.transform.result`：`{"type":"mission.transform.result","items":[ /* 变换后的同款元素 */ ]}`。
无坐标的动作（DO_ 系 / RTL / LAND / JUMP / TAKEOFF）坐标不动——它们在飞控里本就不读经纬度。

### 任务文件与 KML（纯计算帧）

这两种格式的职责不同：

| 格式 | 保存什么 | 用途 |
|---|---|---|
| `json` | **全部字段**（command / frame / params / DO_ 动作） | 存盘、再打开，逐字段无损 |
| `kml` | **只有带坐标的航点** | 给 Google Earth / QGC 等看几何；DO_ 动作无法表达 |

导出请求：
```jsonc
{ "type": "mission.export", "format": "json", "items": [ /* upload 同款元素 */ ] }
{ "type": "mission.export", "format": "kml",  "items": [ /* ... */ ] }
```
答复：
```jsonc
{ "type": "mission.export.result", "format": "json", "text": "{...}" }
{ "type": "mission.export.result", "format": "kml",  "text": "<kml>...</kml>" }
```
`kml` 导出时没有带坐标航点会回 `mission.error / bad_request`（不给空文件）；
`json` 导出的顶层是 `{ "format": "rgcs-mission", "version": 1, "items": [...] }`。

导入请求：
```jsonc
{ "type": "mission.import", "format": "json", "text": "{...}" }
{ "type": "mission.import", "format": "kml",  "text": "<kml>...</kml>" }
```
答复：
```jsonc
{ "type": "mission.import.result", "format": "kml",
  "items": [ /* 同 upload 元素，seq 已重编成 0..N-1 */ ],
  "note": "从 Placemark 导入 8 个航点" }
```
限制与语义：

* 文件文本上限 **10 MB**，条目上限 **10000**；越界回 `mission.error / bad_request`。
* `format` 只认 `json` / `kml`，缺省或未知一律报错（不静默猜）。
* JSON 只接受 `format = "rgcs-mission"`、`version = 1`；经纬度越界、NaN/Inf 一律拒绝。
* KML 支持 Placemark `<Point>`、`<LineString>`、`<gx:Track>`；有 Placemark 时
  忽略 LineString（避免自己导出的「点 + 航线」被读成两份）。
* 导入只改本地草稿，**不碰飞控**；要生效仍需 `mission.upload`。

`items[]` 的元素（与 `proto/frames.md` 的字段命名一致，单位见 §1）：
```jsonc
{ "seq": 0, "command": 16, "frame": 6,
  "lat": 47.3977419, "lon": 8.5455939, "alt": 50.0,
  "param1": 0, "param2": 0, "param3": 0, "param4": 0,
  "current": false, "autocontinue": true }
```
**lat/lon 是浮点度**（不是 int32）。转换在服务端做（`deg_to_int32`，向零截断），
前端不需要关心 —— 但也**不要**在前端自己做 ×1e7，两处换算必然会有一处错。

### 服务端 → 客户端

### `mission.progress`
```json
{ "type": "mission.progress", "dir": "download|upload",
  "received": 3, "total": 12, "stage": "idle|running|done|failed", "error": "可选" }
```

### `mission.items`（下载完成或 `mission.current` 的答复）
```json
{ "type": "mission.items", "items": [ /* 同 upload 的元素 */ ] }
```

> **没有 `home` 字段**（2026-12-06 修正）。契约原来写了 `home`，但实现只发 `items`，
> 前端也从 `items[0]` 里取 home。多写一个字段的坏处是：照着契约写探针的人会一直等它。
>
> `items[0]`（seq=0）就是 home —— 见 PITFALLS A7：飞控会静默丢弃对它的写入但仍回 ACCEPTED，
> 所以上传时由后端在 seq=0 插占位，UI 上要画成 home 并从 1 开始编号。

### `mission.error`
```json
{ "type": "mission.error", "code": "not_supported|busy|timeout|rejected|bad_request", "message": "..." }
```

## 7. 规则

1. **同一时刻只允许一个任务传输**（下载/上传互斥）：`busy` 是正常返回，不是异常。
2. **上传前必须先下载比对**：前端要先把飞控现有任务拉下来 diff，避免覆盖别人的编辑。
   服务端不强制，但 UI 必须提示。
3. **写入是危险操作**：上传会在飞控端**整体替换**任务，不是增量。UI 必须二次确认。
4. 回放模式下 `mission.*` 一律回 `not_supported`（没有飞控可写）。

# Rally（集结点）协议

> 状态：协议与状态机已按 ArduPilot 4.5 `libraries/GCS_MAVLink/GCS_Rally.cpp` 修正，
> 全链路（gcsd → server → 前端 RallyPanel）已接线。
> MAVLink 侧：`RALLY_POINT` #175 / `RALLY_FETCH_POINT` #176（ardupilotmega 方言）。

## 1. 为什么单独一份契约

集结点是 ArduPilot 的失效保护落点：主任务失控或触发 failsafe 时，飞控就近选择集结点降落。
它不在任务里，走独立的消息对。

**按源码核对后，与「想当然」的协议有三处实质差异**（早先的实现就是踩了这三条）：

| 事项 | 想当然 | ArduPilot 实际 |
|---|---|---|
| 上传确认 | 飞控逐条回显 | **没有回显、没有 ACK**，只校验后写存储 |
| 上传前置 | 直接推点 | 必须先把 `RALLY_TOTAL` 设为 N 并回读，否则 `Bad rally point ID/count` |
| 清空 | 发 `count=0` 的 `RALLY_POINT` | 把 `RALLY_TOTAL` 写成 0 |
| 空列表下载 | `FETCH idx=0` 回 `count=0` | **不回点**，只发 STATUSTEXT `Failed to get rally point` |

## 2. 点结构

对应 `RALLY_POINT` 的字段：

| 字段 | 类型 | 单位 | 说明 |
|---|---|---|---|
| lat | f64 | 度 | 链路上是 degE7 的 i32，进出都转换 |
| lng | f64 | 度 | 同上 |
| alt | i16 | 米 | 中转/盘旋高度，相对 home |
| break_alt | i16 | 米 | 断点高度，相对 home |
| land_dir | u16 | 厘度 | 降落朝向 0–35999；负角度要归一（-10° → 35000） |
| flags | u8 | 枚举单值 | 见下 |

**flags 在方言里是普通枚举不是位掩码**（rust-mavlink 对 `flags=0` 或组合值会
`InvalidEnum` 丢帧），只接受：

| 值 | 名称 | 含义 |
|---|---|---|
| 1 | FAVORABLE_WIND | 顺风降落（默认） |
| 2 | LAND_IMMEDIATELY | 到达后立即下降至断点高度并降落 |
| 4 | ALT_FRAME_VALID | 高度框有效（ALT_FRAME 两位为 0 = 绝对高度） |

## 3. 下载

```
GCS → PARAM_REQUEST_READ RALLY_TOTAL
FC  → PARAM_VALUE RALLY_TOTAL=N
   ├─ N == 0 → 结束（飞控没有集结点）
   └─ N > 0  → GCS 依次 FETCH idx = 0 .. N-1，飞控逐条回 RALLY_POINT
```

* 总数只能从 `RALLY_TOTAL` 参数读：`handle_rally_fetch_point` 在 `idx >= total`
  或点不存在时只发 STATUSTEXT，不回点。
* 回执 idx 与期望不符、或回执 count 与 N 不符 → 报错且不推进。
* 超时重传上限 3 次（`MAX_RETRIES`）。

## 4. 上传

```
GCS → PARAM_SET RALLY_TOTAL=N
FC  → PARAM_VALUE RALLY_TOTAL=N     ← 回读等于 N 才继续
GCS → RALLY_POINT idx=0 count=N
GCS → RALLY_POINT idx=1 count=N
...
```

* N 为 0 不允许走上传（清空走 §5）。
* 上限 255（count 是 u8）；另外飞控有存储上限 `get_rally_max()`，
  超出会被 `Bad rally point ID` 拒掉。
* 推点按 100 ms 一条节流（`site_link` 的 tick），**推完不等待任何回执**。
* 飞控报错（STATUSTEXT 含 `Bad rally` / `Failed`）立即中止并标失败。

## 5. 清空

`PARAM_SET RALLY_TOTAL=0`，回读等于 0 后清空本地列表。不是发 `count=0` 的点。

## 6. 线协议（WS 控制帧）

| 帧 | 方向 | 说明 |
|---|---|---|
| `rally.get` | C→S | 读集结点 |
| `rally.upload` | C→S | 上传整份列表（`points` 非空） |
| `rally.clear` | C→S | 清空 |
| `rally.points` | S→C | 当前列表（读取完成/上传完成/清空后） |
| `rally.progress` | S→C | `dir`、`stage`（running/done/failed）、`received`、`total` |
| `rally.error` | S→C | `code`（busy/not_supported/bad_request/rejected/timeout）、`message` |

```json
{ "type": "rally.upload", "points": [
  { "lat": 47.0, "lng": 8.0, "alt": 80, "break_alt": 40, "land_dir": 9000, "flags": 1 }
] }
```

集结点操作与围栏操作各自串行；同一类操作未完成时再次下发会回 `rally.error` 的 `busy`。

## 7. 状态机接口（`mission::rally`）

```rust
// 下载（total 来自 RALLY_TOTAL 参数）
let mut d = Downloader::new(total);
let tx = d.start();                  // Option<RallyTx>：total==0 直接 None
let tx = d.on_message(msg)?;         // Option<RallyTx>：None = 完成
let tx = d.on_timeout();             // 重传，超过上限返回 None 并置 Failed

// 上传：先 SetTotal(N) 等参数回读，再逐条推点
let mut u = Uploader::new(points);
let tx = u.start()?;                 // SetTotal(N)
u.on_param_total(N)?;                // 回读不符直接 Err 并 Failed
while let Some(tx) = u.next_point() { /* 推 Point */ }

// 清空
let tx = rally::clear();             // SetTotal(0)
```

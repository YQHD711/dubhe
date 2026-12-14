# 多边形围栏协议

> 状态：已按 ArduPilot 4.5 `libraries/AC_Fence/AC_PolyFence_loader.cpp` 修正，
> 全链路（gcsd → server → 前端 FencePanel）已接线。
> MAVLink 侧：`FENCE_POINT` #160 / `FENCE_FETCH_POINT` #161（兼容协议）。

## 1. 协议规则（来自 `handle_msg_fence_point`）

`FENCE_POINT` 的兼容协议要求：**总点数含 return point 与闭合点**。

```
FENCE_TOTAL = 顶点数 + 2        （最少 3 个顶点 → 5，最多 253 个顶点 → 255）
idx 0          = return point
idx 1..=V      = 多边形顶点
idx V+1        = 闭合点（飞控不写坐标，只用它把顶点数定为 V）
```

飞控端的校验顺序（任一不过只发 STATUSTEXT，**不写存储、不回执**）：

1. `FENCE_TOTAL != 0 && FENCE_TOTAL < 5` → `Invalid FENCE_TOTAL`
2. `packet.count != FENCE_TOTAL` → `Invalid fence point, bad count (x vs y)`
3. `packet.idx >= FENCE_TOTAL` → `Invalid fence point, index past total`
4. 经纬度越界 → `Invalid fence point, bad lat or lng`

**上传没有任何回执**（与任务/集结点都不同：飞控不原样回显）。

## 2. 上传流程

```
GCS → PARAM_SET FENCE_TOTAL=N
FC  → PARAM_VALUE FENCE_TOTAL=N     ← 本飞控连续两次回读都等于 N 才继续
GCS → FENCE_POINT idx=0 count=N (return point)
GCS → FENCE_POINT idx=1..V count=N (顶点)
GCS → FENCE_POINT idx=V+1 count=N (闭合点 = 第一个顶点)
```

按 100 ms 一条节流。参数回读只认来自本飞控（帧头 `system_id == 当前目标 sysid`）的
`PARAM_VALUE`，且同一值要**连续两次一致**才确认（单条旧值只记为候选；超时重发握手请求让
飞控再次回读；清空 `FENCE_TOTAL=0` 同样要两次一致）。

**完成语义与局限**：`FENCE_POINT` 没有任何飞控回执，`fence.progress` 的 `done` 只表示
「全部点已交给本地发送队列（`send().await` 成功入队）」，**不代表飞控已接收、写入存储或
生效**。最后一个点在某个 tick 入队后状态仍为 `Sending`，要到下一个 tick 调 `next_point`
发现无剩余点才置 `Done` 并广播 `done`。入队之后或链路上的丢帧不会被发现，也没有自动
回读核对；要确认飞控实际存了什么，只能由用户重新读取围栏后自行比对。写入后仍需
`FENCE_TYPE` / `FENCE_ENABLE` 才会生效。发送端关闭或链路断开时广播 `fence.error`
（code = `disconnected`）并清空在途状态。

## 3. 下载流程

```
GCS → PARAM_REQUEST_READ FENCE_TOTAL
FC  → PARAM_VALUE FENCE_TOTAL=N
   ├─ N < 5  → 结束（没有兼容多边形围栏）
   └─ N >= 5 → FETCH idx = 0 .. N-2（idx N-1 是合成闭合点，不取）
```

* `FETCH` 回执 `FENCE_POINT` 带 `count = FENCE_TOTAL` 与坐标。
* idx 0 是 return point，idx 1..N-2 是顶点；N-1 的回执是飞控把第一个顶点再发一遍，
  不当作独立顶点存储。

## 4. 清空

`PARAM_SET FENCE_TOTAL=0`。写 0 后飞控的 `contains_compatible_fence` 即视为无围栏。

## 5. 线协议（WS 控制帧）

| 帧 | 方向 | 说明 |
|---|---|---|
| `fence.polygon.get` | C→S | 读取多边形围栏 |
| `fence.polygon.set` | C→S | 写入（缺 return point 时取顶点质心） |
| `fence.polygon.clear` | C→S | 清空 |
| `fence.polygon` | S→C | `return_point`（可为 null）、`vertices` |
| `fence.progress` | S→C | `dir`、`stage`、`received`、`total` |
| `fence.error` | S→C | `code`（busy/bad_request/rejected/timeout/disconnected 等）、`message` |

```json
{ "type": "fence.polygon.set",
  "return_point": { "lat": 47.001, "lon": 8.001 },
  "vertices": [
    { "lat": 47.0, "lon": 8.0 }, { "lat": 47.0, "lon": 8.002 }, { "lat": 47.002, "lon": 8.002 }
  ] }
```

写入完成后还需 `FENCE_TYPE` 勾选「多边形水平围栏」（bit1）并打开 `FENCE_ENABLE`，
否则点存进去了但不会生效。

## 6. 已知限制

* 这里实现的是 4.x 的 `FENCE_POINT` **兼容协议**，只支持单个包含多边形 + return point，
  不支持排除区（keep-out）或高级围栏；高级围栏走 `MAV_MISSION_TYPE_FENCE` 任务协议。
* 4.x 同时支持任务协议写围栏；兼容协议在 4.5 仍可用（`AC_POLYFENCE_FENCE_POINT_PROTOCOL_SUPPORT`）。

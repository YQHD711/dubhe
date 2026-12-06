# 参数通道协议 v1（控制面）

> 参数**不走**数据面的定长二进制帧（`proto/frames.md` §1）——那是给 20–50 Hz 遥测的。
> 参数是低频、大体积、带元数据，走 JSON 控制帧，复用同一条 WebSocket。
>
> 只有 Lead 能改这个文件；改动必须升版本并同步 `crates/server`、`crates/params`、`web/src/panels/params`。

---

## 1. 客户端 → 服务端

### `params.list` —— 请求全量参数（含元数据与当前值）
```json
{ "type": "params.list" }
```

### `params.search` —— 只请求匹配的元数据（大数据量时用）
```json
{ "type": "params.search", "q": "ATC_RAT_", "limit": 200 }
```

### `params.set` —— 写入（**阶段 2 才启用**，阶段 1 服务端必须直接回 `forbidden`）
```json
{ "type": "params.set", "name": "ATC_RAT_RLL_P", "value": 0.15 }
```

---

## 2. 服务端 → 客户端

### `params.progress` —— 拉取进度（1 Hz 或每 100 条）
```json
{ "type": "params.progress", "received": 1234, "total": 2800, "stage": "fetching" }
```
`stage`: `fetching` | `retrying` | `done`

### `params.meta` —— 元数据分页（每条 ≤ 200 个参数，避免单帧过大）
```json
{ "type": "params.meta", "page": 0, "pages": 14, "items": [
  { "name": "ATC_RAT_RLL_P",
    "vehicle": "ArduCopter",
    "human_name": "Roll axis rate controller P gain",
    "documentation": "...",
    "user": "Standard",
    "units": "",
    "range": [0.0, 0.5],
    "increment": 0.005,
    "bitmask": [],
    "values": [] } ] }
```

### `params.values` —— 当前值（可增量）
```json
{ "type": "params.values", "items": [
  { "name": "ATC_RAT_RLL_P", "value": 0.135, "type": 9, "index": 0, "count": 2800 } ] }
```
`type` 是 `MAV_PARAM_TYPE`（9 = REAL32）。值为 **f32**，展示层按 `increment` 决定小数位。

### `params.error`
```json
{ "type": "params.error", "code": "forbidden|timeout|bad_request", "message": "..." }
```

---

## 3. 规则

1. **没有元数据的参数也必须列出**（`meta: null` 或字段全空），用通用渲染，只显示名字和值。
   —— PITFALLS D4：元数据里没有的参数不能套用别的参数的范围校验。
2. **单位与范围来自 pdef.xml，不是猜的**；pdef 里没有就留空。
3. 位掩码（`bitmask` 非空）必须按位编辑，不能当普通整数（PITFALLS D2）。
4. 多实例参数（`BATT2_`、`INS3_`）在 UI 上必须带实例号（PITFALLS D3）。
5. 搜索在**服务端**做（索引已建），客户端不要下载全量再本地过滤 —— 2800 条元数据约 1.5 MB JSON，
   在 iPad 上是明显负担。
6. 阶段 1 服务端对 `params.set` 一律回 `{"code":"forbidden"}`，直到阶段 2 的写通道就绪。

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

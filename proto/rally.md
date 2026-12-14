# Rally（集结点）协议

> 状态：**协议与状态机已实现**（`crates/mission/src/rally.rs`，10 条单测）。
> 服务端帧（`rally.*`）与前端面板尚未接线，等 P0 的并行开发落地后补。
> MAVLink 侧：`RALLY_POINT` #175 / `RALLY_FETCH_POINT` #176（ardupilotmega 方言）。

## 1. 为什么单独一份契约

集结点（Rally Point）是 ArduPilot 的失效保护落点：主任务失控或触发 failsafe 时，
飞控就近选择集结点降落。它**不是航点**，不在任务里，走的是独立的消息对：

| | 任务 | 围栏 | Rally |
|---|---|---|---|
| 上传方向 | 飞控逐条来要 | 我们主动推 | 我们主动推 |
| 确认方式 | `MISSION_ACK` 终结 | 点原样回显 | 点原样回显 |
| `idx` 起点 | 0 | **1**（0 留给 return point） | **0** |
| 清空方式 | 上传 0 条 | 推 0 条 | `count = 0` 的一条 |

`idx` 起点和清空方式都跟围栏不一样，抄错的表现分别是「第一个点永远传不上去」
和「点了清空却没清」。

## 2. 点结构

对应 `RALLY_POINT` 的字段，链路上与 JS 侧同名：

| 字段 | 类型 | 单位 | 说明 |
|---|---|---|---|
| `lat` | f64 | 度 | 链路上是 degE7 的 i32，进出都转换 |
| `lng` | f64 | 度 | 同上 |
| `alt` | i16 | 米 | 中转/盘旋高度，**相对 home** |
| `break_alt` | i16 | 米 | 断点高度，相对 home |
| `land_dir` | u16 | 厘度 | 降落朝向 0–35999；负角度要归一（-10° → 35000） |
| `flags` | u8 | 位掩码 | 见下 |

`flags` 位：

| 值 | 名称 | 含义 |
|---|---|---|
| 1 | `FAVORABLE_WIND` | 顺风降落，飞控据此选进近方向 |
| 2 | `LAND_APPROACH` | 固定翼式进近（多旋翼忽略） |
| 4 | `ALT_FRAME_AGL` | 高度按离地（AGL）而不是相对 home |

## 3. 下载

协议没有「总条数」消息，**总数只能从 0 号回执的 `count` 字段读出**：

```
GCS → RALLY_FETCH_POINT idx=0
FC  → RALLY_POINT idx=0 count=N ...
   ├─ N == 0 → 结束（飞控没有集结点）
   └─ N > 0  → GCS 依次 FETCH 1 .. N-1
```

两个必须守住的点：

* `count == 0` 要**立刻结束**。不结束就会继续问 1..255 号，每个都超时重传三次，
  用户要等十几分钟才看到「空」。
* 回执 `idx` 与期望不符时记错但**不推进**。乱序在这里不致命（多问一次即可），
  真正的伤害是把别人的点当成自己的存进去。

超时重传上限 3 次（`MAX_RETRIES`），飞控对重复 `FETCH` 是幂等的。

## 4. 上传

```
GCS → RALLY_POINT idx=0 count=N (点)
FC  → RALLY_POINT idx=0 count=N (回显)   ← 收到才算这一条成功
GCS → RALLY_POINT idx=1 count=N ...
...
```

* 点数为 0 时**不允许**用上传表达「清空」，走 §5。空上传什么都不做，
  用户会以为清了其实没清。
* 上限 255（`count` 是 u8）。
* 飞控回显的 `count` 与本地上传数不符时**直接判失败**：飞控按自己的 count 存，
  多出来的点会被静默丢掉，与其「看起来成功」不如明确报错。

## 5. 清空

一条 `RALLY_POINT`，`count = 0`。不需要逐条删除，也就不存在「删到一半断了」的中间态。

## 6. 状态机接口（`mission::rally`）

```rust
// 下载
let mut d = Downloader::new();
let tx = d.start();                       // Fetch { idx: 0 }
let tx = d.on_message(msg)?;              // Option<RallyTx>：None = 完成
let tx = d.on_timeout();                  // 重传，超过上限返回 None 并置 Failed
d.points(); d.progress(); d.state(); d.error();

// 上传
let mut u = Uploader::new(points);
let tx = u.start()?;                      // 空列表 / >255 在这里就拒掉
let tx = u.on_message(msg)?;
u.on_timeout();

// 清空
let tx = rally::clear();                  // RallyTx::Clear
```

失败一律带**人能读懂的原因**（`error()`），不做静默兜底 —— 与 `transfer.rs`、
`fence.rs` 同一套纪律。

## 7. 与飞控行为的核对清单（真机/SITL 待验）

以下三条是从协议文档与 ArduPilot 实现推出来的，**尚未在 SITL 上跑过**，
接线时必须逐条验证：

1. 空列表时 `FETCH idx=0` 是否回 `count=0`（而不是不回）；
2. 上传时飞控是否**原样回显**每个点（围栏是回显的，Rally 按同一套 `handle_rally_point` 推测）；
3. `count=0` 是否真的清空（`RALLY_POINT` 的 count 字段在 AP 里同时充当「总数」与「清空信号」）。

验证方式：`cargo run -p gcsd --example fence_probe` 的同类探针（Rally 版待写），
或 SITL + MAVProxy 的 `rally` 模块交叉核对。

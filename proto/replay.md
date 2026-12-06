# 回放时间轴通道 v1（控制面）

> 仅在 `gcsd --source mcap:<file>`（回放模式）下可用。
> live 模式下所有 `replay.*` 请求一律回 `{"type":"error","code":"not_replay"}`。
>
> 只有 Lead 能改这个文件；改动升版本并同步 `crates/server/src/replay_ctl.rs` 与 `web/src/studio/**`。

---

## 1. 客户端 → 服务端

| 帧 | 含义 |
|---|---|
| `{"type":"replay.info"}` | 查询时长/位置/倍速/帧数 |
| `{"type":"replay.play"}` | 开始播放（若已在末尾则**从头重播**） |
| `{"type":"replay.pause"}` | 暂停 |
| `{"type":"replay.seek","t":12.5}` | 跳到第 12.5 秒（秒，浮点；会被夹到 `[0, duration]`） |
| `{"type":"replay.rate","rate":2.0}` | 倍速，夹到 `[0.1, 8.0]` |

## 2. 服务端 → 客户端

### `replay.info`
```json
{ "type": "replay.info", "duration_s": 7.8, "position_s": 0, "playing": false, "rate": 1.0, "frames": 79 }
```

### `replay.state` —— 任何控制操作后的即时回执
```json
{ "type": "replay.state", "playing": true, "position_s": 3.21, "rate": 2.0 }
```

> **字段名是 `t`，不是 `position_s`**（2026-12-06 修正）。实现读 `t`（秒），前端也发 `t`；
> 本文档曾误写成 `position_s`，导致按文档写探针的人**所有 seek 都被当成 t=0**。

### `replay.state` —— seek / rate 的即时回执

```json
{ "type": "replay.state", "playing": false, "position_s": 4.02, "rate": 1.0 }
```

### `replay.progress` —— 1 Hz 心跳
```json
{ "type": "replay.progress", "position_s": 4.02, "duration_s": 7.8, "playing": true, "rate": 2.0 }
```

## 3. 规则

1. **数据帧不因回放改变**。回放与 live 走同一套定长二进制帧（`frames.md`），
   前端面板不知道数据源是什么——这是 `--record` / `--source mcap:` 能闭环的原因。
2. **seek 是"下一次循环生效"**：服务端每 10 ms 推进一次时钟，取走待处理的跳转并重定位索引。
   所以 seek 后可能有一帧的旧数据残留，前端不要假设"seek 请求与画面切换原子"。
3. **播到末尾自动暂停**（位置停在 `duration`）。再发 `replay.play` 会从头开始。
4. 暂停时**时钟不推进**，但数据帧仍可能因为 hub 的推送节奏再发一帧——前端应以
   `replay.progress` 的 `playing` 为准判断"画面该不该动"。
5. **`rate` 与 `position` 是服务端全局状态，跨连接保持**。新客户端连上来看的是
   当前正在播/暂停的位置，不是从头开始。这是刻意的（多人围观同一段回放时应该看到同一画面），
   但意味着"新连接默认从头播"是不成立的假设——前端必须以 `replay.info` 的返回为准。
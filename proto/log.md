# 日志分析通道 v1（控制面）

> 阶段 4。把 `crates/logparse`（DataFlash）与 MCAP 解析结果送到前端曲线/回放面板。
>
> 只有 Lead 能改这个文件。

---

## 1. 客户端 → 服务端

### `log.list` —— 列出可解析的日志
```json
{ "type": "log.list" }
```

### `log.open` —— 解析并缓存一个日志
```json
{ "type": "log.open", "path": "sample.bin" }
```
`path` 是**相对路径**，只允许在服务端配置的日志目录（默认 `data/logs`）内。
**绝对路径与 `..` 一律拒绝** —— 这是唯一可能的目录穿越点。

### `log.series` —— 取几条曲线
```json
{ "type": "log.series", "msg": "ATT", "fields": ["Roll", "Pitch"], "max_points": 2000 }
```
字段名**大小写不敏感**（DataFlash 里是 `Roll`，用户可能输入 `roll`）。

### `log.close`
```json
{ "type": "log.close" }
```

## 2. 服务端 → 客户端

### `log.files`
```json
{ "type": "log.files", "files": [ { "name": "sample.bin", "size": 3887104, "mtime": 1796000000 } ] }
```

### `log.opened` —— 解析摘要
```json
{ "type": "log.opened",
  "path": "sample.bin",
  "records": 93772,
  "formats": 187,
  "kinds": 65,
  "parse_ms": 40,
  "messages": [ { "name": "ATT", "count": 1310, "fields": ["TimeUS","DesRoll","Roll"] } ],
  "truncated_tail": true }
```
`truncated_tail` 表示文件末尾有掉电截断（**正常现象**，不是解析失败，见 PITFALLS A8）。

### `log.series.data`
```json
{ "type": "log.series.data", "msg": "ATT",
  "series": [ { "field": "Roll", "points": [[110377000, 0.13], [110477000, -0.27]] } ],
  "downsampled": true }
```
- `points` 是 `[time_us, value]`，time_us 是 DataFlash 的 `TimeUS`（开机微秒）
- `downsampled` 为真表示按 `max_points` 抽稀过

### `log.error`
```json
{ "type": "log.error", "code": "not_found|denied|bad_format|busy", "message": "..." }
```

## 3. 规则

1. **路径白名单**：只接受相对路径，解析后必须仍在日志目录内（canonicalize 后比较前缀）。
   任何绝对路径、`..`、符号链接逃逸一律 `denied`。
2. **一次只缓存一个日志**。`log.open` 新文件会替换旧的（用户是在分析，不是比对）。
3. **解析放阻塞线程**（`spawn_blocking`）：4 MB 文件 40 ms，放 async 线程里会卡住整个 WS。
4. **抽稀按像素列取 min/max**（与 Plot 面板一致），不要等间隔抽样 —— 那会抹平尖峰。
5. 回放模式（`--source mcap:`）也能用日志通道：两者互不干扰（回放是遥测源，日志是文件分析）。

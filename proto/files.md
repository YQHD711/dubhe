# 应用数据文件管理（`files.*`）

文件管理面板（`files`）与统一导出共用这一套接口。**客户端只能传目录类别 `root`（白名单 id）与文件名，不能传路径**——所有文件名在服务端经 `sanitize_name` 消毒，并在 `canonicalize` 后校验直接父目录仍是根目录（防 `..`、绝对路径与符号链接逃逸）。

## 1. 白名单根目录

| root | 位置 | 形态 | 上传扩展名 | 说明 |
|---|---|---|---|---|
| `logs` | `<data_dir>/logs`（`--log-dir` 优先） | 逐文件 | `.bin/.ulg/.tlog/.mcap` | 日志分析目录；列表带 `open`（正在解析），不可删除/改名/清理 |
| `firmware` | `<data_dir>/firmware` | 逐文件 | `.apj/.px4/.bin/.fw` | 固件缓存与用户导入固件 |
| `exports` | `<data_dir>/exports` | 逐文件 | 任意合法文件名 | 统一导出副本（见 §4） |
| `tiles` | `<data_dir>/tiles` | 聚合 | — | 只统计数量/体积（可上万文件），支持按天数清理或整体清空 |

没有 `data_dir`（如测试或 core 档未传）时只启用 `logs`。

## 2. WebSocket 命令与帧

列表、删除、清理、重命名走主 `/ws` 的 JSON 控制帧（需要与其它命令相同的鉴权）。

### `files.list`

请求：`{ "type": "files.list" }`

应答 `files.list`：

```json
{
  "type": "files.list",
  "roots": [
    {
      "id": "logs",
      "label": "日志",
      "path": "G:\\\\RGCS\\\\nextgcs\\\\data\\\\logs",
      "exists": true,
      "writable": true,
      "aggregate": false,
      "count": 32,
      "bytes": 134217728,
      "entries": [
        { "name": "flight.bin", "size": 123456, "mtime": 1766000000000, "ext": "bin", "open": false }
      ]
    }
  ]
}
```

`entries` 仅对逐文件根返回，按 `mtime` 降序最多 2000 条（`count`/`bytes` 始终是整目录统计）；`mtime` 是 Unix 毫秒。

### `files.delete`

请求：`{ "type": "files.delete", "root": "logs", "names": ["a.bin", "b.bin"] }`

应答 `files.deleted`（部分失败不整体失败）：

```json
{
  "type": "files.deleted",
  "root": "logs",
  "removed": ["a.bin"],
  "failed": [{ "name": "b.bin", "reason": "正在解析当前日志，先关闭再删除" }],
  "freed": 123456
}
```

只允许逐文件根（`tiles` 返回 `files.error`）。正在解析的日志（`logs` 根的 `open: true`）会被拒绝。

### `files.clean`

请求：`{ "type": "files.clean", "root": "logs", "days": 30 }`

- 逐文件根：`days` 必须在 1–3650；只删修改时间早于「现在 − days 天」的普通文件，跳过正在解析的日志。
- 聚合根（`tiles`）：`days` 允许 0–3650；`days: 0` 表示清空全部缓存文件。

应答 `files.cleaned`：

```json
{
  "type": "files.cleaned",
  "root": "tiles",
  "days": 0,
  "removed": 8490,
  "freed": 121634816,
  "failed": []
}
```

### `files.rename`

请求：`{ "type": "files.rename", "root": "logs", "from": "a.bin", "to": "b.bin" }`

应答 `files.renamed`：

```json
{ "type": "files.renamed", "root": "logs", "from": "a.bin", "to": "b.bin" }
```

约束：仅逐文件根；扩展名必须保持不变（日志按内容魔数分类，但扩展名决定导入白名单）；目标已存在返回冲突；正在解析的日志拒绝重命名。

### `log.rename`（日志面板便捷入口）

请求：`{ "type": "log.rename", "from": "a.bin", "to": "b.bin" }`（等价于 `files.rename` 的 `root: "logs"`）。

- 成功应答 `log.renamed`：`{ "type": "log.renamed", "from": "a.bin", "to": "b.bin" }`
- 失败应答 `log.error`：`{ "type": "log.error", "code": "conflict|not_found|bad_request", "message": "…" }`

### `files.error`

任何 `files.*` 操作失败（或参数非法）返回：

```json
{ "type": "files.error", "code": "bad_request", "message": "文件名不合法" }
```

`code` 取 `bad_request` / `not_found` / `conflict` / `internal`。

## 3. HTTP 上传与下载

鉴权口径与 `/logs/import` 一致：回环来源放行；非回环请求必须带正确的 `token`（与 `--token` 相同，query 参数）。

### `POST /files/upload?root=<id>&name=<文件名>[&token=…]`

请求体是**原始字节**（不是 multipart），上限 512 MB。`root=logs` 时复用 `log_ws::import_file`（扩展名白名单 + 写后魔数嗅探）；其它逐文件根走通用写入（唯一临时文件写完后以不覆盖方式原子创建目标，自动创建目录）。通用写入目标同名时返回 409，现有文件保持不变。日志导入沿用 `/logs/import` 的同名处理规则。聚合根拒绝上传。

成功应答：

```json
{ "ok": true, "root": "exports", "name": "mission.kml", "size": 2048, "path": "G:\\\\RGCS\\\\nextgcs\\\\data\\\\exports\\\\mission.kml" }
```

失败：`{ "ok": false, "error": "…" }`，通用写入 HTTP 状态 400/403/409/413/500；日志导入规则见 `proto/log.md`。

### `GET /files/download?root=<id>&name=<文件名>[&token=…]`

仅逐文件根；额外允许 `root=qgc`（只读下载 `QGroundControl/Logs` 里的 `.ulg` / `.bin`，与只读接入口径一致）。返回 `application/octet-stream`，`Content-Disposition: attachment` 同时带 ASCII 兜底名与 RFC 5987 UTF-8 名（支持中文文件名）。只允许下载普通文件；路径越界/不存在分别返回 400/404。

## 4. 统一导出（`web/src/lib/fileDownload.ts`）

所有面板导出（任务 KML / QGC `.plan` / MP `.waypoints`、参数备份、分析报告、曲线 CSV、OSD 配置、视频截图、布局 JSON）统一走 `downloadBlob` / `downloadText`：

1. 照旧触发浏览器下载（`blob:` + `<a download>`）；
2. **同时**把同一份 Blob 写到服务端 `data/exports/<文件名>`（`POST /files/upload?root=exports`，尽力而为，失败只在控制台告警）。

这样在桌面壳（Tauri WebView）或部分 Android WebView 拦截 `blob:` 下载时，文件仍可在「文件管理」面板的「导出文件」里找到并再次下载；局域网设备导出时文件落在主机 `data/exports`。

## 5. 日志面板文件页增强

- **拖拽导入**：把 `.bin` / `.ulg` / `.tlog` / `.mcap` 拖到日志面板侧栏任意位置即可导入（POST `/logs/import`）。
- **筛选与导出**：按修改时间（近 7/30/90 天）与最小体积（≥100 KB / 1 MB / 10 MB）筛选；选中后「导出所选」逐个调用 `/files/download`（`logs` 或只读 `qgc` 根）。
- **重命名**：本机日志目录里单条选中且未打开时可改名（`log.rename`）。

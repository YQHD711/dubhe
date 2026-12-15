# OSD 屏幕协议（`osd.*`）

> 原生实现 ArduPilot `OSDParamScreenEditor` 的效果：OSD5/OSD6 的 18 个可调参数槽位。Rust 后端（`crates/server/src/osd.rs`）+ Svelte 面板（`OsdPanel.svelte` / `osdFeed.ts`）；不依赖浏览器 WebSerial，不内嵌 WebTools。

## 0. 槽位与参数

- 槽位键 `5:1`…`5:9`、`6:1`…`6:9`；屏幕 5/6 各 9 个。
- 飞控参数：`OSD{screen}_PARAM{index}_{EN,MIN,MAX,INCR,TYPE,KEY,IDX,GRP,X,Y}`。编辑器管理 `name/min/max/increment/enabled/config_type/source`；`KEY/IDX/GRP/X/Y` 不读写（由飞控维护）。
- 机型 `Plane | Copter | Rover`（默认 Plane）；元数据来自 `osd_meta.json`（ArduPilot pdef / WebTools `*_params.json` 精简为 `[name, low, high, inc]`）。
- 离线：JSON 项目 `{format:1, vehicle, slots:{...}}` 与 WebTools `ardupilot_osd_config.json` 双向兼容；`.param` 仅含 `OSD[56]_PARAM[1-9]_(EN|MIN|MAX|INCR)`。

## 1. 命令（WS，需先 auth）

| 命令 | 字段 | 说明 |
|---|---|---|
| `osd.get` | — | 可用性 + 上次读/写快照 |
| `osd.meta` | `vehicle` | 返回该机型参数元数据 |
| `osd.set` | `project` 或 `{vehicle, slots}` | 离线规范化/校验（不写飞控） |
| `osd.read` | `req_id` | 经 RGCS 链路：参数列表 → 逐槽 `OSD_PARAM_SHOW_CONFIG` → `EN`；建立写入基线 |
| `osd.write` | `req_id, read_id, confirm:true, slots` | 只写与基线不同的槽位；显式确认；整批预校验；逐槽回读校验 |

## 2. 响应帧

```jsonc
{"type":"osd.state","available":true,"read_id":"osd-read-1"|null,"baseline_ready":true,"baseline_keys":["5:1",...],"vehicle":"Copter"|null,"slots":{...}|null,"fc_param_count":6}
{"type":"osd.meta","vehicle":"Copter","params":[["NAME",low|null,high|null,inc|null],...]}
{"type":"osd.project","ok":true,"project":{...},"errors":[...],"warnings":[...]}
{"type":"osd.queued","op":"read|write","req_id":"..."}
{"type":"osd.progress","req_id":"...","op":"read|write","stage":"params|slots|writing","done":0,"total":18}
{"type":"osd.read.result","req_id":"...","ok":true,"read_id":"..."|null,"baseline_ready":true,"baseline_keys":[...],"vehicle":"Copter","slots":{...},"fc_param_count":6,"warnings":[],"errors":[]}
{"type":"osd.write.result","req_id":"...","ok":true,"read_id":"osd-read-2","baseline_keys":[...],"written":["5:1",...],"slots":{...},"warnings":[]}
{"type":"osd.error","req_id":"...","op":"read|write","code":"...","message":"..."}
```

槽位形状：`{name,min,max,increment,config_type,enabled,source,current?,en_unknown?}`。`osd.error.code`：`no_heartbeat`、`no_reply`、`not_read`、`stale`、`busy`、`not_supported`、`bad_request`、`not_confirmed`、`write_failed`、`disconnected`。

## 3. 链路行为（与 WebTools usb.js 对齐）

- **Read**：`PARAM_REQUEST_LIST`（30 s 上限；收齐/稳定即止）→ 逐槽 `OSD_PARAM_SHOW_CONFIG`（2600 ms）→ `EN`（参数表无则 `PARAM_REQUEST_READ`）→ 建立 `read_id` 基线。全部槽失败回 `osd.error no_reply`；部分失败保留旧值并仅将成功槽入基线；`en_unknown` 槽不进基线、不写。
- **Write**：要求 `read_id` 为当前基线且 `confirm === true`；只写差异槽；整批预校验（启用槽：name 非空且存在于参数表、范围合法；禁用槽：`EN` 存在）后才发第一帧。启用槽：`OSD_PARAM_CONFIG(11033)` → 成功 → `PARAM_SET EN=1` → `SHOW_CONFIG` 回读；禁用槽：`PARAM_SET EN=0` → `PARAM_REQUEST_READ` 回读 EN=0。失败立即中止并作废基线；成功后刷新 `read_id`。
- 断链/新链路：中止在途操作、作废基线；必须重新心跳 + Read。不自动写、不设置 `OSD5_ENABLE/OSD6_ENABLE`。
- 使用 MAVLink 消息：`OSD_PARAM_CONFIG` 11033、`OSD_PARAM_CONFIG_REPLY` 11034、`OSD_PARAM_SHOW_CONFIG` 11035、`OSD_PARAM_SHOW_CONFIG_REPLY` 11036，以及 `PARAM_REQUEST_LIST/VALUE/REQUEST_READ/SET`。

## 4. 验证状态（2026-12-15）

- `cargo test -p server osd::`：23 passed（模型/离线转换/状态机/协议/超时/断链/回读失败/陈旧基线）。
- mock 飞控 + 真实 gcsd + 真实 WebSocket：`osd.read → osd.write → 回读 → osd.get` E2E PASS；`stale`/`not_confirmed` 等拒绝路径覆盖。
- **未验证**：真机/SITL 上的 OSD_PARAM_* 行为、EN 副作用、typed 槽范围、参数名截断；默认 standard/extended 同时拉取参数列表的并发场景；面板离线 TS 逻辑无独立单测（镜像 Rust）。真机写入前请确认未解锁并备份 JSON。

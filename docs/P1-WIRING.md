# P1 第二梯队：完成状态与接线记录

> 背景：P0（第一梯队）与 P1 由两条并行开发线同时推进，共用同一棵工作树。
> P1 第一轮只落了新文件；之后 P0 提交完毕，接线由第二批完成。
>
> 日期：2026-12-14　状态：**本文件列出的各项均已接线并有测试覆盖**（见各节「最终状态」）。

---

## 1. Rally 集结点（GAP 3.2）—— ✅ 已完成

**已落**

| 文件 | 内容 |
|---|---|
| `crates/mission/src/rally.rs` | 下载/上传状态机 + 点结构 + 厘度归一 |
| `crates/gcsd/src/rally_link.rs` | `RALLY_POINT`/`RALLY_FETCH_POINT` ↔ `rally::RallyMsg/RallyTx` |
| `crates/server/src/rally_cmd.rs` | `RallyCmd { Download, Upload(Vec<RallyPoint>), Clear }` |
| `web/src/studio/rallyFeed.ts` + `RallyPanel.svelte` | 前端状态、请求与面板（已在 `registry.ts` 注册） |
| `proto/rally.md` | 协议契约：idx 从 0、`count=0` 即清空、总数只能从 0 号回执读出 |

**最终状态**：`rally.get` / `rally.upload` / `rally.clear` 三条帧 + `rally.points` 广播已接通；
`gcsd` 的 `rally_link` 与 `server` 的 `rally_cmd` 均有单测。面板已进「规划」预设与「链路诊断」。

**接线时要注意的协议事实**（`proto/rally.md` §7）

- `lat/lng` 走 `mission::deg_to_int32` / `int32_to_deg`（向零截断，见 PITFALLS B1）；
- `land_dir` 已是 u16 厘度，不要再乘 100；
- `flags` 在方言里是普通枚举 `RallyFlags`（不是位掩码），本站只支持单值 1/2/4；
  下载遇到 `ALT_FRAME`(24) 等不支持的变体会丢弃该点并报 `rally.error`（`unsupported`），
  不近似成 `ALT_FRAME_VALID`(4)。

---

## 2. MAVLink Console（GAP 5.1）—— ✅ 已完成

**已落**

| 文件 | 内容 |
|---|---|
| `crates/gcsd/src/console_link.rs` | 全命令透传排队 + 70 字节分片 + 输出缓冲 + ANSI 剥离（不做白名单、不做二次确认） |
| `web/src/studio/panels/ConsolePanel.svelte` | 单行输入 + 等宽输出 + 快捷命令 + 离线禁用 |
| `proto/console.md` | 帧契约：`console.exec` / `console.clear` ↔ `console.output` / `console.sent` / `console.denied` / `console.error` |

**透传终端**：`SERIAL_CONTROL` 直通 nsh。按用户要求，控制台支持全部命令、不做白名单：
只读诊断、`param set`、`reboot`、`format`、带 `;` `|` `>` 的组合命令都原样下发，不需要二次确认。
服务端只拒绝空命令与待发送队列已满（`MAX_PENDING = 4096` 字节）。

**最终状态**：收发于 `gcsd` pump（`SERIAL_CONTROL_DEV_SHELL(10)`，`flags = RESPOND | EXCLUSIVE`）；
`console.exec` 经 `hub` 到前端。被拒原因原样展示给用户。面板已收进「链路诊断」预设。

---

## 3. 多边形围栏（GAP 3.1）—— ✅ 已完成

**已落**：`crates/mission/src/fence.rs`、`crates/gcsd/src/fence_link.rs`、
`crates/server/src/fence_cmd.rs`、`web/src/studio/fenceFeed.ts` + `FencePanel.svelte`、`proto/fence.md`。

**探针结论的更正**（原先记的是猜测，已对照 ArduPilot 4.6.0-beta1 源码否决）：

`libraries/AC_Fence/AC_PolyFence_loader.cpp::handle_msg_fence_point`：

1. `_total != 0 && _total < 5` → `Invalid FENCE_TOTAL` 直接 return；
2. `packet.count != _total` → `Invalid fence point, bad count (… vs …)`；
3. `packet.idx >= _total` → `index past total`。

`AC_PolyFence_loader` 里 `FENCE_TOTAL` 是"顶点数 + 两个闭合点（return point / 收尾点）"，
3 个顶点的三角形 total 就是 5。旧探针推 4 个点，正好 4 < 5，被第 1 条挡住 ——
**不是协议走不通，是 off-by-two**。

**正确流程**（`mission::fence` 实现）：`FENCE_TOTAL = 顶点数 + 2`（≥5）→ `PARAM_SET` 写
`FENCE_TOTAL` → 等本飞控连续两次 `PARAM_VALUE` 回读一致 → 逐点推 `FENCE_POINT`（每条
`count` 都带这个总数，`send().await` 入队，每 100 ms 一条）。清空是把 `FENCE_TOTAL` 写成 0
并等两次一致回读。

**完成语义与局限**：`FENCE_POINT` 没有飞控回执，`fence.progress` 的 `done` 只表示「全部点
已交给本地发送队列」，**不是飞控确认已接收或已落盘**；实现也不自动回读 `FENCE_TOTAL` 或
抽查点位。最后一个点发出后的同一 tick 不会广播 `done`，下一个 tick 确认无剩余点才广播。
入队后的丢帧无法发现，写入后仍需设置 `FENCE_TYPE`/`FENCE_ENABLE`；需要核对时由用户重新
读取围栏自行比对。

`crates/gcsd/examples/fence_probe.rs` 的尾部注释已同步更正。

---

## 4. 机载日志目录 / 删除（GAP 4.2）—— ✅ 已完成

**已落**：`crates/gcsd/src/mavftp.rs`、`crates/gcsd/src/log_link.rs`、`crates/server/src/log_remote.rs`、
`proto/log.md`、前端 `logFeed.ts` + `LogPanel.svelte` 的「机载」页签。

**MAVFTP 协议要点**（已对照 ArduPilot `libraries/GCS_MAVLink/GCS_FTP.cpp` 与 PX4 源码核实）：

- `ListDirectory`(3) / `OpenFileRO`(4) / `CreateFile`(6) / `RemoveFile`(8) / `RemoveDirectory`(10)：
  ArduPilot 对路径类请求校验 `strnlen(data) == request.size && request.size != 0`，
  所以 **`size` 必须等于路径字节数、不含结尾 NUL**（多算 NUL 会被 NAK 3 `InvalidDataSize`）。
  PX4 用 `_data_as_cstring` 看 NUL 结尾，同一口径合法。`mavftp::encode_path` 统一了这一处。
- `RemoveFile` 不需要先开 session；成功回 ACK（size 0），失败回 NAK，`data[0]` 是错误码
  （Fail=1, FailErrno=2, InvalidDataSize=3, InvalidSession=4, NoSessionsAvailable=5,
  EndOfFile=6, UnknownCommand=7, FileExists=8, FileProtected=9, FileNotFound=10）。
- 超时重发用**同一个 seq**：ArduPilot 对重复 `(seq, session)` 重请求会原样重发上一条应答，
  不会把删除做两遍（实现里 `ERASE_SEQ = 1`）。
- 路径白名单：ArduPilot 只接受 `/APM/LOGS/<8位数字>.BIN`；PX4 只接受 `@MAV_LOG/` 下的 `.ulg/.bin`。
- 只有 ACK 才把条目从列表移除；NAK / 超时 / `log.error` 都保留条目并显示原因。

**改名说明**：原计划新建 `RemoteLogPanel.svelte`，实际并进了 `LogPanel.svelte` 的「机载」页签
（P0 已提交，共享文件不再冲突），删除后条目立即从列表消失。

---

## 5. 本轮补上的两项（原先与 P0 共享文件而推迟）—— ✅ 已完成

| 项 | 落点 |
|---|---|
| 任务模板（GAP 3.7） | Rust `crates/mission/src/template.rs`（7 个模板：环绕/区域测绘蛇形/走廊扫描/结构立面环绕/矩形/转场/两点，按机型筛选、参数校验与几何生成；本轮新增 `copter_corridor` 走廊扫描、`copter_structure` 结构立面环绕，`copter_grid` 新增 `angle_deg` 扫描方向以支持任意朝向蛇形）；`server` 的 `mission.templates` / `mission.template.apply`；前端 `missionFeed.ts` + `MapPanel.svelte`「模板」弹层（动态渲染模板列表与全部参数） |
| Log Viewer 参数变化 tab（GAP 4.1） | Rust `crates/logparse/src/params.rs`（DataFlash `PARM` / tlog `PARAM_VALUE` / ULog `P` 三种来源，相邻同值去重）；`server` 的 `log.params`；前端 `logFeed.ts` + `LogPanel.svelte`「参数」页签（搜索、只看改过、`→` 值变化链） |

GPS 轨迹地图视图（GAP 4.1 的另一半）此前已由 `log.track` + `log_ws::track` + `MapPanel` 实现，
本轮未改。

**顺带修的两个既有 bug**

1. `mavftp` 路径类请求的 `size` 原先含结尾 NUL（`data.len()`），在 ArduPilot 上会被 NAK 3 ——
   新增 `encode_path` 并用单测 `path_requests_size_excludes_nul_terminator` 锁住。
2. 前端 `parseControlFrame` 的 `switch` 漏了 `mission.stats.result` / `mission.transform.result` /
   `mission.export.result` / `mission.import.result` / `mission.template.result` 五个 case，
   全部落进 `default` 降级成 `unknown`；已加 `MissionPassthroughFrame` 透传，并补了回归测试。

---

## 6. 如何验证

```bash
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --all -- --check
pnpm --dir web check
pnpm --dir web lint
pnpm --dir web format:check
pnpm --dir web test
pnpm --dir web build
node scripts/check-proto-types.mjs
node scripts/check-frame-fields.mjs
node scripts/check-doc-counts.mjs
```

`scripts/check-raw-contract.mjs` 需要先起服务端并连上 WS，不属于静态门禁。

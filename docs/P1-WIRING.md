# P1 第二梯队：已完成 / 待接线清单

> 背景：P0（第一梯队）与 P1 由两条并行开发线同时推进，共用同一棵工作树。
> 为避免互相覆盖，P1 这一轮**只落新文件**，所有需要改共享文件
> （`crates/mission/src/lib.rs`、`crates/server/src/lib.rs`、`mission_cmd.rs`、
> `web/src/studio/registry.ts`、`MapPanel.svelte`、`LogPanel.svelte`）的接线
> 留到 P0 提交之后。
>
> 日期：2026-12-14

---

## 1. Rally 集结点（GAP 3.2）—— 协议层完成

**已落**

| 文件 | 内容 |
|---|---|
| `crates/mission/src/rally.rs` | 下载/上传状态机 + 点结构 + 厘度归一，**10 条单测全绿** |
| `proto/rally.md` | 协议契约：idx 从 0、`count=0` 即清空、总数只能从 0 号回执读出 |

**待接线（按依赖顺序）**

1. `crates/mission/src/lib.rs` 加一行 `pub mod rally;`
2. 新建 `crates/gcsd/src/rally_link.rs`：`RALLY_POINT`/`RALLY_FETCH_POINT` ↔ `rally::RallyMsg/RallyTx`
   - `lat/lng` 用 `mission::deg_to_int32` / `int32_to_deg`（**向零截断**，见 PITFALLS B1）
   - `land_dir` 已是 u16 厘度，不要再乘 100
   - `flags` 在方言里是 `RallyFlags` 位标志类型，需要 `bits() as u8` 与 `from_bits_truncate`
3. `crates/gcsd/src/lib.rs`：仿 `mission` 那段建 `rally` 命令通道 + `rally_idle` 超时 tick
4. `crates/server/src/rally_cmd.rs`：`RallyCmd { Download, Upload(Vec<RallyPoint>), Clear }`
5. `crates/server/src/lib.rs`：`rally.get` / `rally.upload` / `rally.clear` 三条帧 + `rally.points` 广播
6. `crates/server/src/hub.rs`：`set_rally` / `submit_rally`（仿 `set_mission`）
7. 前端：`web/src/studio/rallyFeed.ts` + `RallyPanel.svelte`，在 `registry.ts` 注册

**必须先验的三件事**（`proto/rally.md` §7）：空列表是否回 `count=0`、上传是否回显、
`count=0` 是否真清空。建议先写 `crates/gcsd/examples/rally_probe.rs`（照抄 `fence_probe.rs`）。

---

## 2. MAVLink Console（GAP 5.1）—— 守门逻辑完成

**已落**

| 文件 | 内容 |
|---|---|
| `crates/gcsd/src/console_link.rs` | 三档判定（Allow/NeedConfirm/Deny）+ 70 字节分片 + 输出环形缓冲 + ANSI 剥离，**12 条单测全绿** |

**为什么先做判定再做终端**：`SERIAL_CONTROL` 直通 nsh，一条 `param set` 能改掉解锁检查。
白名单是 allowlist（未知命令一律拒绝），且**必须**同时拒绝 shell 元字符 ——
否则 `status; param set ARMING_CHECK 0` 会绕过前缀判定（已有对应用例）。

**待接线**

1. `crates/gcsd/src/lib.rs` 加 `mod console_link;`
2. pump 里建 `console` 会话；每 100 ms tick 调 `next_chunk()` 发 `SERIAL_CONTROL`
   （`device = SERIAL_CONTROL_DEV_SHELL(10)`，`flags = RESPOND | EXCLUSIVE`，`timeout = 0`）
3. 入站 `SERIAL_CONTROL` 的 `data[0..count]` 喂 `on_rx()`
4. `crates/server/src/lib.rs`：`console.exec { cmd, confirm }` / `console.clear`，
   把 `on_rx` 的新增文本作为 `console.output` 推给订阅的客户端
5. 前端 `ConsolePanel.svelte`：单行输入 + 等宽输出 + `NeedConfirm` 弹二次确认
   （确认后重发同一命令并带 `confirm: true`）

**注意**：`Deny` 的原因文案要原样展示给用户 ——「命令不在白名单内」比「失败」有用得多。

---

## 3. 多边形围栏（GAP 3.1）—— 阻塞点已定位，待接线

**已有**：`crates/mission/src/fence.rs`（状态机 + 4 条单测）、
`crates/gcsd/examples/fence_probe.rs`（探针 + 现象记录）。

**探针结论**（`fence_probe.rs` 末尾）：ArduCopter SITL 4.x 对每个推来的点都回
`STATUSTEXT: Invalid FENCE_TOTAL`，但读回 `FENCE_TOTAL` 确实变成了推的点数。
两种写法（先设参数 / 不设参数）结果相同。推测 `handle_fence_point` 校验消息里的
`count` 是否等于飞控**当前**点数，首次上传必然不等。

**下一步（必须先做，否则后面全是死路）**

1. 读 ArduPilot 源码确认判据：`GCS_Common.cpp::handle_fence_point`（本机无源码，需联网取）
2. 若确认「不能通过 FENCE_POINT 改总数」，则改为：先 `PARAM_SET FENCE_TOTAL=N` →
   等 `PARAM_VALUE` 回显 → 再推点 → 最后读回 `FENCE_TOTAL` 与抽查 1 个点核对
3. 接线：`crates/gcsd/src/fence_link.rs` + `server` 的 `fence.upload` / `fence.get`
4. 前端：`FencePanel.svelte` 加多边形编辑（现有圆围栏是参数式，多边形要地图点选）

---

## 4. 机载日志目录 / 删除（GAP 4.2）—— 待做

**已有**：`crates/gcsd/src/mavftp.rs`（下载实现，日志导入链路在用）。

**待做**

1. `mavftp.rs` 补 `list_dir()`（`MAVFTP_OP_ListDirectory`）与 `remove()`（`MAVFTP_OP_TerminateSession`? 不，
   删除走 `MAVFTP_OP_RemoveFile`），解析返回的目录项（含大小、时间）
2. `crates/server/src/lib.rs`：`log.remote.list` / `log.remote.erase` 两条帧
   —— 注意 `proto/log.md` 里 `log.remote.*` 已有下载相关帧，命名要接上，别造第二套
3. 前端：**不要改 `LogPanel.svelte`**（P0 正在改日志排序/清理），新建
   `RemoteLogPanel.svelte`，P0 合并后再决定是否并进 LogPanel
4. 删除必须二次确认 + 展示文件名与大小（机上日志删了就没了）

---

## 5. 本轮**没动**的两项（与 P0 文件冲突）

| 项 | 冲突文件 | 原因 |
|---|---|---|
| 任务模板（GAP 3.7） | `MapPanel.svelte`、`missionFeed.ts` | P0 的 KML 导入导出与任务文件 Open/Save 正在改这两个文件 |
| Log Viewer 参数变化 tab + GPS 轨迹（GAP 4.1） | `LogPanel.svelte` | P0 的日志按日期/大小排序与自动清理正在改它 |

P0 合并后再做，届时可直接复用 `missionFeed.ts` 已有的 `onMissionResult` 订阅模式。

---

## 6. 如何验证本轮产物（模块尚未注册进 crate）

两个文件都刻意写成**零外部依赖**，可以脱离 crate 单独编译测试：

```bash
rustc --test --edition 2021 -o /tmp/rally_test.exe crates/mission/src/rally.rs && /tmp/rally_test.exe
rustc --test --edition 2021 -o /tmp/console_test.exe crates/gcsd/src/console_link.rs && /tmp/console_test.exe
```

期望：`10 passed` / `12 passed`。

注册进 crate 之后（第 1、2 节的第 1 步），改跑 `cargo test -p mission -p gcsd`，
届时这两组用例会自动并入现有 28 + 49 的计数。

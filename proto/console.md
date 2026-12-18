# MAVLink Console 协议

> 状态：全链路已接线（`gcsd::console_link` 透传 + `SERIAL_CONTROL` 收发 + `ConsolePanel`）。

## 1. 透传终端：不做命令白名单

`SERIAL_CONTROL`（#126）直通飞控 nsh/shell，没有语义、没有回执、没有撤销。
控制台与 QGC / Mission Planner 的 MAVLink Console 一样**不做命令白名单/黑名单**：
用户输入什么，就原样分片发给飞控。

* 只读诊断（`status` / `param show ...` / `dmesg` / `help` ...）放行；
* 改状态命令（`param set ...` / `reboot` / `format` / `erase` / `lua` / `script` ...）放行，**不需要二次确认**；
* 未知命令、带 `;` `|` `>` `$` 等 shell 元字符的组合命令、多行输入同样放行；
* 唯一会被拒绝的两种情况及命令内容无关：
  * 空命令（`trim()` 后为空）；
  * 待发送队列超过 `MAX_PENDING`（4096 字节）—— 回 `console.denied`，等飞控回显消化队列后可再发。
* 旧客户端在 `console.exec` 里附带的 `confirm` 字段被忽略（不再有 `console.need_confirm` 帧）。

> 风险提示：`param set` 会改飞控参数，`reboot` 会让飞控（可能在空中）重启，
> `format` / `erase` 会抹掉存储里的日志。这些命令一经发送立即下发，没有撤销。

## 2. 传输

* 每片最多 70 字节，`SERIAL_CONTROL.count` 是本帧有效字节数；命令末尾补 `\n` 才执行。
* 服务端每 100 ms 发一片：`device = SERIAL_CONTROL_DEV_SHELL(10)`，
  `flags = RESPOND | EXCLUSIVE`，`timeout = 0`。
* 飞控回显同样是 `SERIAL_CONTROL`，`data[0..count]` 喂给 `Console::on_rx`，
  剥掉 `\r` 与 ANSI 转义序列（跨帧状态机）后作为 `console.output` 推给前端。
* 输出缓冲上限 32 KB（保留尾部，丢弃字节数由 `dropped` 记账）。

## 3. 线协议（WS 控制帧）

| 帧 | 方向 | 说明 |
|---|---|---|
| `console.exec` | C→S | `cmd`（任意字符串，原样透传，无白名单） |
| `console.clear` | C→S | 清空服务端输出缓冲 |
| `console.output` | S→C | 本次新增的可打印文本（增量） |
| `console.sent` | S→C | 命令已入队发送 |
| `console.denied` | S→C | 未发送：带 `cmd` 与 `reason`（仅空命令 / 队列已满） |
| `console.cleared` | S→C | 缓冲已清空 |
| `console.error` | S→C | `code`、`message`（busy / not_supported） |

```json
{ "type": "console.exec", "cmd": "status" }
```

## 4. 已知限制

* 不解析 nsh 提示符，输出是纯文本流。
* 输出只保留可打印 ASCII 与换行（CR 与 ANSI 转义序列被剥掉）。
* ArduPilot nsh 与 PX4 nsh 走同一条 `SERIAL_CONTROL_DEV_SHELL(10)` 通道；PX4 的 `dshot` 模块命令（`dshot status` / `start` / `stop` / `telemetry`）也在这里输入。`dshot` 命令集随固件版本变化：PX4 ≥ 1.18 只保留这四个基础子命令，`esc_info`（1.17 起移除）与 `beep1` / `reverse` / `normal` / `save`（1.18 起移除）仅在旧版固件可用；新固件上蜂鸣/旋向/3D 在「执行器」或「DShot 直通」面板走 `MAV_CMD_CONFIGURE_ACTUATOR(311)`，读取/调参电调走 DShot 直通页的 4way 电调配置。终端页与 DShot 页会从模块打印的 `Usage: dshot` 用法块识别固件命令集并提示。

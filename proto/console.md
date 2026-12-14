# MAVLink Console 协议

> 状态：全链路已接线（`gcsd::console_link` 守门 + `SERIAL_CONTROL` 收发 + `ConsolePanel`）。

## 1. 为什么不是「原样透传」

`SERIAL_CONTROL`（#126）直通飞控 nsh/shell，没有语义、没有回执、没有撤销。
一条 `param set` 能改掉解锁检查，一条 `reboot` 能让飞机在空中重启。
所以服务端做**三档判定**（`console_link::classify`），不存在第四种路径：

| 判定 | 典型命令 | 处理 |
|---|---|---|
| 放行 | `status` / `param show` / `mission` / `rally` / `fence` / `dmesg` | 立即发 |
| 需二次确认 | `param set` / `reboot` / `erase` / `format` / `update` / `rm ` / `lua` | 回 `console.need_confirm`，前端确认后带 `confirm: true` 重发 |
| 拒绝 | 空命令 / 含 `; \| & > < $` 等元字符 / 控制字符 / 超长（>120） | 回 `console.denied`，原因原文展示 |

元字符拒绝不是洁癖：nsh 用 `;` 串联，`status; param set ARMING_CHECK 0` 会绕过按前缀的白名单判定。
白名单是 allowlist（未知命令一律拒绝）。

## 2. 传输

* 每片最多 70 字节，`SERIAL_CONTROL.count` 是本帧有效字节数；命令末尾补 `\n` 才执行。
* 服务端每 100 ms 发一片：`device = SERIAL_CONTROL_DEV_SHELL(10)`，
  `flags = RESPOND | EXCLUSIVE`，`timeout = 0`。
* 飞控回显同样是 `SERIAL_CONTROL`，`data[0..count]` 喂给 `Console::on_rx`，
  剥掉 `\r` 与 ANSI 转义序列（跨帧状态机）后作为 `console.output` 推给前端。
* 输出环形缓冲上限 32 KB（保留尾部，丢弃字节数由 `dropped` 记账）。

## 3. 线协议（WS 控制帧）

| 帧 | 方向 | 说明 |
|---|---|---|
| `console.exec` | C→S | `cmd`、`confirm`（默认 false） |
| `console.clear` | C→S | 清空服务端输出缓冲 |
| `console.output` | S→C | 本次新增的可打印文本（增量） |
| `console.sent` | S→C | 命令已入队发送 |
| `console.need_confirm` | S→C | 需二次确认：带 `cmd` 与 `reason` |
| `console.denied` | S→C | 拒绝：带 `cmd` 与 `reason`（原文展示） |
| `console.cleared` | S→C | 缓冲已清空 |
| `console.error` | S→C | `code`、`message`（busy / not_supported） |

```json
{ "type": "console.exec", "cmd": "status", "confirm": false }
```

## 4. 已知限制

* 不解析 nsh 提示符，输出是纯文本流。
* 只面向 ArduPilot（nsh）；PX4 的 shell 不保证可用。

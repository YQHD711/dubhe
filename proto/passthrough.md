# 串口直通 / DShot（BLHeli 4way）直通协议（proto/passthrough.md）

> 传输：主 `/ws` 的 JSON 控制帧。需要已连接的真实链路（回放/离线态服务端回 `not_supported`）。
> 后端实现：`crates/gcsd/src/console_link.rs`（`SerialPassthrough`）、`crates/gcsd/src/blheli_link.rs`、
> `crates/gcsd/src/rawgate.rs`；命令类型 `crates/server/src/passthrough_cmd.rs`；前端 `web/src/studio/passthroughFeed.ts`、
> `web/src/studio/panels/PassthroughPanel.svelte`（拓展版面板 `passthrough`）。

## 1. 串口直通（MAVLink SERIAL_CONTROL）

与 MAVLink Console（`proto/console.md`，设备号 SHELL）共用 `SERIAL_CONTROL` (#126)，但**按设备号分流**：

- `SERIAL_CONTROL_DEV_SHELL` (10)：Console 专用，文本 + ANSI 剥离，行为不变；
- 本协议的串口直通设备：`TELEM1`(0)、`TELEM2`(1)、`GPS1`(2)、`GPS2`(3)、`SERIAL0..SERIAL9`(100..109)。
  （ArduPilot `GCS_serial_control.cpp` 实际处理这些设备；TELEM3/4 与 ESC0..7 不在其分支内，因此后端拒绝打开。）

### 1.1 命令（客户端 → gcsd）

| type | 字段 | 说明 |
|---|---|---|
| `passthrough.open` | `device`(u16) `baud`(u32，0=保持当前) `timeoutMs`(u16) `exclusive`(bool) | 打开直通会话；已有会话时返回 `passthrough.denied` |
| `passthrough.close` | — | 关闭并丢弃未发送字节 |
| `passthrough.clear` | — | 清空待发队列与收发计数，保持打开 |
| `passthrough.send` | `hex`(十六进制字符串，1..8192 字节) | 原样排队，不追加换行、不做文本编码；待发队列上限 4096 字节 |
| `passthrough.get` | — | 请求广播当前 `passthrough.state` 快照 |

### 1.2 事件（gcsd → 所有客户端）

| type | 字段 | 说明 |
|---|---|---|
| `passthrough.state` | `open` `device` `baud` `timeoutMs` `exclusive` `txBytes` `rxBytes` `rxFrames` | 打开/关闭/清空/断开时更新；也作为 `get` 的应答 |
| `passthrough.rx` | `hex` `txBytes` `rxBytes` `rxFrames` | 收到匹配设备的非零 `SERIAL_CONTROL` 回包时广播原始字节 |
| `passthrough.accepted` | `bytes` `chunks` | 数据已进入待发队列（不代表对端已收到） |
| `passthrough.denied` | `code` `message` | 打开/发送被拒（设备不支持、波特率越界、未打开、队列满等） |
| `passthrough.error` | `code` `message` | WS 命令解析失败或链路通道不可用（busy / not_supported / bad_request） |

### 1.3 线缆行为

每 100 ms 最多发一帧 `SERIAL_CONTROL`：

- 有排队字节：发一片（≤70 字节，`count = len`），`flags = RESPOND | MULTI | (EXCLUSIVE 可选)`，`timeout = timeoutMs`，`baudrate` 仅打开后的第一帧携带配置值，之后为 0；
- 无排队字节：发零长度轮询帧（`count = 0`、`timeout = 0`、`flags = RESPOND | MULTI | (EXCLUSIVE)`），把 ArduPilot 端接收缓冲里的数据读回（飞控逐帧回 `REPLY`，最多 70 字节/帧）。
- 入站只接受 `device == 当前打开设备` 且非零 `count` 的回包；Console 只接受 `SHELL`。
- 直通占用所选飞控端口的原有协议，关闭后由飞控恢复；`exclusive` 会禁用该 UART 的流控（ArduPilot 语义），对共享 MAVLink 端口使用时要谨慎。
- 链路断开时自动关闭会话并广播 `passthrough.state {open:false}`。

## 2. DShot 直通（ArduPilot BLHeli 4way 替代协议）

这不是飞行中的 DShot 油门帧，而是 ArduPilot `AP_BLHeli` 的 **BLHeli_32 / BLHeli_S / AM32 4way 直通**：

- 飞控条件：未解锁；`SERVO_BLH_AUTO=1` 或 `SERVO_BLH_MASK` 非零（且对应输出为 DShot 等支持直通的数字输出）；
- 当前 GCS 所在串口链路必须是 `SERVO_BLH_PORT` 指定的 MAVLink 通道（默认 0 = USB 控制台）；
- 该链路上 GCS 不能再发 MAVLink 帧，而是直接发原始字节；飞控的 `protocol_handler` 在 MAVLink 解析器前截获 `/`(0x2F) 开头的 4way 帧，回复以 `.`(0x2E) 开头。

### 2.1 gcsd 的链路切换

- `blheli.open`：`MavSession::set_raw_mode(true)`，写任务丢弃普通 MAVLink 出站帧（含心跳）并优先写原始字节通道；
  读取半部包一层 `RawTap`，直通期间把底层字节全部转给 `blheli_link::BlheliRuntime`，对 MAVLink 解析器只呈现 Pending；
- 直通期间：心跳超时判断挂起、pump 看门狗改用 pump 自身 100 ms 存活拍（`Hub::pump_ticks`）判断停摆，因此原始会话持续超过 6 秒不会被误判掉线；
- `blheli.close`：先尽力发送 `InterfaceExit`(0x34)，再清 `raw_mode`；退出后 10 秒心跳宽限，等待飞控恢复 MAVLink 心跳；
- 空闲 120 秒（无在途请求且无新字节）自动执行同样退出并广播 `blheli.state {open:false, reason:"idle_timeout"}`；链路断开时只清本地状态并广播 `reason:"disconnected"`。

### 2.2 4way 线缆帧

请求：`2F CMD ADDR_HI ADDR_LO LEN [PAYLOAD] CRC_HI CRC_LO`，CRC 为 XMODEM（初值 0，多项式 0x1021），覆盖从 0x2F 到 PAYLOAD 结束。
回复：`2E CMD ADDR_HI ADDR_LO LEN [PAYLOAD] ACK CRC_HI CRC_LO`，CRC 覆盖到 ACK（含）。
`LEN=0` 表示 256 字节，因此零参数请求在线上带一个占位 `0x00`（LEN=1）；后端编码自动处理。ACK：0x00 OK、0x02 非法命令、0x03 CRC 错、0x04 校验错、0x08 非法通道、0x09 非法参数、0x0F 一般错误（电调无响应/未进入 bootloader）。
回复解析器逐字节增量解析：对切换瞬间混入的旧 MAVLink 字节与坏 CRC 自动重新同步，缓冲上限 4096 字节。

### 2.3 命令（客户端 → gcsd）

| type | 字段 | 说明 |
|---|---|---|
| `blheli.open` | — | 进入原始直通模式（已在会话中则返回 `blheli.error busy`） |
| `blheli.close` | — | 尽力发 InterfaceExit 并退出 |
| `blheli.request` | `id`(u64) `cmd`(u8) `address`(u16) `payloadHex`(≤256 字节，可空) `timeoutMs`(默认 1000，上限 10000) | 发送一条请求并等待回复；同一时刻只允许一条在途，其余立即 `busy` |
| `blheli.get` | — | 请求广播 `blheli.state` 快照 |

前端面板编排的高层操作仍是上述原始请求：

- 接口查询：`0x31` ProtocolGetVersion、`0x32` InterfaceGetName（长度前缀 ASCII，如 `04 41 52 44 55` → "ARDU"）、`0x33` InterfaceGetVersion（`20 05` → 20.05）；
- 扫描 ESC（通道 0 起）：对每个通道先 `0x35` DeviceReset（payload = `[ch]`），再 `0x37` DeviceInitFlash（payload = `[ch]`，回复 4 字节设备签名，ACK 0 为成功）；
- 通用请求输入：任意 cmd / 16 位地址 / payload hex，可做 `0x3A` DeviceRead、`0x3D` DeviceReadEEprom 等原始访问。

### 2.4 事件（gcsd → 所有客户端）

| type | 字段 | 说明 |
|---|---|---|
| `blheli.state` | `open` `pending` `reason?` | `pending` 为在途 `{id,cmd,address}` 或 null；关闭原因 `closed` / `idle_timeout` / `disconnected` |
| `blheli.reply` | `id` `cmd` `address` `payloadHex` `ack` `ackText` `ok` | 与在途请求的 cmd+address 匹配且 CRC 正确的回复；随后清空在途 |
| `blheli.error` | `id?` `code` `message` | 请求超时 `timeout`、在途忙 `busy`、未打开 `not_open`、参数错 `bad_request`、链路写队列不可用 `link_down` |

## 3. 边界

- 本协议不做固件刷写/擦除/写入流程（`DeviceWrite`、`DevicePageErase` 等通用请求可手动发送，但没有校验、引导与恢复策略）；面板明确提示风险。
- 不解析具体电调布局（BLHeli_S/32、AM32 的配置地址与字段各不相同）；只提供原始 4way 帧访问与设备签名显示。
- 未经真实电调/飞控硬件验证；验证方式见 `scripts` 之外的本机假飞控冒烟（见交付说明）与 Rust 单测。

## 4. 验证

- gcsd 单测：`console_link::serial_passthrough_tests`（5）、`blheli_link::tests`（6）、`rawgate::tests`（1）；server `passthrough_cmd::tests`（2）。
- 本机假飞控（TCP + MAVLink v2 + BLHeli 4way 应答器）+ 真实 debug gcsd + WS 端到端冒烟：覆盖打开/发送/回显/MULTI 轮询/非法设备拒绝/关闭后停发、协议版本/接口名/接口版本回复、ESC InitFlash 成功与 NACK、在途忙、原始模式持续 6.5 秒不掉线/无 MAVLink 出站、InterfaceExit 后心跳恢复与宽限期保持连接（14 项断言）。

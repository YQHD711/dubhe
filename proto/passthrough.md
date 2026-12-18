# 串口直通 / DShot（BLHeli 4way）直通协议（proto/passthrough.md）

> 传输：主 `/ws` 的 JSON 控制帧。串口直通（§1）与飞控链路电调直通（§2 / §2.8）需要已连接的真实链路
> （回放/离线态服务端回 `not_supported`）；独立串口电调配置（§2.7）由 server 直接打开本机串口，不依赖飞控链路。
> 后端实现：`crates/gcsd/src/console_link.rs`（`SerialPassthrough`）、`crates/gcsd/src/blheli_link.rs`、
> `crates/gcsd/src/rawgate.rs`、`crates/gcsd/src/px4_esc.rs`（§2.8）、`crates/server/src/esc_serial.rs`（§2.7）；
> 命令类型 `crates/server/src/passthrough_cmd.rs`；前端 `web/src/studio/passthroughFeed.ts`、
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
- 扫描 ESC（通道 0 起）：对每个通道先 `0x35` DeviceReset（payload = `[ch]`），再 `0x37` DeviceInitFlash（payload = `[ch]`，回复 4 字节：`[签名低, 签名高, 输入引脚, 接口模式]`，ACK 0 为成功）；
- 电调调参（见 §2.6）：`0x35` → `0x37` → `0x3A` DeviceRead 读配置区；
- 通用请求输入：任意 cmd / 16 位地址 / payload hex，可做 `0x3A` DeviceRead、`0x3D` DeviceReadEEprom 等原始访问。

### 2.4 事件（gcsd → 所有客户端）

| type | 字段 | 说明 |
|---|---|---|
| `blheli.state` | `open` `pending` `reason?` | `pending` 为在途 `{id,cmd,address}` 或 null；关闭原因 `closed` / `idle_timeout` / `disconnected` |
| `blheli.reply` | `id` `cmd` `address` `payloadHex` `ack` `ackText` `ok` | 与在途请求的 cmd+address 匹配且 CRC 正确的回复；随后清空在途 |
| `blheli.error` | `id?` `code` `message` | 请求超时 `timeout`、在途忙 `busy`、未打开 `not_open`、参数错 `bad_request`、链路写队列不可用 `link_down` |

## 2.5 PX4 DShot 文档命令（311 / MAVLink shell）

PX4 没有 ArduPilot `AP_BLHeli` 那种在 MAVLink 串口上截获 4way 帧的替代协议（经 PX4 `SERIAL_CONTROL`
ESC 通道的 4way 桥接见 §2.8）。同时按 PX4 文档（`zh/peripherals/dshot`），DShot 电调命令还可以直接走：

- **MAV_CMD_CONFIGURE_ACTUATOR(311)**：`param1=1` 蜂鸣（旧版 `dshot beep1`）、`2/3` 3D 开/关、`4/5` 旋向 1/2（旧版 `normal`/`reverse`）；
  `param5` 为电机输出功能号（1..8）。PX4 `DShot` 驱动在旋向/3D 命令后自动发送 `DSHOT_CMD_SAVE_SETTINGS`（等价旧版 `dshot save`）。
  仅未解锁可发（服务端 `command.send` 白名单 + 解锁拦截，见 `proto/command.md` §2.4）。
- **MAVLink shell**：复用 Console 同一条 `SERIAL_CONTROL(SHELL)` 通道，输出显示在 DShot 页内。
  `dshot` 模块的命令集随 PX4 版本变化：
  - **PX4 ≥ 1.18（含 main）**：只有 `start` / `telemetry [-d <dev>] [-x]` / `stop` / `status`；
    `reverse` / `normal` / `save` / `3d_on` / `3d_off` / `beep1..5` / `esc_info` 均已移除
    （输入旧命令会打印 `WARN [dshot] unrecognized flag` 或 `unknown command`，并输出只含这四个子命令的用法块）。
  - **PX4 1.17**：仍有 `reverse` / `normal` / `save` / `3d_on` / `3d_off` / `beep1..5`，但已移除 `esc_info`。
  - **PX4 ≤ 1.16**：额外提供 `esc_info -m N`（请求电调信息，需遥测）。
  面板快捷按钮：`dshot status` / `param show DSHOT*` / `param show PASSTHRU*` 始终可用；旧子命令
  （`esc_info` / `beep1` / `reverse` / `normal` / `save`）列为「旧版 PX4 子命令」。前端纯函数
  `web/src/studio/dshotShell.ts` 从 console 文本最后一次 `Usage: dshot` 用法块识别命令集：识别为新固件时禁用
  旧快捷按钮（`esc_info` 仅在用法块列出时可用）、在 DShot 页与终端页给出提示并引导改用 311 / 4way 电调配置。
  面板内 311 按钮与 shell 的 `dshot` 写入类命令（`beep1` / `reverse` / `normal` / `save`，含输入框手打的同类命令）
  统一要求先勾选「螺旋桨已拆除」；只读的 `dshot status` / `dshot esc_info` 不受此限。
- 遥测（RPM / 电调状态；旧版 `esc_info` 依赖）需硬件把 ESC TELE 接到飞控串口 RX 并设置 `DSHOT_TEL_CFG`
  （或启用 BDShot / EDT）；`DSHOT_MOT_POLn` 是磁极数（不是旋向），`DSHOT_ESC_TYPE` 是 ESC 固件类型
  （不是输出协议；协议在 `PWM_x_TIMn` 里按定时器组选择）。

## 2.6 内置电调调参（AM32 / BLHeli_S）

前端 `web/src/studio/escConfig.ts` 把 4way 原始请求编排成「读取 → 解析 → 修改 → 写入 → 回读校验」：

### 2.6.1 读取

1. `0x35` DeviceReset（地址 0，payload `[通道]`，超时 1500 ms）
2. `0x37` DeviceInitFlash（payload `[通道]`，超时 4000 ms）：回复 4 字节 `[sig_lo, sig_hi, input, interfaceMode]`，
   `signature = sig_lo | sig_hi << 8`；
3. 按 MCU 定位配置区：

| 接口模式 | MCU 签名 | 家族 | 配置区地址 | 长度 |
|---|---|---|---|---|
| 1（SiLabs 引导） | 0xE8B1 / 0xE8B2 | BLHeli_S（EFM8BB10x / BB21x） | 0x1A00 | 0x70 |
| 1（SiLabs 引导） | 0xE8B5 | BLHeli_S（EFM8BB51x） | 0x3000 | 0x70 |
| 4（ARM 引导） | 0x1F06（STM32F051） | AM32 | 0x7C00 | 0xB0 |
| 4（ARM 引导） | 0x3506（ARM64K） | AM32 | 0xF800 | 0xB0 |

4. `0x3A` DeviceRead（地址 = 配置区地址，payload `[长度]`）读取整块配置。

### 2.6.2 解析与编辑

- **BLHeli_S**：布局版本字节 offset `0x02` 必须为 32 / 33；固件名（`0x60` 起 16 字节）为空或以 `BLHeli_S` 开头才允许写入。
  字段：电机方向 / TX 编程、启动功率、换相时机、退磁补偿、低转速功率保护、过温保护、停止刹车、提示音强度 / 寻机强度 / 寻机延迟、
  PWM 最小 / 最大 / 中位油门（`raw × 4 + 1000 μs`）、LED 颜色（仅布局第二位为 E/J/M/Q/U 时显示）。
- **AM32**：布局版本字节 offset `0x01`，按 v0 / v1 / v2 裁剪字段（v2 增加 3D/正弦、保护、舵机、遥测、协议等）。
  输入引脚须为 PA2 / PB4 / PA6，或配置区名称区（`0x05` 起）包含 `AM32`；否则按 BLHeli_32 拒绝。
  字段：电机方向反向、双向模式、输入协议、电机 KV（`raw × 40 + 20`）、磁极数、换相提前角、正弦启动及范围 / 功率、霍尔传感器、
  启动功率、PWM 频率 / 可变频率 / 互补 PWM、停止刹车 / 刹车强度 / 运行拖刹、车模倒车、
  堵转 / 失速保护、过温保护、电流限制（`raw × 2 A`，1–100 ↔ 2–200 A，0 = 关闭；写 101 会被拒绝）、
  低压保护及阈值（`raw × 0.01 + 2.5 V`）、提示音音量、定期间隔遥测、舵机阈值 / 中位 / 死区。
  换相提前角按读取到的编码生成选项：旧编码 0–3（7.5°/级）或 AM32 1.90+ 编码 10–42（0.9375°/级，0–30°）。
- 提示音旋律（AM32 `0x30..0xAF`）、BLHeli_S 未知字节、AM32 `0x00..0x10` 固件私有头均原样保留，不参与编辑。
- 显示值换算：`显示值 = 原始字节 × scale + add`；校验范围在显示单位上做，再换回整数原始字节。

### 2.6.3 写入（需拆桨、未解锁）

1. 以读取时的整块原始区为底稿，只覆盖改动字段；校验失败或没有改动时不发任何帧；
2. 重新 `0x37` 并核对签名 / 接口模式 / 配置区地址，不一致立即中止；
3. BLHeli_S：`0x39` DevicePageErase（地址 0，payload `[配置区地址 / 512]`，如 0x1A00 → 13、0x3000 → 24）擦除配置页；
   AM32：不擦页；
4. `0x3B` DeviceWrite（地址 = 配置区地址，payload = 整理后的 0x70 / 0xB0 字节）；
5. `0x3A` 回读同一区域并与待写字节逐字节比较，不一致报「回读校验失败」；成功后用回读内容重建编辑快照。
6. 失败语义：擦页、写入、回读失败或回读不一致时，电调配置区可能已被部分擦除 / 写入，结果均视为未知——错误文案明确提示
   「配置区可能已被部分擦写，写入结果未知，请重新读取电调核对」，结果带 `needsReread=true`，前端清空内存编辑快照并禁用保存，
   必须重新读取后才能再次写入；擦页之前的失败（InitFlash / 签名或硬件不一致 / 参数校验 / 无改动）不标 `needsReread`。

### 2.6.4 不支持范围

- **BLHeli_32**（ARM 但非 AM32）：`0x35/0x37` 后即使有应答也拒绝解析写入；
- **Bluejay / JESC / BLHeli_M**：检测到固件名不符时只读提示并禁止写入；
- 旧版 Atmel BLHeli（接口模式 2/3）、未知 MCU 签名、非 EFM8BB10/21/51；
- 固件刷写、擦除全部、bootloader 跳转。

## 2.7 独立串口电调配置（`escserial.*`）

不经过飞控 MAVLink 链路：由 server 的 `EscSerialManager`（`crates/server/src/esc_serial.rs`）在专用线程里用**阻塞**
`serialport` 打开本机 COM / tty，直接收发与 §2.2 相同的 4way 线缆帧。Windows 上 tokio-serial 一次往返约 30 ms，
4way 严格一问一答会把延迟放大几十倍，因此不用 tokio-serial。回放 / 离线状态同样可用（只要 WS 连着 gcsd）。

适用硬件：运行 4way 接口的 USB 转串口板 / Arduino 4way 适配器；飞控串口上的 4way 服务端（ArduPilot
`SERVO_BLH_PORT` 直连、PX4 `esc_4way start -d <dev>`、`SYS_USB_AUTO=1` 时的 USB 口）。

### 2.7.1 命令（客户端 → server）

| type | 字段 | 说明 |
|---|---|---|
| `escserial.list` | — | 枚举本机串口（**不要求 authed**，与 `serial.list` 一致）；直接回 `escserial.ports` |
| `escserial.open` | `port`(非空，≤260) `baud`(默认 115200，1200..12_000_000) `dtrReset`(bool，默认 false) | 打开串口并清输入缓冲；已有会话时回 `blheli.error source:"serial" code:"busy"` |
| `escserial.close` | — | 关闭串口并结束会话 |
| `escserial.get` | — | 请求广播 `blheli.serial.state` 快照 |
| `escserial.request` | `id`(u64) `cmd`(u8) `address`(u16) `payloadHex`(≤256 字节，可空) `timeoutMs`(默认 1000，上限 10000) | 发送一条 4way 请求并等待回复；同一时刻只允许一条在途，其余回 `blheli.error code:"busy"` |

### 2.7.2 事件（server → 所有客户端）

| type | 字段 | 说明 |
|---|---|---|
| `escserial.ports` | `ports: [{name, desc, kind}]` | 本机串口列表（`kind` = usb / bluetooth / pci / unknown） |
| `blheli.serial.state` | `open` `port` `baud` `pending`(或 null) `error` | 打开/关闭/错误/超时/在途变化时广播；也作为 `get` 的应答。`error` 是服务端快照的权威值：超时与读写失败会写入，下一条请求开始 / 收到回复 / 关闭时清空（空字符串也同步给前端） |
| `blheli.reply` | `source:"serial"` `id` `cmd` `address` `payloadHex` `ack` `ackText` `ok` | 与在途请求的 cmd+address 匹配、CRC 正确的回复 |
| `blheli.error` | `source:"serial"` `id` `code` `message` | 超时 `timeout`、忙 `busy`、未打开 `not_open`、参数错 `bad_request`、串口读写失败 `link_down` |

前端按 `source` 把回复 / 错误 / 状态分流到独立串口，不会污染 ArduPilot 链路直通（`source` 缺省）或 PX4（`source:"px4"`）的提示。

### 2.7.3 线缆行为

- 打开流程：`transport::serial::normalize_port`（Windows `COM10+` → `\\.\COM10`）→ 打开串口（读超时 10 ms）→ DTR / RTS 置高；
  `dtrReset=true` 时再把 DTR 拉低约 120 ms、拉高 50 ms（复位 Arduino / USB 转串口 4way 接口板）→ 清输入缓冲；
- 请求帧与 §2.2 相同：`2F CMD ADDR_HI ADDR_LO LEN [PAYLOAD] CRC_HI CRC_LO`（XMODEM，空 payload 补一个 `0x00` 占位）；
- 回复增量解析，容忍噪声、拆包与坏 CRC 自动重同步（缓冲上限 4096 字节）；只接受与在途请求 cmd+address 一致的回复；
- 写失败或串口断开：广播 `blheli.error source:"serial" code:"link_down"` 与 `blheli.serial.state {open:false, error}`；
- 请求整体超时：广播 `blheli.error source:"serial" id code:"timeout"`，并把超时文案写入快照随 `blheli.serial.state` 广播；
  下一条请求开始（`pending` 置位时 `error` 清空）或关闭后前端提示随之清除，不会滞留到下一次成功回复。

## 2.8 PX4 链路电调直通（`blheli.px4.*`，`SERIAL_CONTROL` ESC0..7）

PX4 v1.18+ 的 `serialpassthrough` 驱动提供 `SERIAL_CONTROL` 设备号 20..27（ESC0..ESC7）：飞控把收到的原始字节以
**19200 baud** 单线 bit-bang 送到对应 ESC 信号脚，回包经 `SERIAL_CONTROL(FLAG_REPLY)`（`device` 与请求一致，≤70 字节/帧）送回。
`crates/gcsd/src/px4_esc.rs` 在 GCS 侧做 4way ↔ BLHeli bootloader 桥接，前端仍只发标准 4way 请求，与 ArduPilot / 独立串口共用
§2.6 的内置调参流程。

前提条件：固件 `CONFIG_DRIVERS_SERIALPASSTHROUGH=y` + `CONFIG_SERIALPASSTHROUGH_BITBANG=y`；参数 `PASSTHRU_EN=1` 并重启
（PX4 只在开机 `rcS` 里检查该参数，随即 `param set PASSTHRU_EN 0` 清回 0，所以**每次重启后都要重新设为 1 并再次重启**）；
飞行器未解锁；目标输出已映射到电机；同一时刻 PX4 只允许一路 ESC bit-bang 通道（切换需 ≤100 ms 等旧实例退出）；
`SERIAL_CONTROL` 为单发送者模型，打开期间不要同时使用串口直通（§1）或 MAVLink shell（诊断读取除外，见下）。

PX4 的 `Mavlink::handle_message_serial_control` 对设备 20..27 只调用 `SerialPassthrough::startForDevice()`，**不返回任何 ACK**，
实例未起来（`PASSTHRU_EN` 未生效 / 未分配电机 / 已解锁 / `bitbang_uart_init` 占用）时数据被静默丢弃，现象就是 4way 请求
（如 InitFlash `0x37`）等到超时。因此：

- 打开时 GCS 发一条零长度 `SERIAL_CONTROL`（baudrate=19200，`RESPOND | EXCLUSIVE`）让 PX4 为所选通道启动 passthrough 实例，
  随后服务端等待 **2 秒**（PX4 文档与官方 `mavlink_serial_bridge.py` 的启动等待）才允许发送首个数据帧；
  等待期间 `blheli.px4.state.settling = true`，请求先排队不开始计超时。
- 不设单步超时上限：握手按 300 ms 周期重发探测帧并持续累积所有到达字节直到整条请求截止，迟到的 / 拆分的 9 字节回复
  （`471 pinCode sigHi sigLo bootVer pages 0x30`）照常解析；后续步骤的 ACK（含 SET_ADDRESS / 读回 / 擦写）都等到整条请求截止。
  前端对按 BLE / 数传慢链路放宽超时：Reset 2500 ms、InitFlash 6000 ms、Read 6000 ms、PageErase 5000 ms、Write 8000 ms
  （gcsd 侧上限 10000 ms）。
- 前端打开前检查前提（`PASSTHRU_EN` 当前读数、`MAV_SYS_STATUS_SENSOR` 解锁位、通道→电机映射）并在面板显示；打开后自动经
  MAVLink shell 执行 `serialpassthrough status`，把输出与所选 `device_id`（20 + 通道）比对，面板另有「检查 PX4 状态」
  （`serialpassthrough status`）与「查看 PX4 日志」（`dmesg` 过滤 `serialpassthrough` / `bitbang` / `esc_4way` / `ESC channel` /
  `not assigned to a motor` / `PASSTHRU` 行）两个诊断按钮。`serialpassthrough status` 输出 `nsh: serialpassthrough: command not found`
  表示**固件根本没编译该驱动**（`CONFIG_DRIVERS_SERIALPASSTHROUGH` 未开启），此固件上 ESC 通道直通不可用；PX4 v1.18 默认固件只有部分板型
  带 ESC bit-bang（如 `px4_fmu-v6xrt` / `ark_fmu-v6xrt` 等，以 `boards/<vendor>/<board>/default.px4board` 里的
  `CONFIG_SERIALPASSTHROUGH_BITBANG=y` 为准），其余板子需自行启用后重编固件。

**通道号 ≠ 电机号**：PX4 `serialpassthrough` 把 `channel` 当作 `DIRECT_PWM_OUTPUT_CHANNELS` 的 0 起下标
（`motor_index_of_output(esc_channel)` 校验、报错 `output %d is not assigned to a motor` 时用 `channel + 1`），
即通道 0..7 = 第 1..8 路 FMU 输出（带 IO 板的 FMU 输出为 AUX1..AUX8，参数 `PWM_AUX_FUNC1..8`；无 IO 板为
MAIN1..MAIN8）。例如执行器映射 AUX1→电机 2、AUX2→电机 3、AUX3→电机 4、AUX4→电机 1 时，电机 1/2/3/4
分别对应通道 3/0/1/2（设备 23/20/21/22）。前端 `web/src/studio/px4EscChannels.ts` 按参数缓存解析每路输出当前
分配的电机并在下拉框 / 状态徽标 / 绑定提示中显示，不再把通道直接写成「电调 N」。

### 2.8.1 命令（客户端 → gcsd）

| type | 字段 | 说明 |
|---|---|---|
| `blheli.px4.open` | `channel`(0..7) | 打开所选 ESC 通道的 4way 桥接；已打开时回 `blheli.error source:"px4" code:"busy"` |
| `blheli.px4.close` | — | 关闭会话（不发送 4way InterfaceExit，直接释放通道） |
| `blheli.px4.get` | — | 请求广播 `blheli.px4.state` 快照 |
| `blheli.px4.request` | `id`(u64) `cmd`(u8) `address`(u16) `payloadHex`(≤256 字节，可空) `timeoutMs`(默认 1000，上限 10000) | 发送一条 4way 请求并等待回复；同一时刻只允许一条在途 |

### 2.8.2 事件（gcsd → 所有客户端）

| type | 字段 | 说明 |
|---|---|---|
| `blheli.px4.state` | `source:"px4"` `open` `channel` `pending`(或 null) `settling` `reason?` | 打开 / 关闭 / 在途变化 / 启动等待结束（约 2 秒）时广播；`settling` 为 true 时前端禁用请求；关闭原因 `closed` / `disconnected` |
| `blheli.reply` | `source:"px4"` `id` `cmd` `address` `payloadHex` `ack` `ackText` `ok` | 桥接完成的 4way 回复 |
| `blheli.error` | `source:"px4"` `id` `code` `message` | 超时 `timeout`、忙 `busy`、未打开 `not_open`、通道/参数错 `bad_request`、链路断 `link_down`、已关闭 `closed` |

互斥：与 §1 串口直通、§2 ArduPilot 原始直通三方互斥，任一占用时另两者打开被拒（`busy` / `passthrough.denied`）。

### 2.8.3 4way → BLHeli bootloader 翻译

bootloader 帧 = 命令 / 数据 + CRC16（多项式 0xA001，初值 0，**低字节先发**）；ACK `0x30` OK、`0xC1` 坏命令。
每帧必须放进**单条** `SERIAL_CONTROL`（≤70 字节），因此写入按 64 字节切片（数据 + 2 字节 CRC = 66 字节）。

| 4way 请求 | bootloader 动作 / 回复 |
|---|---|
| `0x30` InterfaceTestAlive | `KEEP_ALIVE`(0xFD) 帧探测，ACK `0x30` / `0xC1` 都算在线，回复 OK |
| `0x31` / `0x32` / `0x33` | 本地应答：`[108]` / `"PX4"` / `[200, 6]`（与 PX4 `esc_4way` 接口信息一致） |
| `0x34` InterfaceExit | 直接回 OK |
| `0x35` DeviceReset | 校验 `payload[0] == channel`（否则 `ACK 0x08` 非法通道），发 `BL_RUN`（`00 00` + CRC，无 ACK，等 3 ms） |
| `0x37` DeviceInitFlash | 校验通道后按 250 ms 周期重试握手帧 `12×0x00 0x0D "BLHeli" 0xF4 0x7D`（CRC 为 `"BLHeli"` 的 0x7DF4 低字节先）直至成功或请求超时；解析 9 字节回复 `"471" pinCode sigHi sigLo bootVer pages ack`，回 `[sig_lo, sig_hi, input, mode]`：SiLabs `0xE800 < sig < 0xF900` → mode 1，ARM `0x01..0x8F` 且 `sigLo == 0x06` → mode 4 |
| `0x3A` DeviceRead | 未连接 → `ACK 0x0F`；`len = payload[0]`（0 表示 256）；`SET_ADDRESS(addr)`（等 ACK 0x30）→ `READ_FLASH(len)`，收 `len + 3` 字节（数据 + CRC 低字节先 + ACK），校验 CRC 与 ACK |
| `0x39` DevicePageErase | 页大小 SiLabs 512 / ARM 1024，`地址 = 页号 × 页大小`（> 0xFFFF → `ACK 0x09`）；`SET_ADDRESS` → `ERASE_FLASH(1)`（等 ACK，超时 1.5 s） |
| `0x3B` DeviceWrite | 空 payload → `ACK 0x09`；每 64 字节：`SET_ADDRESS` → `SET_BUFFER(len)`（无 ACK，等 5 ms）→ 数据帧（等 ACK 0x30）→ `PROG_FLASH`（等 ACK，超时 1.5 s） |
| `0x3F` SetMode | 仅 1 / 4 合法 |
| `0x3D` / `0x3E` / 其他 | `ACK 0x02` 非法命令 |

协议错误（CRC / ACK 不符、bootloader 回错误 ACK）或未连接立即回 `ACK 0x0F` 一般错误；握手与各步骤都不设独立步超时，统一等到整条请求截止
（`blheli.px4.request.timeoutMs`），超时回 `blheli.error code:"timeout"`。通道固定为打开时的 `channel`（PX4 单 bit-bang 通道限制），
面板在 PX4 链路模式下只扫描该通道。

## 3. 边界

- 本协议不做固件刷写/擦除全部/恢复流程；`DeviceWrite` / `DevicePageErase` 仅由内置调参按 §2.6 流程使用，通用 4way 请求仍可手动发送原始帧（面板提示风险）。
- 内置调参只解析上表列出的 BLHeli_S（布局 32/33）与 AM32（布局 v0–v2）字段；其他固件 / 布局一律只读或拒绝，避免按错误布局写坏参数。
- 三种电调配置传输（ArduPilot 原始直通 / PX4 SERIAL_CONTROL 桥接 / 独立串口）共用同一套 4way 请求与 §2.6 调参流程；面板同一时刻只打开一种，
  飞控侧 PX4 桥接与串口直通 / ArduPilot 直通互斥，独立串口不占用飞控链路。
- PX4 链路直通只支持 `SERIAL_CONTROL` ESC0..7（`PASSTHRU_EN=1` 需在**本次开机前**已设为 1，PX4 开机检查后即清回 0，每次重启都要重设并再重启），不支持在任意串口上自起 `/dev` 服务端的配置界面；
  此类场景请用 §2.7 独立串口（PX4 `esc_4way start -d <dev>` 或 `SYS_USB_AUTO=1` 的 USB 服务端）。
- 未经真实电调/飞控硬件验证（包括 PX4 链路桥接与独立串口）；验证方式见 `scripts` 之外的本机假飞控冒烟（见交付说明）与 Rust / 前端单测。

## 4. 验证

- gcsd 单测：`console_link::serial_passthrough_tests`（5）、`blheli_link::tests`（6）、`rawgate::tests`（1）、`px4_esc::tests`（9：bootloader CRC / 握手帧向量、地址 / 缓冲 / 读 / 编程 / 擦除 / 运行 / 保活帧布局、InitFlash 回复 SiLabs 与 ARM 判别、坏 ACK / 不支持 MCU 拒绝、`SERIAL_CONTROL` ESC 设备号与 70 字节上限，以及 4 条异步桥接测试——假 SERIAL_CONTROL 通道验证初始化帧后约 2000 ms 才发首帧、`settling` 状态 → 握手 → DeviceRead CRC 校验 → 关闭，通道不匹配回 `ACK 0x08` 且不发数据帧，迟到且分两片到达的握手回复仍能解析，SET_ADDRESS 的 ACK 拖 700 ms 也不被判超时）；
  server `passthrough_cmd::tests`（2）、`esc_serial::tests`（8：4way CRC 已知向量、空 payload 占位与 CRC 大端、256 字节 LEN=0 与超长拒绝、噪声/拆包回复解析、坏 CRC 重同步、状态 JSON、回复 JSON 带 source 与 ACK 文本，以及未打开时 `get` 状态快照 / `request` 回 `not_open` 与参数校验的异步测试）。
- 内置调参前端单测：`web/scripts/test-esc-config.mjs`（20 项：InitFlash 签名解析、MCU 地址表、BLHeli_S 布局 32/33 字段与换算、AM32 v0–v2 字段裁剪与显示换算、新旧提前角编码、非法值拒绝、Bluejay / 未知引脚保护、假电调 4way 读写流程与回读校验、只保留改动字节，以及写失败 / 擦页失败 / 回读不一致的 `needsReread` 标记与写入前失败不要求重读）。
- 前端状态流单测：`web/scripts/test-passthrough.mjs`（8 项：hex 编解码、接收显示、串口直通状态流、BLHeli 状态流、发送封装，以及独立串口端口列表 / 状态 / 回复 / 错误按 `source` 分流、PX4 链路状态 / 回复 / 错误按 `source:"px4"` 分流、PX4 `settling` 启动等待标记、独立串口与 PX4 请求封装）。
- 前端 PX4 诊断纯函数单测：`web/scripts/test-px4-esc-channels.mjs`（6 项：参数缓存 → 通道/设备/电机映射与 `known` 标记、`parseSerialPassthroughStatus` 对 `instance` / `other` / `none` / `unknown` 与 `/dev/...` 输出、`filterPassthroughLog` 关键字过滤 / 去重 / 截断）。
- 本机假飞控（TCP + MAVLink v2 + BLHeli 4way 应答器）+ 真实 debug gcsd + WS 端到端冒烟：覆盖打开/发送/回显/MULTI 轮询/非法设备拒绝/关闭后停发、协议版本/接口名/接口版本回复、ESC InitFlash 成功与 NACK、在途忙、原始模式持续 6.5 秒不掉线/无 MAVLink 出站、InterfaceExit 后心跳恢复与宽限期保持连接（14 项断言）。

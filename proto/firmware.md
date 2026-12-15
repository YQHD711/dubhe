# 固件刷写契约（`proto/firmware.md`）

> 这是 `rgcs` 的**第 11 份**契约文档。和其它 10 份一样：文档是真相，
> 改字段必须同时改 `crates/server/src/firmware_api.rs`、`web/src/lib/decode.ts`，
> 并用 `node scripts/check-proto-types.mjs` 验证。

## 0. 为什么现在做，以及边界

README 曾经把「固件刷写 / bootloader」列为**硬边界**。现在改主意了，理由只有一条：
**装机现场最需要它的时候，恰好是没有网络、没有另一台电脑的时候**（飞场、船上、田里）。
让用户为了刷一次固件回去开 Mission Planner，等于把一个已经连着飞控的地面站废掉一半。

边界仍然存在（见 `crates/firmware/src/lib.rs` 的头注释）：

| 做 | 不做 |
|---|---|
| ArduPilot / PX4 的 `.apj` / `.px4` / 裸 `.bin`；bootloader 的 `.bin` / `.hex` | 厂家私有 DFU 工具链 |
| 经典 bootloader 协议（AP_Bootloader 与 PX4 BL 共用） | SWD / JTAG |
| 直连串口（USB CDC / UART），可先重启进 BL；原生 USB DFU / STM32 DfuSe（nusb，§8） | 通过 libusb 的 DFU、浏览器 WebUSB |
| 备份 + CRC 校验 + 可取消；DFU 回读校验 / 取消不 manifest | 「恢复出厂」这类无回滚路径的操作 |

## 1. 端口（REST）

全部是写操作或读硬件状态，鉴权规则与 `POST /logs/import` 一致：
**回环来源**放行；非回环必须带 `?token=<--token 的值>`。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/firmware/status` | 当前任务、阶段、进度、串口列表、索引状态、链路 |
| GET | `/firmware/ports` | 本机串口（名字 / 描述 / usb\|bluetooth\|pci\|unknown） |
| POST | `/firmware/download` | `{url}` → 立刻返回，进度走 WS |
| POST | `/firmware/flash` | `{port?, baud?, file, board_id?, force?, full_erase?, restore_link?, reboot_to_bootloader?}` |
| POST | `/firmware/cancel` | 置取消位（在下一个 64 字节块边界生效） |
| GET | `/firmware/manifest?vehicle=&platform=&q=` | 机型 / 板子 / 版本列表 |
| POST | `/firmware/manifest/refresh` | 重新下载官方索引 |

`POST /firmware/flash` 的 `port` 可以省略：此时从当前链路端点里取
（`serial:COM7:57600` → `COM7` / `57600`）。链路不是串口时直接 400 ——
bootloader 只能走串口，走 TCP/UDP 是物理上不成立的（`serial_from_endpoint`）。

```json
POST /firmware/flash
{
  "port": "COM7",
  "baud": 115200,
  "file": "G:/RGCS/rgcs/data/firmware/Copter-1a2b3c4d.fw",
  "board_id": 9,
  "force": false,
  "full_erase": false,
  "restore_link": true
}
```

## 2. WS 控制帧

### `firmware.progress` —— 唯一的进度来源

```json
{ "type": "firmware.progress",
  "data": { "execution": 7, "stage": "programming",
            "progress": 0.63, "detail": "写入 1.2 MB/1.8 MB",
            "bytes": 1228800, "total": 1887436 } }
```

* `execution`：任务号。前端**只认最新一个**，丢弃旧任务迟到的事件。
* `stage`：见下表。终端阶段是 `done` / `failed` / `cancelled`。
* `progress`：总进度 0–1（已按阶段权重折算，不是「本阶段内」的进度）。
* `detail`：中文，可直接显示；**不要**用它做逻辑判断。

| stage | 含义 | 典型时长 |
|---|---|---|
| `downloading` | 下载固件（或命中缓存） | 1–60 s，取决于源 |
| `preparing` | 读文件 / 解析 APJ | < 100 ms |
| enter_bootloader | 打开串口 + `GET_SYNC` 握手 | 0.2–10 s |
| `identifying` | `GET_DEVICE` 读 bl_rev / board_id / flash 大小 | < 100 ms |
| `erasing` | `CHIP_ERASE` | 0.5–20 s |
| `programming` | `PROG_MULTI` 每块 64 字节 | 5–40 s |
| `verifying` | `GET_CRC` 与本地 `flash_crc` 比对 | < 2 s |
| `rebooting` | `PROTO_BOOT` | < 100 ms |
| `done` / `failed` / `cancelled` | 终态 | — |

### `firmware.downloaded` / `firmware.error`

```json
{ "type": "firmware.downloaded", "ok": true, "path": "…/data/firmware/Copter-1a2b3c4d.fw",
  "bytes": 1887436, "from_cache": false, "source": "direct", "url": "https://…", "elapsed_ms": 8421 }
{ "type": "firmware.error", "code": "download_failed", "message": "所有源都不可用（试过 3 个）：…" }
```

### `firmware.result`

```json
{ "type": "firmware.result", "ok": true,
  "report": { "ok": true, "port": "COM7", "board_id": 9, "bl_rev": 3, "board_rev": 0,
              "flash_size": 1032192, "image_bytes": 1887436, "crc": 3267851234,
              "elapsed_ms": 41230, "erased_full": false } }
{ "type": "firmware.result", "ok": false, "code": "flash_failed",
  "message": "CRC 校验失败：设备算得 0x…，本地算得 0x…" }
```

### `firmware.manifest`

```json
{ "type": "firmware.manifest", "state": "loading" }
{ "type": "firmware.manifest", "state": "ready", "entries": 4312, "fetched_unix": 1797000000 }
{ "type": "firmware.manifest", "state": "failed", "message": "…" }
```

## 3. 错误码

| code | 出现在 | 含义 |
|---|---|---|
| `download_failed` | `firmware.error` | 所有源都失败（含缓存不可用） |
| `flash_failed` | `firmware.result` | 任一阶段失败，`message` 带具体原因 |

## 4. 刷写时序（后端权威流程）

```text
0. （可选，界面默认开）POST /firmware/flash 带 reboot_to_bootloader=true
   → 先经**还活着的**链路发 MAV_CMD 246 param1=3，等 1.5 s
   → 飞控重启并停在 bootloader（不用手动按 BOOT 键）
1. 记录当前链路端点
2. hub.disconnect_link()          # 断开且不自动重连
3. 轮询 link_phase 直到 idle/disconnected（最多 3 s）
4. 打开串口 → GET_SYNC（40 次尝试，吃掉上电噪声）
5. GET_DEVICE(1..4) → bl_rev / board_id / board_rev / flash_size
6. **校验 board_id**（在擦除之前！擦除是整片擦，先擦后校验等于送用户一块砖）
7. CHIP_ERASE（或 FULL_ERASE）
8. PROG_MULTI × ⌈len/64⌉，单块失败重试 3 次（每次先 GET_SYNC 复位）
9. GET_CRC == flash_crc(image, flash_size)（镜像按 flash 大小补 0xFF）
10. PROTO_BOOT
11. hub.switch_link(原端点) —— 可关（restore_link=false）
```

## 5. 下载：为什么值得自己写

`firmware::source` 做的事（细节见该文件头注释）：

* **多源竞速**：`data/firmware.json` 里配的镜像与官方源并行探测（`Range: bytes=0-0`），
  取首字节最快的那个；失败自动换下一个。
* **Range 分片并发**：默认 8 并发 × 256 KB。单连接被限速时，这是唯一有效的加速手段。
* **落盘缓存 + 旁车元数据**：二次刷同一块板 0 字节、离线可用。
* **不做假设**：默认直连官方源。镜像要用户自己在 `data/firmware.json` 里配——
  不预置任何来路不明的「加速站」。

`data/firmware.json`（全部字段可选）：

```json
{
  "mirrors": [
    { "id": "自建反代", "kind": "prefix", "value": "https://gcs.example.cn/ardupilot/" },
    { "id": "对象存储", "kind": "host", "value": "firmware.example.cn" }
  ],
  "concurrency": 8,
  "chunk_kb": 256,
  "manifest_url": "https://gcs.example.cn/ardupilot/manifest.json.gz"
}
```

## 6. 实测数字（2026-12，国内家宽，可复现）

同一个 1.36 MB 的 `.apj`（`firmware.ardupilot.org`，无镜像）：

| 模式 | 耗时 | 吞吐 | 命令 |
|---|---|---|---|
| 单连接（产品默认，4 MB 分片阈值） | 10.47 s | 127 KB/s | `fetch_probe <url>` |
| 单连接（强制） | 11.39 s | 117 KB/s | `fetch_probe <url> --single` |
| 8 × 256 KB 分片 | 9.90 s | 135 KB/s | `fetch_probe <url> --conc 8 --chunk-kb 256` |
| 8 × 256 KB 分片（同一 URL，另一次） | 38.04 s | 35 KB/s | 同上 |

**结论**：在小固件上分片收益不显著，而且**可能慢 3.3 倍**（8 次 TCP+TLS 握手，
国内每次 3–8 s）。所以默认 `chunk = 4 MB`（≤ 4 MB 的文件天然走单连接），
分片留给大件。单源时**根本不探测**——探测本身是一次握手。

索引（`manifest.json.gz`）：压缩 **2.14 MB**，解压 **92.2 MB / 37919 条**，
流式解析 debug 版 6.3 s（release 更快）；解析结果落盘成紧凑 JSON，二次启动 0 网络。

## 7. 没有验证的部分（诚实清单）


| 项 | 状态 | 缺什么 |
|---|---|---|
| 真机刷写（USB CDC） | 🔴 未验证 | 会刷的飞控 + USB 线 |
| PX4 bootloader（bl_rev ≥ 5） | 🟡 同一套经典协议 | 一台 PX4 飞控 |
| 擦除/写入的真实耗时 | 🔴 未验证 | 硬件（mock 里是 5 ms） |
| 分片下载在国内网络的实际倍数 | 🟡 有探针脚本 | 需要现场网络跑 `firmware-probe` |
| 重启后 COM 号变化的处理 | 🟡 逻辑已写 | 硬件 |

## 8. 原生 USB DFU（bootloader 刷写，`dfu*` 模块）

> 对标 ArduPilot WebTools 的 **DFULoader**（`dfu.js` / `dfuse.js` / `dfu-util.js`，基于 devanlai/webdfu，ISC）。
> RGCS 用 **纯 Rust + nusb** 在桌面端原生实现 USB DFU 1.1 与 STM32 DfuSe，**不是浏览器 WebUSB、不内嵌 WebTools**；
> 前端只调 RGCS 自己的 REST + WS。协议层与 mock 流程已测；**真机刷写未测**（见 §8.7）。

### 8.1 与串口刷写的边界

| | 串口 bootloader（§1–§6） | 原生 USB DFU（本节） |
|---|---|---|
| 传输 | 串口 `opcode/data/EOC`（AP_Bootloader） | USB 控制传输（DFU 1.1 / DfuSe），nusb |
| 镜像 | `.apj` / `.px4` / `.bin`（带 board_id 校验） | bootloader 的 `.bin` / `.hex`（**不是**主固件 .apj） |
| 链路 | 先断开 MAVLink、独占串口 | 不占用串口、不断开 MAVLink |
| 任务 | `FirmwareService`，`/firmware/flash`、`/firmware/cancel` | `DfuManager`，`/firmware/dfu/*` |
| 前端入口 | 固件面板上半部 | 固件面板内嵌 `DfuPanel.svelte`（「USB DFU」区） |
| 鉴权 | 回环来源或 `?token=` | **相同**（回环来源或 `?token=`） |

两套任务共用一个全局单调递增的 `execution` 计数器（`firmware/src/lib.rs::next_execution`），
共用 `firmware.progress` 广播与 `firmware.result` 结果帧；busy / cancel 相互独立，**不要**拿 `/firmware/cancel` 取消 DFU。

### 8.2 REST 端点

鉴权与 `/firmware/flash` 一致：回环来源放行，非回环必须带 `?token=<--token 的值>`，否则 403。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/firmware/dfu/devices` | 枚举本机 USB DFU 接口（Runtime 与 DFU 模式都列出，用 `mode` 区分） |
| GET | `/firmware/dfu/status` | 当前 DFU 任务阶段 / 进度 / 取消位 / 最近一次成功报告 |
| POST | `/firmware/dfu/flash` | `{file, device_id?, start_address?, verify?, leave?}` → 立刻返回，进度/结果走 WS |
| POST | `/firmware/dfu/cancel` | 置取消位（在下一个扇区 / 块边界生效；取消后**不**执行 manifest） |

`file` 是后端能打开的 `.bin` / `.hex` 路径；浏览器选的本地文件先走既有 `POST /firmware/upload?name=`
上传到缓存目录，再把返回的 `path` 传给 `file`（`/firmware/upload` 已允许 `.bin` / `.hex`）。
`device_id` 取 `GET /firmware/dfu/devices` 的 `id`；缺省 = 第一个 DFU 模式设备。

```json
GET /firmware/dfu/devices
{ "ok": true, "usb_available": true,
  "devices": [{
    "id": "0483:df11:ABC123:0:0", "vendor_id": 1155, "product_id": 57089,
    "manufacturer": "STMicroelectronics", "product": "STM32 BOOTLOADER", "serial": "ABC123",
    "bus_id": "1-2", "interface_number": 0, "alternate_setting": 0,
    "mode": "dfu", "protocol": 2, "interface_name": "@Internal Flash  /0x08000000/04*016Kg,01*064Kg,07*128Kg",
    "dfuse": true, "memory": { "name": "Internal Flash", "segments": [ … ] },
    "memory_summary": "Internal Flash: 0x08000000-0x0800ffff RE4x16K …"
  }],
  "hint": "" }
```

* 无设备是**成功**：`{ok:true, usb_available:true, devices:[], hint:"未发现 USB DFU 设备：…"}`；
* 枚举本身失败（例如构建未启用 `usb` feature）才是 `{ok:false, devices:[], error:"…"}`；
* `mode: "runtime"` 的接口只列出、不刷写（`/firmware/dfu/flash` 会以 `dfu_failed` 提示进 DFU 模式）；
* `memory` / `dfuse:true` 表示接口字符串是合法 DfuSe 内存映射（ArduPilot 的 STM32 bootloader）。

```json
POST /firmware/dfu/flash
{ "file": "G:/RGCS/rgcs/data/firmware/upload-CubeOrange_bl.hex",
  "device_id": "0483:df11:ABC123:0:0",
  "start_address": null, "verify": true, "leave": true }
→ 200 { "ok": true, "started": true, "file": "…" }
→ 400 文件不存在 / 扩展名不是 .bin/.hex；409 已有 DFU 任务；403 未鉴权；501 固件子系统未启用
```

`start_address`：DfuSe 起始地址覆盖（`u32`）。缺省优先级：HEX 自带起始地址（在可写 flash 内）→
设备第一个可写段；`.bin` 无地址信息，用第一个可写段。`verify` 默认 true（写后 UPLOAD 回读逐字节比对），
`leave` 默认 true（发 manifest 离开 DFU / 复位）。

`GET /firmware/dfu/status`：
```json
{ "ok": true, "transport": "dfu", "usb_available": true, "busy": false,
  "execution": 7, "stage": "idle", "progress": 0.0, "detail": "",
  "cancel_requested": false, "last_report": { "transport": "dfu", … } }
```

### 8.3 WS 帧（复用既有 `firmware.progress` / `firmware.result`）

为不改 `decode.ts` / `App.svelte` 的帧路由，DFU **不新增帧类型**：

* 进度：仍发 `{ "type": "firmware.progress", "data": { execution, stage, progress, detail, bytes, total } }`。
  DFU 阶段：`preparing`（读镜像）→ `opening`（打开 USB 设备）→ `erasing` → `programming` → `verifying` →
  `manifesting`（离开 DFU/复位）→ 终态 `done` / `failed` / `cancelled`。`progress` 为全局 0–1；
  `bytes/total` 在擦除/写入/回读阶段是本阶段字节数。`execution` 与串口任务共用全局计数器。
* 结果：仍发 `firmware.result`。**成功**时 `report.transport = "dfu"`（前端据此与串口刷写结果区分）：

```json
{ "type": "firmware.result", "ok": true,
  "report": { "transport": "dfu", "device_id": "0483:df11:ABC123:0:0",
    "vendor_id": 1155, "product_id": 57089, "product": "STM32 BOOTLOADER", "serial": "ABC123",
    "interface_number": 0, "interface_name": "@Internal Flash  /0x08000000/…",
    "mode": "dfuse", "dfu_version": "1.1a", "transfer_size": 1024,
    "image_file": "…/upload-CubeOrange_bl.hex", "image_format": "hex", "image_bytes": 20000,
    "image_crc32": 123456789, "start_address": 134217728, "start_source": "hex",
    "erased_sectors": 3, "erased_bytes": 49152,
    "verified": true, "verify_skipped": null,
    "manifest": true, "manifest_outcome": "manifested", "elapsed_ms": 4120 } }
{ "type": "firmware.result", "ok": false, "code": "dfu_failed", "message": "未发现 USB DFU 设备：…" }
```

* 失败 `code`：`dfu_failed`（设备/协议/校验/超时等，`message` 为中文可操作提示）、
  `dfu_cancelled`（用户取消；`message` 提示镜像可能不完整需重刷）、`dfu_busy`（并发冲突）。
* `report.mode`：`dfuse`（STM32 DfuSe 主路径）或 `standard`（标准 DFU 1.1 尽力支持，无扇区擦除，起始地址记 0 / `start_source:"standard"`）。
* `manifest_outcome`：`manifested`（设备报 dfuMANIFEST）、`idle`（manifestation tolerant，回到 dfuIDLE）、
  `reset`（轮询时设备复位断开/回 appIDLE）、`timed_out`（空块已被接受但预算内没等到最终状态，与上游 WebDFU 一样宽容）、`skipped`。
* `verify_skipped` 非空表示没做回读校验的原因（如标准 DFU 设备 `CanUpload=false`）。

### 8.4 DfuSe 流程（`dfuse.rs`，后端权威流程）

```text
0. 读镜像：.bin / .hex（Intel HEX 校验和、02/04 扩展地址、EOF；记录最小数据地址作为 HEX 起始地址）
1. 枚举/打开 USB DFU 接口（class FE / subclass 01 / protocol 02）；读配置描述符里的
   DFU Functional Descriptor（wTransferSize、bcdDFUVersion、bmAttributes）与接口字符串
2. 起始地址：override → HEX 自带（合法可写时）→ 第一个可写段；校验整个镜像落在可写段内
   （越界在这里就报错，**不产生任何擦除命令**）
3. 恢复 IDLE：dfuERROR/非 OK → CLRSTATUS；非 IDLE → ABORT → GETSTATE（必要时再 CLRSTATUS）
4. 按扇区擦除：对 [起始扇区, 末字节所在扇区] 中每个可擦扇区发
   DNLOAD(block=0, [0x41, addr LE32]) → GETSTATUS 直到 state != dfuDNBUSY → bStatus==OK
5. 逐块写入：SET_ADDRESS(addr)（[0x21, addr LE32]，同上轮询）→
   DNLOAD(block=2, chunk≤wTransferSize) → 轮询到 dfuDNLOAD-IDLE 且 bStatus==OK；addr += len
6. （verify=true）回读：GETSTATE 非 IDLE 先 ABORT → SET_ADDRESS(start) → ABORT 回 IDLE（地址保留）→
   UPLOAD(block=2,3,…) 读回并逐字节比较；不一致立即 VerifyMismatch(offset)，不 manifest
7. （leave=true）离开 DFU：SET_ADDRESS(start) → DNLOAD(block=0, 空数据) → 轮询 dfuMANIFEST
   （设备复位断开视为 reset；超时宽容为 timed_out；设备明确报 ERROR 仍失败）
```

取消检查在每次命令、每个扇区、每个块、每次回读块与轮询睡眠之前：取消 / 校验失败 / 设备报错时
**尽力 ABORT 回 IDLE，且绝不发空块进入 manifest**。`leave=false` 时写完/校验后 ABORT 回 IDLE、留在 DFU 模式。

标准 DFU 1.1（非 DfuSe）：`ensure_idle → write_chunks`（块号从 0 递增，每块后等 dfuDNLOAD-IDLE）→
`verify`（仅当 `CanUpload`；从 block 0 回读比较）→ `download(next_block, 空块)` + 轮询 manifest。
**未在真机验证**，仅作非 DfuSe 设备的尽力支持。

### 8.5 协议层与单测（`dfu*.rs`）

* `dfu.rs`：DFU 1.1 请求/状态常量、6 字节 GETSTATUS 解析、`DfuTransport` trait（`control_out/control_in`）、
  `DfuDevice`（GETSTATUS/GETSTATE/CLRSTATUS/ABORT/DETACH/DNLOAD/UPLOAD、`poll_until`、`abort_to_idle`、
  `ensure_idle`、标准 DFU `write_chunks`/`do_download`/`upload_blocks`）、`DfuCancel`、`DfuOptions`、`DfuError`。
  `wValue`：DETACH=超时毫秒、DNLOAD/UPLOAD=块号、其余=0；`wIndex`=接口号；GETSTATUS wLength=6、GETSTATE=1。
  轮询有确定性预算（`poll_budget` 默认 15 s、`manifest_budget` 默认 5 s），睡眠通过可注入 sleeper 完成（测试不真等）。
* `dfuse.rs`：DfuSe 内存描述符解析（`@Name /0xADDR/N*SIZE[ BKM]p,…`，a..g 属性位）、扇区查找/擦除规划、
  `DfuSe`（erase / program / verify / manifest / flash）、`DfuSeOutcome`。
* `dfu_image.rs`：`.bin` / Intel HEX 加载；校验和错误拒绝、空洞填 0xFF、记录 HEX 起始地址、上限 8 MiB、拒绝 `.apj`。
* `dfu_usb.rs`（`feature = "usb"`，默认开）：nusb 枚举/打开/claim、功能描述符与接口字符串解析、
  `DfuUsbTransport` 实现 `DfuTransport`；权限/驱动/占用/断开的错误映射为中文提示。
* `dfu_service.rs`：`DfuManager`（busy/cancel/状态/广播/执行）、`DfuFlashRequest`、`DfuReport`；
  `--no-default-features` 时保留协议层与 mock，后端返回 `Unsupported`。
* 测试：`crates/firmware/tests/dfu_flow.rs`（21 条，mock STM32 DfuSe 设备）+ `dfu_usb::tests`（4 条，描述符/ID 解析）。
  运行：`cargo test -p firmware dfu`。

Mock 覆盖：描述符解析与非法输入、扇区查找/擦除规划/越界拒绝、Intel HEX（扩展地址/校验和/空洞/畸形）、
GETSTATUS 解析、wValue/wIndex 序列、DETACH、ABORT→CLRSTATUS 恢复、完整擦除→写入→回读校验→manifest、
自定义起始地址、verify/leave 关闭、设备错误状态（errWRITE）、校验不一致（定位偏移）、写入中取消 / 擦除中取消 / 未开始取消、
轮询超时（设备常忙）、manifest 超时宽容、manifest 断开视为复位、块大小（wTransferSize）变化。

### 8.6 与 WebTools 参考实现的有意差异

| 项 | WebTools（dfu.js/dfuse.js/dfu-util.js） | RGCS | 理由 |
|---|---|---|---|
| Intel HEX 校验和 | 不校验；忽略扩展线性地址对数据记录的作用（数据从偏移 0 平铺） | 校验和错误拒绝；按绝对地址定位并记录起始地址 | 避免刷入损坏镜像；HEX 自带地址比“猜第一个可写段”更准确（起始地址 0 时仍退回第一个可写段） |
| 地址越界 | 只检查起始地址是否在映射内，越界由设备写时报错 | 擦除前校验整个镜像落在可写段内 | 在破坏性擦除前失败 |
| 回读校验 | 无 | 可选 UPLOAD 逐字节比对（默认开） | 写后可验证；失败不 manifest |
| 等待超时 | 无限轮询（manifest 轮询的异常被忽略） | `poll_budget` / `manifest_budget` 预算；manifest 超时宽容返回 `timed_out`；设备 ERROR 仍失败 | 不无限挂起；保留“设备复位时轮询会失败”的宽容 |
| 取消 | 无取消 | `DfuCancel` 在扇区/块边界生效，取消/失败后 ABORT 回 IDLE 且不 manifest | 不把不完整镜像当完成 |
| 标准 DFU verify | 无 | 设备 `CanUpload` 时从 block 0 回读比较 | 同 DfuSe |

### 8.7 未验证清单（诚实）

| 项 | 状态 | 缺什么 |
|---|---|---|
| 真机 STM32 DfuSe 刷写（擦除/写入/回读/manifest） | 🔴 未验证 | ArduPilot 飞控 + USB 线（进入 DFU 模式） |
| 真机 Windows 枚举/打开（WinUSB 驱动） | 🔴 未验证 | 绑定 WinUSB 的 STM32 BOOTLOADER；无驱动时的打开失败提示已写但未真机验证 |
| 真机 Linux usbfs/udev 权限 | 🔴 未验证 | Linux 主机 + udev 规则 |
| 标准 DFU 1.1 设备（非 DfuSe） | 🔴 未验证 | 非 DfuSe 的 DFU 设备 |
| manifest 后设备复位/重新枚举时间 | 🔴 未验证 | 硬件；当前 `manifest_budget` 5 s，断开/超时宽容处理 |
| 无设备时设备列表/启动刷写的优雅错误 | 🟡 逻辑已写 + 本机枚举可验证 | 真机设备场景 |
| 协议层 + mock 完整流程/错误/超时/取消 | 🟢 已测（25 条 `dfu` 测试） | — |

### 8.8 平台/驱动提示

* **Windows**：需要为 DFU 接口绑定 **WinUSB** 驱动（Zadig → Options → List All Devices → 选 `STM32 BOOTLOADER` →
  Install/Replace Driver）；nusb 能枚举到但打开失败时会提示权限/驱动/占用，并给出该建议。
* **Linux**：当前用户需有 `/dev/bus/usb/XXX/YYY` 写权限（udev 规则或 `plugdev` 组）；`usb` feature 默认开启。
* 固件 crate 新增依赖 `nusb 0.2.9`（MIT OR Apache-2.0，与 GPL-3.0-or-later 兼容）；无 libusb、无 WebUSB、无 WebTools JS 资源。
* 前端改动：`web/src/studio/firmwareFeed.ts`（DFU 状态/API/结果解析）、`web/src/studio/panels/DfuPanel.svelte`（新组件）、
  `web/src/studio/panels/FirmwarePanel.svelte`（引入 `<DfuPanel />`）。入口在固件面板底部「USB DFU」区，仅标准版/拓展版可见（固件面板本身已仅标准版+）。

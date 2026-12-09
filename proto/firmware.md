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
| ArduPilot / PX4 的 `.apj` / `.px4` / 裸 `.bin` | 厂家私有 DFU 工具链 |
| 经典 bootloader 协议（AP_Bootloader 与 PX4 BL 共用） | SWD / JTAG |
| 直连串口（USB CDC / UART），可先重启进 BL | 通过 libusb 的 STM32 DFU |
| 备份 + CRC 校验 + 可取消 | 「恢复出厂」这类无回滚路径的操作 |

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
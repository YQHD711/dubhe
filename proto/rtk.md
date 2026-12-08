# RTK / NTRIP 差分注入（`/rtk/*`）

> 实现：`crates/server/src/rtk.rs`（NTRIP + 分片）、`crates/server/src/rtcm.rs`（RTCM3 解析）、
> `crates/gcsd/src/lib.rs`（`GPS_RTCM_DATA` 发送、`GPS_RTK` 上报）
> 界面对照：Mission Planner 的 *Setup → Optional Hardware → RTK/GPS Inject*、QGC 的 *GPS → NTRIP*

## 1. 数据流

```text
NTRIP caster ──TCP──▶ RtcmParser（0xD3/CRC24Q）──▶ 分片 ──▶ hub ──▶ gcsd pump
                                                                   │
                                                                   ▼
                                                        GPS_RTCM_DATA(233) → 飞控 → GPS
```

**解析必须发生在分片之前。** caster 的流里混着 HTTP 残留与非 RTCM 内容，直接切片转发会让 GPS
收到垃圾（表现为一直浮点解或干脆不定位）。QGC（`_rtcmDecoder`）与 MP（`rtcm3.Read`）都做同一件事。

## 2. 分片规则（照抄 QGC `RTCMMAVLinkPacket.cc`）

`GPS_RTCM_DATA.data` 固定 180 字节，`flags` 的位布局：

| 位 | 含义 |
|---|---|
| bit0 | 1 = 这是分片报文中的一片 |
| bit1..2 | 片号 0..3 |
| bit3..7 | 序列号 0..31（区分不同 RTCM 报文） |

* **单片时 bit0 = 0**，`flags` 只是 `(seq & 0x1F) << 3`；
* 片号只有 2 位 → 一条 RTCM 最多 4 片 = 720 字节，更长的帧丢弃（不循环片号硬塞）；
* **长度整除 180 时补一个空片**做终止符，否则接收端永远等最后一片。

## 2.5 数据源（对齐 MP 的串口下拉）

| 方式 | 端点 | 说明 |
|---|---|---|
| `ntrip` | — | HTTP 握手 + GGA 上报 + 看门狗 |
| `serial` | `serial:COM14:57600` | 串口直连 RTK 接收机 |
| `udp-host` | `udpin:0.0.0.0:PORT` | 本机监听，等对端发包 |
| `udp-client` | `udpout:HOST:PORT` | 发往远端 |
| `tcp-client` | `tcp:HOST:PORT` | 连远端 |

后四种对「拿字节」是同构的，全部走同一段 `run_stream`；只有 NTRIP 要做握手与 GGA。

## 2.6 GGA 的三级兜底（实测踩出来的）

VRS 类 caster（国内 CORS 基本都是）**在收到第一条 GGA 之前一个字节都不发**。
飞控在室内没定位时 position 是 0,0，于是界面显示「已连接、0 B/s」，看着像连上其实是死的。

| 优先级 | 来源 | 精度 | 状态里的 `gga_source` |
|---|---|---|---|
| 1 | 飞控 GPS 定位 | 米级 | `vehicle` |
| 2 | 调用方手填的坐标 | 取决于填的 | `manual` |
| 3 | **地面站外网 IP**（`ip-api.com`，缓存 10 分钟） | **城市级（几十公里）** | `ip` |
| — | 都没有 | — | `none`（不发 GGA） |

第 3 级只用于「让 caster 开始发数据、验证账号与网络」，**不能用于作业** ——
它给的改正数属于另一个区域。界面上会明确标出当前来源。

## 3. HTTP 接口

### `POST /rtk/start`
```json
{ "host": "rtk.example.com", "port": 2101, "mount": "RTCM32_GGB",
  "user": "u", "pass": "p", "send_gga": true }
```
回 `202`。失败原因通过 `rtk.status` 推送（也有一份在 `GET /rtk/status`）。

### `POST /rtk/stop` → `204`

### `GET /rtk/status`
```json
{ "state": "streaming", "host": "...", "port": 2101, "mount": "...",
  "source": "ntrip://host:2101/MOUNT",
  "bytes": 128400, "frames": 812, "bps": 4800,
  "error": "", "gga_source": "ip", "uptime_s": 42.5 }
```
`state` ∈ `idle` / `connecting` / `streaming` / `error`。
`frames` 是**解析出的 RTCM 报文条数**（不是字节数）：caster 可能一直在发字节
（心跳、错误页、源列表）却一条合法 RTCM 都没有，看门狗就是盯这个数。

请求体：
```json
{ "mode": "ntrip|serial|udp-host|udp-client|tcp-client",
  "host": "...", "port": 2101, "mount": "...", "user": "...", "pass": "...",
  "send_gga": true, "serial_port": "COM14", "baud": 57600,
  "gga_lat": 30.5, "gga_lon": 104.0, "gga_alt": 500 }
```
`gga_*` 是可选的第二级兜底。

## 4. WS 帧

### `rtk.status`（1 Hz + 变化时）
同上，外加 `"type":"rtk.status"`。

### `rtk.gps`（1 Hz）
```json
{ "type": "rtk.gps", "fix": "fixed", "nsats": 24,
  "baseline_mm": 0, "accuracy_mm": 12, "iar": 3, "tow": 345600, "health": 0,
  "dropped_bytes": 0 }
```
`fix` 取自 **`GPS_RAW_INT.fix_type`**（3=3D / 4=DGPS / 5=浮点 / 6=固定）；
`GPS_RTK` 里**没有** fix 字段，它给的是基线、精度与整周模糊度候选数（`iar`）。
两个来源合起来才是完整的差分状态。

## 5. 协议细节（NTRIP 2.0）

```text
GET /MOUNTPOINT HTTP/1.1
Host: caster:2101
Ntrip-Version: Ntrip/2.0
User-Agent: NTRIP rgcs/0.1
Authorization: Basic <base64(user:pass)>
```

* `User-Agent` **必须以 `NTRIP` 开头**，否则部分 caster 直接拒；
* 响应头只读到空行，**不许多读**——多读的字节是 RTCM 开头，丢了会让流错位；
* 接受 `HTTP/1.x 200` 与老式 `ICY 200`；收到 `SOURCETABLE` 说明挂载点填成了 caster 根路径。

## 6. 降级与看门狗（两处都是 MP/QGC 有、第一版容易漏的）

| 机制 | 行为 |
|---|---|
| **v2 → v1 降级** | 先按 Ntrip 2.0 请求；被拒后断开重连，改用 HTTP/1.0 再试一次；两次都失败才报错，且把两次原因都带上 |
| **数据看门狗** | 40 秒没有**解析出合法 RTCM 帧**就判失败。注意不是「没收到字节」——caster 挂起时常仍有零星字节 |
| **GGA 上报** | 5 秒一次；位置取**飞控当前位置**（不是本机），高度用 MSL。VRS 类挂载点靠它决定给哪片改正数 |

## 7. 与 ArduPilot 参数的对应

| 参数 | 作用 | 本项目 |
|---|---|---|
| `GPS_INJECT_TO` | `GPS_INJECT_DATA` 注入到哪个 GPS（0=第一个，1=第二个，127=全部） | 保留在飞控侧配置 |
| `GPS_INJECT_DATA`(123) | 透传任意字节（含 UBX 配置命令） | 尚未实现（见 §8） |
| `GPS_DRV_OPTIONS` | u-blox UART2 / CAN 等驱动选项，**没有 survey-in 位** | 不在本页 |
| `GPS_TYPE` | 选型号（含移动基线 base/rover 型号） | 不在本页 |

## 8. 未实现（明确边界）

* **串口 / UDP 数据源**：MP 的源可以是串口或 UDP（`CommsInjection`/`UdpSerial`）。目前只接 NTRIP。
* **`GPS_INJECT_DATA` 透传与 UBX 基站配置（Survey-In）**：需要拼 UBX `CFG-TMODE3`，
  且只能靠真基站硬件验证；没有硬件时写出来无法证明对错，因此留空。
* **DroneCAN `RTCMStream` 注入**：MP 支持从 CAN 总线取差分，需要 DroneCAN 栈。

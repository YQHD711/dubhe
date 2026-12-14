# GNSS 完整性（GPS 干扰/欺骗指示）协议

> GAP 5.9 · 严格 A 方案：**唯一数据源是 MAVLink `GNSS_INTEGRITY`（msgid 441，`development.xml`）**。
> 不从 UBX/NMEA 解析、不从 GPS_RAW_INT / GPS_RTK / 统计字段推断干扰或欺骗。
> 实现：`crates/gcsd/src/lib.rs`（`gnss_integrity_json` + pump 捕获）、`crates/server/src/hub.rs`（快照/广播）、
> `crates/server/src/lib.rs`（`gnss.get` 应答）、`web/src/studio/gnssFeed.ts`、
> `web/src/lib/decode.ts`、`web/src/studio/panels/GnssPanel.svelte`。

## 1. 数据来源

`mav-core` 启用 `dialect-all`（`all.xml` 合并了 `development.xml`），因此 `MavMessage::GNSS_INTEGRITY`
可直接解码。gcsd 的链路 pump 在 `hub.update` / `publish_raw` 之后匹配该消息：

- 每次收到都调用 `hub.set_gnss_integrity(json)`：更新最新快照并立即向所有 WS 客户端广播 `gnss.integrity`；
- 不做去重（接收机通常 1 Hz，丢帧/卡顿由 hub 现有 broadcast 机制处理）；
- gcsd 不解析 payload，不重新编码，也不向飞控请求该消息；是否发送取决于固件/接收机配置。
- 仅保留最新一份快照（单一接收机模型）；若链路上有多个接收机实例（不同 `id`），后到的覆盖先到的，
  不做按 id 聚合。

## 2. 字段映射（MAVLink → JSON）

广播帧 `gnss.integrity` 的字段名、类型与顺序（`available` 为契约附加字段，其余与 MAVLink 字段同名）：

```json
{
  "type": "gnss.integrity",
  "available": true,
  "id": 1,
  "jamming_state": 1,
  "spoofing_state": 1,
  "authentication_state": 3,
  "raim_state": 2,
  "system_errors": 0,
  "raim_hfom": 145,
  "raim_vfom": 287,
  "corrections_quality": 9,
  "system_status_summary": 8,
  "gnss_signal_quality": 7,
  "post_processing_quality": 6
}
```

| JSON 字段 | 类型 | MAVLink 字段 / 类型 | 说明 |
|---|---|---|---|
| `type` | string | — | 固定为 `gnss.integrity` |
| `available` | bool | — | 实时帧恒为 `true`；`false` 仅用于 `gnss.get` 无快照应答 |
| `id` | u8 (0..255) | `id` / uint8_t | GNSS 接收机实例 id（与其他同接收机消息的 instance 对应） |
| `jamming_state` | u8 枚举 | `jamming_state` / GpsJammingState | 干扰状态，原始数值见 §3 |
| `spoofing_state` | u8 枚举 | `spoofing_state` / GpsSpoofingState | 欺骗状态，原始数值见 §3 |
| `authentication_state` | u8 枚举 | `authentication_state` / GpsAuthenticationState | 信号认证状态 |
| `raim_state` | u8 枚举 | `raim_state` / GpsRaimState | RAIM 完好性检查状态 |
| `system_errors` | u32 bitmask | `system_errors` / GpsSystemErrorFlags | 系统错误位图，原始 32 位值（`bits()`） |
| `raim_hfom` | u16 (0..65535) | `raim_hfom` / uint16_t | RAIM 水平期望精度，单位 **cm**；65535 = 不可用 |
| `raim_vfom` | u16 (0..65535) | `raim_vfom` / uint16_t | RAIM 垂直期望精度，单位 **cm**；65535 = 不可用 |
| `corrections_quality` | u8 | `corrections_quality` / uint8_t | 改正数质量，0..10 抽象值；255 = 不可用 |
| `system_status_summary` | u8 | `system_status_summary` / uint8_t | 接收机总体状态，0..10 抽象值；255 = 不可用 |
| `gnss_signal_quality` | u8 | `gnss_signal_quality` / uint8_t | GNSS 信号质量，0..10 抽象值；255 = 不可用 |
| `post_processing_quality` | u8 | `post_processing_quality` / uint8_t | PPK 后处理质量，0..10 抽象值；255 = 不可用 |

Rust 侧枚举底层为 `repr(u32)`，转换用 `as u8`；bitflags 用 `bits()` 得 `u32`。
无效哨兵（255 / 65535）**不做替换**，保留原值传给前端显示「不可用」。

## 3. 枚举与位定义（MAVLink development.xml）

| 枚举 | 值 | 含义 | 界面处理 |
|---|---|---|---|
| jamming_state | 0 | UNKNOWN，接收机不提供干扰信息 | 灰；整体降为「注意」若其它无告警 |
| jamming_state | 1 | NOT_JAMMED，未检测到干扰 | 绿 |
| jamming_state | 2 | MITIGATED，检测到并已由接收机缓解 | 黄（仍提示注意） |
| jamming_state | 3 | DETECTED，检测到干扰 | 红 |
| spoofing_state | 0 | UNKNOWN，接收机不提供欺骗信息 | 灰；整体降为「注意」若其它无告警 |
| spoofing_state | 1 | NOT_SPOOFED，未检测到欺骗 | 绿 |
| spoofing_state | 2 | MITIGATED，检测到并已由接收机缓解 | 黄 |
| spoofing_state | 3 | DETECTED，检测到欺骗（可能仍有定位） | 红 |
| authentication_state | 0 | UNKNOWN，接收机不提供信号认证信息 | 灰（info） |
| authentication_state | 1 | INITIALIZING，正在初始化 | 黄 |
| authentication_state | 2 | ERROR，初始化/认证出错 | 红 |
| authentication_state | 3 | OK，所有信号认证通过 | 绿 |
| authentication_state | 4 | DISABLED，认证被禁用 | 黄 |
| raim_state | 0 | UNKNOWN，不提供 RAIM 状态 | 灰；整体降为「注意」若其它无告警 |
| raim_state | 1 | DISABLED，RAIM 已禁用 | 黄 |
| raim_state | 2 | OK，完好性检查通过 | 绿 |
| raim_state | 3 | FAILED，完好性检查失败 | 红 |

`system_errors`（GpsSystemErrorFlags）位定义：

| 位值 | 名称 | 含义 |
|---|---|---|
| 1 (0x01) | GPS_SYSTEM_ERROR_INCOMING_CORRECTIONS | 改正数输入流有问题 |
| 2 (0x02) | GPS_SYSTEM_ERROR_CONFIGURATION | 配置有问题 |
| 4 (0x04) | GPS_SYSTEM_ERROR_SOFTWARE | 接收机软件有问题 |
| 8 (0x08) | GPS_SYSTEM_ERROR_ANTENNA | 天线有问题 |
| 16 (0x10) | GPS_SYSTEM_ERROR_EVENT_CONGESTION | 事件处理拥塞 |
| 32 (0x20) | GPS_SYSTEM_ERROR_CPU_OVERLOAD | CPU 过载 |
| 64 (0x40) | GPS_SYSTEM_ERROR_OUTPUT_CONGESTION | 输出拥塞 |

界面按位展开中文位名（未知位标成「未定义错误位 0x…」）。任何非零值都算「警告」。

## 4. 控制帧契约

### 4.1 服务端 → 客户端：`gnss.integrity`（广播）

- 触发：gcsd 每收到一条 `GNSS_INTEGRITY`，向所有已连接客户端广播（形状见 §2）。
- 不附时间戳；前端以收到时刻为 `lastAt`。
- 接收机 id 仅作为字段展示（面板标题「接收机 #id」）。

### 4.2 客户端 → 服务端：`gnss.get`（查询）

```json
{"type":"gnss.get"}
```

需要已鉴权（与其他控制帧相同：未鉴权先回 `auth_failed`）。只回给请求者，不广播。
前端在收到 `hello` 后调用（`App.svelte` → `requestGnssGet()`），用于刷新页面/重连后立即恢复。

### 4.3 服务端 → 客户端：对 `gnss.get` 的应答（请求者单播）

有两种形状：

1. 本进程已收到过 `GNSS_INTEGRITY`：回最新 `gnss.integrity` 快照（与 §2 相同），**额外附**
   `"age_ms": u64` —— 距 gcsd 收到该帧的毫秒数（`Hub` 用 `Instant` 计时）。
   前端据此把 `lastAt` 回拨 `age_ms`，断开前留下的旧快照不会被误显示成刚收到的实时数据。
2. 尚无快照（新进程、回放/无数据链路、或固件从未发送）：

```json
{"type":"gnss.integrity","available":false}
```

前端把该帧当作「无数据」消费掉，并清空本地已有数据（`hasData=false`、`lastAt=0`），避免重连到没有快照的服务端后仍把旧状态当成当前数据；字段非法的帧只消费、不覆盖已有状态。

## 5. 无数据语义与界面判定

面板在以下任一条件显示「未收到 GNSS_INTEGRITY 上报：固件/接收机可能不支持或未启用」：

- 控制通道未连接；
- 连接正常但从未收到真实帧（`hasData=false`）；
- 距最后一条真实帧超过 **10 s**（`GNSS_NO_REPORT_MS=10000`，前端本地时钟）。

分类规则（`classifyGnss`，前端本地时钟）：

- 总体级别：`bad` → 警告（红）、`warn` → 注意（黄）、`ok` → 正常（绿）、`muted` → 无数据（灰）。
- 超过 **5 s** 无新帧（`GNSS_STALE_MS=5000`）即过期：返回 `muted`/「无数据」并标 stale，
  不再把过期前的告警当作实时告警展示；实时帧恰好 5000 ms 仍算新鲜。
- UNKNOWN(0) 阻断项（干扰/欺骗/RAIM）：给 info 说明；若没有其它告警，总体降为 `warn`「注意」，
  **绝不显示「正常」** —— 未提供 ≠ 未检测到。
- DETECTED 或 RAIM FAILED 或认证 ERROR 或 system_errors 非零 → `bad`；
  MITIGATED、RAIM DISABLED、认证 DISABLED/INITIALIZING、未定义枚举值 → `warn`；
  NOT_JAMMED / NOT_SPOOFED / 认证 OK / RAIM OK 且无其它异常 → `ok`。
- 质量字段：255 → info「不可用」；0..10 只显示原值，**不设好坏阈值**；超出 0..10 → warn。
- `raim_hfom`/`raim_vfom`：65535 → info「不可用」；其余仅显示米（cm/100，两位小数），**不设告警阈值**。
- `system_errors` 非零 → `bad`，按 §3 位表展开。
- 面板始终注明：数据来自飞控转发的 GNSS 接收机 GNSS_INTEGRITY（MAVLink 441）；
  「指示器仅展示接收机上报，不等于任务安全结论」。

## 6. 与 QGC 5.1 GNSS_INTEGRITY 的对齐与限制

- 对齐：使用 QGC 5.1 同源的 MAVLink `GNSS_INTEGRITY`（id 441，development.xml）字段与枚举语义，
  保留原始数值，不做私有推断或二次判定。
- 严格 A 方案：只有接收机/固件实际发送该消息时才有显示；不解析 UBX（UBX-NAV-STATUS/SIG 等）或 NMEA，
  也不从 `GPS_RAW_INT`、`GPS_RTK`、星数、精度、EKF 状态推断干扰/欺骗。
- MITIGATED（2）表示接收机已检测并缓解，本实现仍以黄色「注意」提示，不视为完全正常。
- 质量字段是 MAVLink 定义的抽象 0..10 值，不做跨接收机比较，也不作为任务安全结论。
- 未做：多接收机聚合、历史曲线/日志、语音播报、把该消息加入请求流表、QGC 的完整分析逻辑。
- 验证：Rust 单测覆盖字段映射/全部枚举值/哨兵/位图；前端单测覆盖解析守卫/ingest/分类/stale；
  **未真机验证**（本机无发送该消息的固件/接收机；未在真实链路上观察 441 消息）。

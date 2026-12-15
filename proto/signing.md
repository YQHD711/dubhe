# MAVLink v2 消息签名契约（`signing.status` / `signing.get`，GAP 5.10）

> 范围：MAVLink v2 签名指示（IFLAG_SIGNED）+ 密钥管理 + 时间戳防回退。
> 实现：`crates/mav-core/src/signing.rs`、`crates/mav-core/src/session.rs`、`crates/server/src/settings.rs`、`crates/server/src/lib.rs`、`crates/gcsd/src/lib.rs`、`web/src/studio/signingFeed.ts`、`web/src/studio/panels/SigningPanel.svelte`、`web/src/studio/SettingsDock.svelte`。
> 线缆语义以 `mavlink 0.21` 的 `mav2-message-signing` feature 为准（`SigningData::verify_signature` / `SigningConfig`）。

## 1. 安全语义与默认值

| 设置字段（`settings.json`） | 类型 | 默认 | 说明 |
|---|---|---|---|
| `mavlink_signing_enabled` | bool | `false` | 关闭时行为与引入签名前完全一致：不签名、不校验，签名帧与未签名帧都照常接收 |
| `mavlink_signing_key` | string | `""` | 64 位十六进制 = 32 字节；规范化 trim + 小写；全 0 拒绝。**只写 settings.json 与后端内存** |
| `mavlink_signing_link_id` | 0..=255 整数 | `0` | 地面站出站签名帧的 link id（`signature_link_id`） |
| `mavlink_signing_allow_unsigned` | bool | `false` | 仅在 `mavlink_signing_enabled=true` 时有意义。`false` = 严格模式：未签名的 v2 帧与 MAVLink v1 帧一律拒收；`true` = 放行并计入 `rx_unsigned`（仍会校验所有带签名位的帧） |

* **默认严格**：显式开启签名后，攻击者无法通过剥离签名位做降级注入。首连尚未配置同一密钥的飞控时，其 HEARTBEAT/遥测被拒收 → 5 秒无心跳触发重连；此时需要给飞控配置同一密钥，或在界面显式勾选「允许未签名帧」逐步启用（安全性降低，界面有说明）。
* **出站**：会话启用签名后一律写 MAVLink v2 签名帧（`IFLAG_SIGNED`，尾部 link_id + 48-bit 时间戳 + 6 字节 SHA-256/48 签名）；即使入站观察到 v1 也不降级到 v1。未启用时沿用原来的版本跟随逻辑。
* **入站分类**（CRC 已由 crate 过滤）：
  * v2 且置签名位 → `SigningData::verify_signature`：合法 → `rx_signed++` 并投递；错误密钥/篡改/流内重放（同一 `(link_id, sysid, compid)` 流时间戳不递增，或新流时间戳落后当前流超过 60 秒）→ `rx_bad++`、`rx_rejected++`，跳过并继续读下一帧；
  * v2 未置签名位或任意 MAVLink v1 帧 → `allow_unsigned=true` 时 `rx_unsigned++` 并投递，否则 `rx_rejected++` 并跳过。
* 坏帧不会结束读循环（与 crate `read_*_signed` 跳过并继续的行为一致）；CRC 校验失败或未知 msgid 的帧不计入 `rx_bad`/`rx_rejected`。
* **防重放边界**：入站流内防重放由 crate 的 `SigningData` 状态保证（进程内、每条会话一份）；跨会话/跨重启的入站重放保护依赖飞控端时间戳严格递增与两侧时钟不落后超过 60 秒。出站有跨重启水位（见 §3）。签名不做加密，也不隐藏元数据。

## 2. 密钥管理与脱敏

* 任何返回前端的设置 JSON（`GET /settings`、`POST /settings` 的 `settings`）都把 `mavlink_signing_key` 置为空串，并给出 `mavlink_signing_key_set: bool` 与只读占位说明 `mavlink_signing_key_placeholder`；原始密钥不回显、不写日志、不进审计记录（`settings.change` 审计里的补丁会先抹掉密钥字段）。
* `POST /settings` 的签名字段（局部补丁，没给的保持原值）：
  * `mavlink_signing_key`：空串 / 纯空白 / 等于占位串 `已设置，留空保持不变` → 保持原密钥不变；否则必须是 64 位十六进制（允许首尾空白、大小写；内部空白、`0x` 前缀、全 0 拒绝），按 trim + 小写作规范化。
  * `mavlink_signing_key_clear: true` → 清除已保存密钥；与新密钥同时提交报 400。
  * `mavlink_signing_link_id`：必须是 0..=255 的整数（小数/负数/字符串/null 报 400）。
  * `mavlink_signing_enabled`、`mavlink_signing_allow_unsigned`：存在时必须是布尔。
  * 结果状态为「启用但无密钥」→ 400。非法输入一律 400 `{"error":"..."}`，不修改内存、不落盘。
* 落盘：`settings.json`（沿用原有文件位置与权限）。密钥保存在本机磁盘，读取者可直接使用，需按机密文件保护数据目录。
* 生效时机：`gcsd::pump` 在**每次进入链路 pump 时**重新读取 `<data_dir>/settings.json`（首次连接、掉线重连、切换数据源、自动重连）。`POST /settings` 保存成功后若签名字段发生变化且当前链路 phase=`connected`，后端立即通过 `Hub::switch_link(当前端点)` 请 supervisor 用同一端点重开链路，新会话按新配置建立；未连接/回放/探测中不主动连接，下一次建链生效。响应带 `signing_reconnect: bool` 供界面提示。
* 启用但磁盘里的密钥无效（手工改坏等）：gcsd fail-closed，不建立未签名会话，发布 `state:"rejected"` + `error`，supervisor 退避重试并重新读取设置。

## 3. 时间戳与跨重启水位

* 时间戳单位：自 2015-01-01T00:00:00Z 起的 10 µs 计数（48 bit 线上字段）。
* 发送侧不使用 crate 私有状态里的时间戳（它只跟系统时钟、无法跨重启持久化）；mav-core 用 crate 的公开 `MAVLinkV2MessageRaw` API 封签，时间戳来自共享 `AtomicU64` 水位：`next = max(prev + 1, now)`，CAS 更新，并发下严格递增。
* gcsd 在数据目录保存 `<data_dir>/signing-state.json`：`{"last_timestamp": N}`（N = 已写出的最大时间戳）。每个 1 Hz tick 在值变化时原子写（tmp + rename）；链路结束时再补写一次。链路开始时会话以 `min_timestamp = N` 恢复（`fetch_max`），首帧严格大于 N，时钟回退也不回退；会话同时通过 `MavSession::latest_signing_timestamp()` 暴露当前水位。
* 已知窗口：进程崩溃/被强杀时，最多丢失最近约 1 秒（最后一次落盘之后）的水位推进；在系统时钟正常的机器上恢复时会取 `max(落盘值+1, 当前时间)`，不影响严格递增；若同时发生时钟回退 + 强杀，极端情况下重启后首帧时间戳可能不大于崩溃前最后几帧（接收端按重放拒绝）。正常退出/切换链路/心跳超时均会落盘最终值。

## 4. WebSocket 控制帧

### 4.1 `signing.status`（server → client，广播）

```json
{"type":"signing.status","enabled":true,"link_id":0,"allow_unsigned":false,"key_set":true,
 "rx_signed":120,"rx_unsigned":0,"rx_bad":0,"rx_rejected":0,"tx_signed":35,"state":"signed"}
```

| 字段 | 含义 |
|---|---|
| `enabled` | 当前链路会话是否实际启用签名 |
| `link_id` | 出站签名 link id |
| `allow_unsigned` | 是否放行未签名帧（含 v1） |
| `key_set` | 是否已配置密钥（仅布尔，**永不含密钥**） |
| `rx_signed` | 通过校验的签名帧数（本会话） |
| `rx_unsigned` | 放行的未签名帧数（含 v1） |
| `rx_bad` | 签名帧校验失败数（错误密钥/篡改/重放） |
| `rx_rejected` | 被丢弃帧总数 = `rx_bad` + 未签名被拒 |
| `tx_signed` | 本会话已签名写出的帧数 |
| `state` | `disabled` / `signed` / `unsigned` / `rejected` / `waiting`（见下） |
| `error` | 可选，仅配置无效等异常时出现（已脱敏） |

`state` 推导（`SigningStats::state`）：未启用 → `disabled`；收到过合法签名帧 → `signed`；否则有被拒帧 → `rejected`；否则收到过放行的未签名帧 → `unsigned`；否则（启用但尚未收到帧）→ `waiting`。收到过合法签名帧后仍保留 `rx_bad` 计数，界面以黄色提示「校验失败 N 条」。

* **广播时机**：gcsd 链路 pump 每 1 Hz tick 取一次快照，内容变化才经 `hub.broadcast_control` 广播（计数变化基本每秒一次）；新链路建立时也会立刻更新一次。无订阅者时不缓存。
* **新连接**：`hello` 额外携带 `signing`（同一快照，无密钥）；前端也可以在收到 hello 后发 `signing.get`。
* **无链路/回放**：尚未有链路 pump 写状态时，Hub 返回默认值 `enabled:false, state:"disabled", key_set:false`、计数为 0。链路断开后保留上一次 pump 的快照直到下一条链路更新。

### 4.2 `signing.get`（client → server）

```json
{"type":"signing.get"}
```
只回给请求者一条当前 `signing.status` 快照（不广播、不触发链路动作）。前端在收到 `hello` 后调用一次，并在重连后随 `hello` 重新获取。

### 4.3 `signing.verify`（离线原始帧验签，client → server）

```json
{"type":"signing.verify","frame_hex":"fd1c...","key_hex":"<64 位十六进制>","req_id":17}
```

| 字段 | 说明 |
|---|---|
| `frame_hex` | 单条 MAVLink v2 原始帧十六进制（含 STX `FD`、header、payload、CRC、link id、timestamp、6 字节签名）；允许空白分隔与大小写，必须以 `FD` 开头 |
| `key_hex` | 64 位十六进制（32 字节，非全 0）；仅用于本次计算，**不回显、不落盘、不写日志、不进入事件广播** |
| `req_id` | 可选（数字或字符串），在成功/错误答复顶层原样回显，用于丢弃迟到答复 |

这是**纯计算**请求：不改会话状态、不读写飞控，可在签名未启用时使用；同一连接同一时刻前端只保留一个 pending 请求（8 秒超时）。

成功答复（帧结构可解析）：

```json
{"type":"signing.verify.result","req_id":17,"signed":true,"valid":true,
 "sysid":1,"compid":1,"msgid":30,"sequence":7,"payload_len":28,
 "incompat_flags":1,"compat_flags":0,"link_id":7,
 "timestamp":37722895344357,"signature":"6929c37fb2d7","computed_signature":"6929c37fb2d7"}
```

| 字段 | 含义 |
|---|---|
| `signed` | 帧的 incompatibility flags 是否带 `IFLAG_SIGNED`（0x01） |
| `valid` | 仅签名帧且 `signature == computed_signature` 时为 true；未签名帧恒为 false |
| `sysid / compid / msgid / sequence / payload_len` | 从帧头与长度字段解出的原始值（支持 SYSID32 扩展头） |
| `incompat_flags / compat_flags` | 原始标志字节；未知 incompat 位会作为错误拒绝 |
| `link_id` | 帧尾签名 link id；未签名帧为 0 |
| `timestamp` | 帧尾 48-bit 原始时间戳（2015-01-01 起、单位 10µs）；未签名帧为 0 |
| `signature` | 帧里携带的 6 字节签名（12 位小写 hex）；未签名帧为 12 个 0 |
| `computed_signature` | 用请求里的密钥对「magic + header + payload + CRC 字节 + link id + timestamp」重算的 SHA-256 前 6 字节；未签名帧为 12 个 0 |

结构非法/输入错误答复：

```json
{"type":"signing.error","code":"bad_request","message":"帧被截断：实际 52 字节，按头部声明应为 53 字节","req_id":17}
```

触发 `signing.error` 的情况：缺 `frame_hex` / `key_hex`、密钥不是 64 位十六进制或全 0、空/奇数位/非十六进制、不是 v2（`FE` 是 MAVLink v1，不支持签名）、帧被截断、帧后有多余字节（包括一次给多条帧）、未知 incompat flags。错误信息只描述原因，不含密钥。

**离线验证的边界**：`signing.verify` 只回答「这条帧的 SHA-256/48 签名是否与给定密钥匹配、帧内容是否被改动」。它**不检查** CRC-16 是否正确、消息是否在当前方言内、时间戳是否过旧/重放；这些由实时会话层（`mav-core` + `SigningData`）负责。因此 `valid=true` 不等于「会话一定会接收这条帧」。未签名 v2 帧返回 `signed=false, valid=false`（仍解析头部字段），让界面显示「未签名帧」。

## 5. 界面

`web/src/lib/decode.ts`：`SigningStatusFrame` 加入 `ControlFrame`，`parseControlFrame` 防御式读取并对非法字段归一化（布尔只认 `true`，计数非负取整，`link_id` 夹在 0..255，未知 `state` 降级 `disabled`）；`signing.verify.result` / `signing.error` 走通用透传并保留 `req_id`。

`web/src/studio/signingFeed.ts`：普通对象单例 + transport/ingest（模式同 consoleFeed/videoFeed）；只保存已知字段。新增 `requestSigningVerify(frameHex, keyHex)`（8 秒超时、单 pending、`req_id` 关联、错误/超时清理）、结果防御式归一化（未签名帧的 `valid` 强制 false；不保存任何额外字段）、`signingTimestampToUnixMs` 与 `resetSigningFeedForTest`。

`web/src/studio/panels/SigningPanel.svelte`（核心面板 `signing`，三档标配，标题「MAVLink 签名」，分组「数据与日志」）：

* **配置区（本页直接配置签名，不再只指向设置抽屉）**：挂载时 `GET /settings` 读入签名子集（enabled / key_set / allow_unsigned / link_id，密钥永不回显）；可勾选启用、输入新密钥（password，可切换显示，留空=保持已保存密钥）、勾选清除密钥、设置出站 Link ID 0–255、选择允许未签名帧；`buildSigningConfigPatch` 做客户端校验后 `POST /settings` 只提交签名子集补丁，成功后重新读取并以提示说明「后端正在自动重连」或「下一次建链生效」；保存期间保留输入、密钥输入框始终清空。纯逻辑 `buildSigningConfigPatch / SigningConfigInput` 在 `signingFeed.ts`，单测见 §6。只配置本机 RGCS，不下发飞控密钥。
* 实时区：250 ms 镜像 `signingState`，展示徽标、出站 Link ID、严格/放行模式、密钥是否已配置、`rx_signed / rx_unsigned / rx_bad / rx_rejected / tx_signed` 计数与未启用/配置无效提示；可发 `signing.get` 刷新。
* 离线验签区：粘贴原始帧十六进制、输入密钥（password，可切换显示；不写 `localStorage`），调用 `signing.verify` 并展示结论（签名有效 / 签名无效 / 未签名帧）与明细（sysid/compid/msgid/seq/载荷长度/flags/link id/时间戳/帧内签名/重算签名）。提供「填入有效示例」「填入篡改示例」「清空」；示例是公开测试密钥 `0xA5×32` 与固定 ATTITUDE 帧，**仅用于演示，禁止用于真实飞控**。

`web/src/studio/SettingsDock.svelte` 的「MAVLink 签名」区块保留：启用开关、密钥输入（password，不显示真实密钥，留空保持不变）、清除密钥、Link ID（0–255）、允许未签名帧（含安全含义说明）、运行状态徽标与计数；保存走现有 `POST /settings`，保存后按 `signing_reconnect` 提示自动重连或下一次建链生效。

新增预设 `signing`「MAVLink 签名」（分组「调校与诊断」）：`signing` 面板 + `raw` 原始消息两列同屏。面板总数三档累计为 **12 / 40 / 49**，预设 **21** 套；`signing` 全档标配。

## 6. 验证（自动化 + 真实 PX4 1.18.0-rc 同密钥联调）

* `crates/mav-core/tests/signing.rs`（6 项会话级集成）：签名帧通过；严格模式下未签名 v2 / MAVLink v1 / 错误密钥 / 篡改签名 / 同一帧重放被拒且读循环继续；`allow_unsigned=true` 放行未签名并计数；未启用时原有行为不变；出站为 v2 签名帧、link id 正确、时间戳从持久化水位起严格递增、crate 验签器用同密钥通过/错密钥失败、重启后新会话时间戳严格大于落盘值；两套签名会话通过内存 duplex 回环互换签名心跳。
* `crates/mav-core/src/signing.rs` 内单测：时间戳换算/单调递增/恢复水位/状态摘要/水位文件回环；新增离线验签单测覆盖同密钥通过、错误密钥失败、篡改 payload/签名失败、未签名帧解析、v1/截断/多帧/坏 STX/未知 flags/奇数位/非十六进制/密钥格式拒绝、大写与空白分隔。
* `crates/server/src/settings.rs` 内单测：默认关闭且默认严格、密钥校验/规范化/脱敏、link id 范围、落盘保留密钥但对外 JSON 不含密钥、审计补丁脱敏。
* `web/scripts/test-signing.mjs`（9 项）：hex 校验、`signing.status` 解码、feed 状态/不含密钥/`signing.get`、状态摘要；`signing.verify` 请求字段与 `req_id` 关联、结果归一化（未签名帧强制 false、不保留密钥字段）、`signing.error` 拒绝、超时清理、单 pending、客户端预校验、时间戳换算；`buildSigningConfigPatch` 的密钥留空保持、新密钥规范化、清除 key_clear、清除+新密钥冲突、启用无密钥/清除唯一密钥仍启用拒绝、Link ID 非整数/越界拒绝。
* 真实 debug `gcsd`（只读连接真机 PX4 1.18.0-rc）+ WS 离线验签冒烟（`.tmp/signing-verify-e2e.mjs`）：**39 项断言通过**——`signing.get` 默认关闭快照；有效演示帧、空白/大写输入、错密钥、篡改载荷/签名、未签名帧、v1/截断/多字节/坏 STX/坏 flags/缺字段/坏密钥全部符合预期；响应不含密钥。
* Edge headless（CDP）+ 真实 debug `gcsd` 界面冒烟（`.tmp/signing-ui-smoke.mjs`）：**22 项断言通过**——默认未启用提示、实时计数卡、有效示例显示「签名有效」及全部明细、篡改示例「签名无效」、全 0 密钥客户端拦截、v1 帧后端错误显示、未签名判定、清空、密钥不入 `localStorage`、页面无未捕获异常。
* **真实飞控同密钥签名联调（2026-12-15，PX4 1.18.0-rc · Quadrotor · uid `0x3034511631343739`，COM14 USB CDC）**：先读取 HEARTBEAT 确认 `ARMED=false` 且飞控帧全未签名（`SIGNED_FRAMES=0`）；发送 unsigned `SETUP_SIGNING`（随机 32 字节密钥，目标 sysid=1/compid=1，非全 0）后飞控开始输出带 `IFLAG_SIGNED` 的帧；RGCS 侧配置同一密钥、`mavlink_signing_enabled=true`、`mavlink_signing_link_id=1`、`allow_unsigned=false` 后重连 COM14：
  * WS 实时计数：链路稳定连接且 `hb_age_s≈0.38s`、`state=signed`、`enabled=true`、`key_set=true`、`link_id=1`；8 秒窗口内 `rx_signed` 从 0 增至 **3436**、`tx_signed` 增至 **24**，`rx_unsigned=0`、`rx_bad=0`、`rx_rejected=0`。
  * Edge 实时签名面板（实际安装在运行中的 RGCS 后端 `127.0.0.1:47823`）：**11 项断言通过**——徽标「已启用 · 已收到签名帧」、严格模式、Link ID 1、密钥已配置；`rx_signed` 计数 **6899→7223**、`tx_signed` **36→37** 持续增长，`rx_unsigned/rx_bad/rx_rejected` 始终为 0，页面无未捕获异常；截图 `.tmp/signing-live-real-fc.png`。
  * **页面内配置真机闭环**：Edge headless 在临时 debug `gcsd`（独立数据目录、COM14 已签名的 PX4）面板内完成真实配置，**18 项断言通过**——初始未启用/无密钥/Link ID 0；非法密钥客户端拦截且不写后端；页面输入随机密钥、勾选启用、Link ID 1、严格模式保存，提示自动重连；后端 `enabled/key_set/link_id=1/allow_unsigned=false` 且响应密钥为空；实时状态自动变 `signed`，`rx_signed 236→1681`、`tx_signed 16→18`，`rx_unsigned/rx_bad/rx_rejected=0`；随后同页取消启用、勾选清除密钥、Link ID 归 0 保存，配置恢复默认并提示签名未启用；无未捕获异常。截图 `.tmp/signing-config-live.png`。
  * **恢复**：测试后发送带当前密钥签名的 `SETUP_SIGNING`（全 0 密钥 + timestamp=0，link_id=2）禁用签名，原始串口复核恢复为 `SIGNED_FRAMES=0`、`UNSIGNED_FRAMES>0`、`ARMED=false`；RGCS 设置恢复 `enabled=false`、`key_set=false`、`link_id=0`、`allow_unsigned=false` 并重连为正常未签名状态。测试密钥是随机生成、仅存于临时文件并在测试后删除，未写入文档。
* **仍未验证**：ArduPilot 同密钥签名联调、跨设备时钟偏差专门测试；真实链路 `rx_bad` 的坏密钥/重放负例仍由既有会话测试覆盖，离线 `valid=true` 不替代会话层 CRC/防重放判断。

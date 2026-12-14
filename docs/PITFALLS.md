# 已知陷阱清单

> 配套：NEXT-GEN-GCS-PLAN.md / NEXT-GEN-GCS-TASKS.md
> 本文件记录**实测得来的**陷阱，不是理论推测。每条都有具体后果。

---

## A. 协议层铁律（违反即连不上或变砖）

### A1. MAVLink 必须 v1 + v2 双栈
ArduPilot 4.0+ 默认 v2，但大量在役飞控（3.5 及更早）**只支持 v1**。
- 帧头格式不同：v1 = `0xFE` + 5 字节头；v2 = `0xFD` + 9 字节头（含 3 字节签名位）
- CRC 计算有差别：v2 的 CRC_EXTRA 参与位置不同
- **做法**：收帧时按首字节自动识别，发帧时按协商结果

### A2. 心跳必须 1 Hz，不能"优化"
飞控靠心跳判断地面站是否在线。低于 1 Hz 会触发地面站失联告警，甚至影响部分失控保护逻辑。
- **不要**因为"数据没变"就不发

### A3. 参数协议是逐条请求-应答
`PARAM_REQUEST_READ` / `PARAM_VALUE` 一次一个参数。
- **不能**改成批量请求或流式
- 必须实现超时重传（SITL 稳定，真实链路会丢包）
- 并发窗口建议 8–16，太多会丢包，太少拉 2800 参数要几分钟

### A4. DataFlash 格式是 2009 年的
`.bin` 是固定长度记录流，由 `FMT` 消息定义后续消息的字段布局。
- 消息 ID 有大量历史遗留，必须全部支持
- **不能**"现代化"成 JSON 或压缩格式

### A5. v2 payload 尾部零截断
已写在上文（README 里也有）：v2 会把 payload 末尾的 `0x00` 去掉，`len` 是实际长度。
解析时必须按 msgid 的固定长度补零。`mavlink` crate 已处理，手写解析必踩。

### A6. **`SET_MESSAGE_INTERVAL` 是命令，不是消息**（2026-12-06 实测）

MAVLink 里有两个名字几乎一样的东西，而 **ArduPilot 只认其中一个**：

| | id | 形态 | ArduPilot |
|---|---|---|---|
| `SET_MESSAGE_INTERVAL` 消息 | 244 | 独立消息 | **不处理**（`GCS_Common.cpp` 里没有 `MAVLINK_MSG_ID_SET_MESSAGE_INTERVAL` 分支） |
| `MAV_CMD_SET_MESSAGE_INTERVAL` 命令 | 511 | `COMMAND_LONG`.command | 处理（`handle_command_set_message_interval`） |

**实测症状**：发消息 244 之后，SITL 只回它自己的 1 Hz 心跳，
`ATTITUDE` 一条都不发，前端全部字段显示 `n/a`，日志里没有任何报错。
改成 `COMMAND_LONG{command=511, param1=msgid, param2=interval_us}` 后流率立即生效，
rx 从 **1 msg/s 变成 78 msg/s**。

**另一条**：请求数据流必须**在收到飞控 HEARTBEAT 之后**发——此刻才知道目标 sysid，
且 ArduPilot 只对已识别的 GCS 开放流率设置。

**还有**：ArduPilot 的 `cap_message_interval()` 会夹紧最高频率。请求 50 Hz 实测拿到
约 28 Hz（`attitude_age` ≈ 0.036 s），属正常，不要以为是 bug。

### A7. **任务 index 0 是 home，飞控会静默丢弃对它的写入**（2026-12-06 实测 + 源码证据）

`AP_Mission::replace_cmd`（`libraries/AP_Mission/AP_Mission.cpp:529-533`）里写着：

```cpp
// Writing index zero is not allowed, it must be home
if (index == 0) {
    // Really should be returning false in this case, but in order to not break things we return true
    return true;
}
```

**它会撒谎说成功。** 后果：

- 上传 `seq=0` 的航点被丢掉，但飞控回 `MAV_MISSION_ACCEPTED`
- 界面显示“上传成功”，下载回来发现**第一条坐标变成 0**（或者少一条）
- 实测症状：上传 2 条，下载回 2 条，但 `#0` 是 `(0,0)` 而 `#1` 正确

**正确做法**：上传时在 seq=0 放一个 home 占位（内容随意，飞控不写），
真实航点从 **seq=1** 开始。下载同理：seq=0 是 home，比对要从 1 起。

**验收脚本必须按这个偏移比对**，否则永远差一条。

### A8. DataFlash 里**除 0x80 外一个常量都不能硬编码**（2026-12-06 用 3 份真实日志实测）

原文 A4 说"0x81=FMTU / 0x82=PARM"，实测**不成立**，而且这几个号段**会漂移**：

| 消息 | 样本1 | 样本2 | 样本3 |
|---|---|---|---|
| FMT | 0x80 | 0x80 | 0x80 |
| FMTU | 0x74 | 0x76 | 0x72 |
| UNIT | 0x75 | 0x77 | 0x73 |
| PARM | 0x20 | 0x20 | 0x20 |

只有 `LOG_FORMAT_MSG = 128` 在 ArduPilot 源码里被注释钉死，其余都是枚举自增值。
**结论：FMTU/UNIT/MULT/PARM 全部走 FMT 表查，不许写死 type 号。**

同类的还有：

- **消息 type 号本身也会变**：ATT 在样本1/2 是 `0x48`、样本3 是 `0x46`；IMU `0xA4/0xA3/0xA3`
- **同一消息的字段在不同固件不同**：ATT 在样本1/2 是 `QffffffB`（8 字段），
  样本3 是 `QccccCCCCB`（10 字段，姿态还是 int16/100 定点）。**必须按 FMT 动态解析**
- **`Z` 是 `char[64]` 不是 32**（`AP_Logger.cpp` 的 `Write_calc_msg_len`；用 FMT 自身
  的 `"BBnNZ"` 声明长度 89 反推只有 Z=64 对得上）
- **`M`（uint8）是最容易漏的类型**：漏了会让 MODE 这类消息整条降级成"跳过"并报 length_mismatch
- **没有 `MOD` 这个消息**，DataFlash 里叫 `MODE`（`QMBB` = TimeUS,Mode,Reason）

**验证方法**：三份真实日志 `length_mismatch` 全为 0、`未知 type` 全为 0。
文件末尾各有 12–37 字节失步，那是**掉电截断的最后一条记录**，不是解析错
（`stats.first_desync_at` 能区分"末尾掉电"与"中间坏块"）。

### A9. 参数写入**不可能并发**——不是我们的实现选择，是协议限制

实测（`node scripts/bulk-write-test.mjs ws://127.0.0.1:8080/ws 30 <WINDOW>`）：

| 在途窗口 | 结果 | 耗时 |
|---|---|---|
| **1（串行）** | done=30 failed=0 | 704 ms（23 ms/条） |
| **3（流水线）** | **done=3 failed=27** | 247 ms |

**为什么窗口 3 会失败**：

`PARAM_VALUE`（飞控的参数回执）**只带参数名和值，没有请求序号**。
所以当 3 条同名参数的写入同时在途时，回执无法区分是响应哪一次请求——
我们只能按**名字**匹配在途项，于是第一条回执让第一条落定，其余两条
却拿不到属于自己的回执，最终判失败。

这不是实现缺陷：MAVLink 协议里根本没有给参数写回执编号的字段。
所以「串行」是唯一可行的做法，前端 `paramBackup.ts` 的队列（每落定一条才推下一条）
不是保守，而是**必须**。

**但实现比上面这段更严格，这点要单独说清**：

```rust
// crates/gcsd/src/param_write.rs
let busy_with = g.as_ref().map(|p| p.name.clone());
if let Some(prev) = busy_with {
    // 拒绝："上一条写入（{prev}）还没回执"
}
```

`inner` 的类型是 `Option<Pending>` —— **同时只允许一条在途**，
**不是同名冲突，是任何两条都不行**。

我一度以为"用不同参数名就能测流水线"，实测 `done=3 failed=297`（窗口 3、300 条、
不同名字），证伪了这个想法。串号风险是**协议层**的，与名字无关；
后端只是把它变成了硬约束。

> 早先 `bulk-write-test.mjs` 的注释写着"队列容量只有 4"，那是错的。
> 已经改掉了——**一个写错的注释让我多绕了一整轮**。
> 文档里的数字如果没对着代码核过，就都是待验证的。

**代价**：1300 条备份恢复约 30 秒（23 ms/条 × 1300）。这个时间换不掉。

**一个反例值得记**：第一版测试一口气发 50 条，得到 `done=1 failed=7 busy=42`——
那是**测试写法错**（后端队列容量 4，超出回 busy），不是实现问题。
写测试之前先看清真实调用方是怎么做的（前端自己排队），
否则会拿一个不存在的场景去证明一个问题不存在。

---

## B. 单位与坐标（最容易错，错了不报错只是数据全偏）

### B1. 航点坐标是 int32 度 × 1e7
`MISSION_ITEM_INT` 使用 `x = 度 × 1e7`。写成浮点度会偏到几万公里外。
- 例：`47.3977419` → `473977419`
- 注意负数截断方向（应向零截断，不是 floor）

### B2. 高度单位混乱
| 消息 | 字段 | 单位 |
|---|---|---|
| `GLOBAL_POSITION_INT` | `alt` / `relative_alt` | **毫米** |
| `VFR_HUD` | `alt` | 米 |
| `MISSION_ITEM_INT` | `z` | 米 |
| `SCALED_PRESSURE` | `press_abs` | hPa |
| `SYS_STATUS` | `voltage_battery` | **毫伏** |
| `BATTERY_STATUS` | `voltages[]` | **毫伏** |

**规则**：内部统一 SI（米/秒/伏/度），显示层转换。**每个字段的注释必须写明来源消息和原始单位。**

### B3. 时间字段不是 Unix 时间
- `time_boot_ms` = 飞控开机后的毫秒数，会回绕
- `time_usec` = 开机后的微秒，会回绕
- 要算绝对时间必须自己加基准

### B4. 角度有 int16 度和弧度两种
- `ATTITUDE.roll/pitch/yaw` 是**弧度**
- `VFR_HUD.heading` 是**度（0-360）**
- `GPS_RAW_INT.cog` 是**厘度（度 × 100）**

---

## C. 地图与坐标系（中国大陆必踩）

### C1. GCJ-02 火星坐标偏移（偏移量已实测）

中国大陆的地图瓦片（高德、百度、腾讯）使用 **GCJ-02**，而飞控提供 **WGS84**。

**实测值（2026-12-06，`scripts/geo/probe.mjs`，证据见 `docs/PROVIDERS.md`）**：

| 位置 | 东向 | 北向 | 直线距离 | 方位 |
|---|---|---|---|---|
| 北京 39.9087,116.3975 | +533.1 m | +155.2 m | **555.3 m** | 74° |
| 武汉 30.5928,114.3055 | +521.8 m | −266.4 m | **585.8 m** | 117° |
| 苏黎世 47.3977,8.5456 | 0 | 0 | 0 m | —（境外不偏移） |

> 原文写"几十到几百米"**偏小**：实测两处都**超过 500 m**，且**方向随位置变化**（74° vs 117°）。
> 所以：按 **≤1 km 留容差**，**不要硬编码偏移方向**，必须逐点计算。

- 不做转换，航点会显示在错误位置（555 m 在飞行尺度上是致命的）
- 百度额外用 **BD-09**（GCJ-02 之上的第二次偏移），且用百度自有投影而非标准 XYZ
- **必须先确定每个瓦片源用哪个坐标系**（`data/providers.yaml`），再在渲染层转换
- 顺序是 **先在经纬度上偏移，再做 Web Mercator 投影**（见 C2）

### C2. 瓦片编号与投影
标准 Web Mercator（EPSG:3857），瓦片 `(z, x, y)`。

**"高德的 y 轴与 OSM 相反"是错的（已实测推翻）**：5 个端点（OSM 标准/HOT、高德路网/卫星、Esri）
**全部是 XYZ（y 向下）**，没有一个需要翻转。翻转是 **TMS vs XYZ** 的差别，与"哪家地图"无关。

- `tile_scheme` 仍作为字段保留在 provider 表里（将来遇到 tms 源要能表达），但**不许全局假设翻转**
- 偏移与投影的顺序必须是 **GCJ-02 偏移 → 投影**。实测支持：北京 z=15 偏移 145.5 px，
  z=16 理论 291.0 px，正好 2 倍——只有"先在经纬度偏移"才会随缩放成比例
- 极区（|lat| > 85.05°）需要单独处理（MP 曾经在地图拖拽到极点时崩溃过）

### C3. 本地化名称不能当 ID 用
**实测案例**：MP 的 `FlightPlanner` 用 `GMapProviders.List.FindIndex(x => x.Name == "BingHybridMap")` 找默认地图。
但 `Name` 是会被本地化的（中文版变成「必应混合地图」），导致中文环境下**永远找不到**，默认地图失效。

**规则**：任何"查找"都必须用**稳定的 ID / 枚举 / 常量**，绝不用显示名称。

---

## D. 参数与配置

### D1. 参数值是字符串，解析要防御
飞控返回的参数值是字符串，必须 `TryParse` 并处理空值、`NaN`、超范围。

**实测案例**：MP 的 `ConfigBatteryMonitoring.zh-Hans.resx` 里，某个下拉项的值被写成
`en-US: 1: APM2 - 2.5 non 3DR`（多语言对比 dump 混进了值里），
而代码做 `Substring(0,2)` 再 `int.Parse` → **直接抛 FormatException**。
同类问题还有全角冒号 `9：Durandal`（`int.Parse("9：")` 失败）。

**规则**：
- 解析前校验格式，失败要优雅降级并日志告警
- **禁止**直接 `int.Parse` / `double.Parse` 用户可见的字符串

### D2. 位掩码参数
`FLTMODE_CH`、`SERIAL1_PROTOCOL` 之类是枚举；但 `ARMING_CHECK`、`LOG_BITMASK` 是**位掩码**。
元数据里会用 "Bitmask" 类型标注，必须按位编辑，不能当普通整数。

### D3. 多实例索引
电池、IMU、GPS、罗盘都有 1..9 多实例。
- 参数形如 `BATT2_VOLTAGE_MULT`、`INS3_ACCSCAL_X`
- 显示值必须带实例号，否则用户分不清（MP 曾把所有电池的显示名都写成同一个 "Bat Voltage (V)"，导致界面上分不出这是第几块电池）

### D4. 固件版本差异
同一个参数名在不同 ArduPilot 版本可能：
- 单位不同
- 取值范围不同
- 已废弃但仍存在
- 新增但元数据里没有

**规则**：元数据里没有的参数，用**通用渲染**（只显示名和值），不要套用别的参数的范围校验。

---

## E. 联调与部署

### E1. 串口 / TCP 独占 —— 但 SITL 有三个端口，**不需要 mavproxy**

**原则仍然成立**：一个端点同时只服务一个客户端。

**但 SITL 不是单端点**（2026-12-06 实测，此前文档写错了）：

ArduPilot SITL 启动时会开 **`5760` / `5762` / `5763`** 三路 TCP（对应 SERIAL0/1/2），
每一路都是完整的 MAVLink（v2），各自独立接受一个客户端。

实测证据：同一时刻跑两个 `gcsd`，一个连 `5760`、一个连 `5762`，
两边都收到 20 fps 推送、字段 1..42 齐全、`malformed=0`。

所以 **SITL 下的对照联调最简单的做法是分端口**：

```text
MP      → tcp:127.0.0.1:5760
新系统   → tcp:127.0.0.1:5762
```

`mavproxy` 只在两种情况下才需要：
1. **真机**：只有一个 USB 串口，确实要被两个程序共享时；
2. 需要 mavproxy 自己的日志/转发/多客户端广播能力时。

```bash
# 仅在上述情况使用
mavproxy.py --master=tcp:127.0.0.1:5760 --out=tcpin:127.0.0.1:5770 --out=tcpin:127.0.0.1:5771
# MP 连 5770，新系统连 5771
```

### E2. Windows 串口名超过 COM9 需要特殊写法
`\\.\COM10` 而不是 `COM10`。`tokio-serial` 已处理，但自己拼路径时要注意。

### E3. Linux 串口权限
用户需要在 `dialout` 组，否则 `PermissionDenied`。部署文档必须写明。

### E5. 用 PowerShell `Start-Process` 起 SITL 时，`--defaults` 的路径必须带引号

`Mission Planner` 这个目录名里有**空格**，而 `Start-Process -ArgumentList` 会把参数拼成
一个字符串再交给 Windows 解析，**空格处直接截断**：

```text
PANIC: Failed to load defaults from C:\Users\asus1\Documents\Mission
```

SITL 不会因此退出，而是**起得来但不发流**，gcsd 那边表现为
`5 秒没有心跳`、前端参数表停在 `retrying 0/未知` —— 看起来像协议或心跳的问题，
实际是启动参数被截断。这个症状我们排查了好几轮。

**正确写法**：给路径显式加引号

```powershell
Start-Process -FilePath ".\ArduCopter.exe" -ArgumentList @(
  "--model","+","--home","47.3977419,8.5455939,488,270",
  "--defaults","`"$env:USERPROFILE\Documents\Mission Planner\sitl\default_params\copter.parm`"",
  "--serial0","tcp:0"
)
```

成功标志：日志出现 `Loaded defaults from ...\copter.parm`，且 gcsd 打出
`参数拉取结束 received=1351 total=1351`。

> 顺带：`Get-NetTCPConnection -LocalPort 5760` 这类探测会**建立并断开**一条连接，
> 而这套 SITL 在最后一个 GCS 断开后会退出。所以不要在启动 SITL 后立刻探测端口。

### E4. Jetson Orin 上
- `aarch64-unknown-linux-gnu` 交叉编译产物可直接跑
- 串口设备通常是 `/dev/ttyTHS1` 或 `/dev/ttyACM0`
- 注意 USB 供电和枚举稳定性

---

## F. 前端 / 移动端

### F1. iOS Safari 后台断连
页面切到后台，WebSocket 会被挂起。
**必须**监听 `visibilitychange`，恢复时重连并重新订阅。

### F2. 不要用虚拟 DOM 跑高频数据
遥测 30–50 Hz × 510 字段。任何框架的响应式系统在这个频率都会产生大量垃圾。
**做法**：数据进双缓冲 `Float32Array`，渲染器直接读，只在低频 UI 上使用框架。

### F3. WebGL2 在移动端不一定全支持
某些扩展（如 `EXT_color_buffer_float`）在 iPad 上受限。
绘制代码要有降级路径（Canvas2D 兜底）。

### F4. 局域网 HTTP 的限制
部分 Web API 要求 HTTPS 或 localhost。局域网纯 HTTP 访问时，剪贴板、部分传感器 API 会受限。
- 若必须，用自签证书或 mkcert
- 但**不要**为此引入复杂的证书体系，先确认真的需要

### F5. Svelte 5：**子组件的 onMount 早于父组件**（本项目已踩三次）

这不是理论问题，是同一个坑在三个不同面板上重复出现：

| 面板 | 症状 | 根因 |
|---|---|---|
| 参数表 | 永远停在 `0/0`，无报错 | 面板 onMount 时 `setParamsSource` 还没跑，`requestList()` 发给 null |
| DSL 参数面板 | 所有值为空、cond 全判 false | 同上（只读不拉，且 source 未就绪） |
| 日志面板 | 永远显示"没有可用的连接" | 面板 onMount 时 log transport 还是 null |

**共同点**：失败**静默**——没有异常、没有日志，只是"什么都不发生"。

**修法（三个面板最终都用了同一套）**：
1. 面板侧：请求先记成 `pendingXxx`，不要假设 transport/source 已就绪
2. 装配侧：`setXxxTransport()` 与"连接建立"两个时机都要**补发**一次 pending
3. 用引用计数（`acquire/release`）保证多面板共存时不互相拆台

**判断方法**：如果某个面板"看起来在等数据但一直没数据"，先查 onMount 顺序，
不要去查解析或协议。

### F6. 普通对象 + 轮询的数据层，Svelte 模板必须读镜像变量

本项目有三处数据层刻意**不进响应式**（否则 20–50 Hz 会给框架制造大量垃圾）：
参数、命令、原始消息。它们在模块里是普通 JS 对象，由面板按固定间隔轮询。

**症状**：模板里直接读 `state.available`，值永远是最初那个 —— 按钮显示'（未连接）'
并被禁用，**哪怕链路明明是 connected**。没有任何报错。

**修法**：面板里维护一份 `$state` 镜像，轮询时赋值；模板只读镜像，
**永不直接读模块导出对象**。

已踩三处：参数（写入状态）、命令（可用性）、日志（transport 就绪）。

### F7. 重连后**不重新拉参数**（已修，2026-12-06 实测）

链路断开重连（飞机关机重开、拔线、数传掉线）后，gcsd 重连成功但**参数一直是空的**。

```text
INFO 链路已建立
INFO 本轮已在拉参数，跳过自动拉取 stage=Listing      <- 其实一条都没收到
（然后 18 秒内再没有任何 参数拉取结束）
```

两层原因叠在一起：

1. **上一轮的进度被 handle 记住了**：链路断开时参数服务会从 `Listing` 转成 `Retrying`，
   这个状态存在 `ParamsHandle` 里（不是链路任务的局部变量）。重连后新状态机是 `Idle`，
   但 `fetching()` 读的是这份**旧缓存**，于是误判成'已经在拉了'。
2. **即使换成本轮状态机的 `stage` 也不够**：浏览器标签页会自动重连并发 `params.list`，
   server 随即 `handle.request_all()`，把状态机推到 `Listing` —— 但此刻飞控还没准备好，
   一条 `PARAM_VALUE` 都没回。只看 `stage` 依然会判成'在拉'。

**修法**：判据改成「本轮 stage 非 Idle **且 received > 0**」（有真实进展才算在拉）；
并在 `reset_for_new_link()` 里同时清掉遗留的 `fetch_req` 请求位。

**验证**：`scripts/reconnect-test.ps1` —— 杀掉 SITL 再拉起，
要求日志里出现第二次 `参数拉取结束`。修前 4/5，修后 **5/5**。

**这类 bug 的可怕之处**：重连是成功的、心跳是通的、界面是连着的，
只有参数是空的。而从'连接状态'上完全看不出异常。

---

### F9. `null` 与 `undefined` 必须用 `!= null` 一起判（同一个坑踩了三次）

`paramsFeed` 的两个取值函数在没有数据时返回 **`null`**，不是 `undefined`：

```ts
getParamMeta(name): ParamMetaItem | null      // 没元数据 -> null
getParamValue(name): number | null            // 没值     -> null
```

写成 `!== undefined` 判断会让 `null` 通过，
于是"没有"被当成"有"，判断永远走错分支。

**三次实例**：

| 时间 | 位置 | 症状 |
|---|---|---|
| 第 29 轮 | `metaState()` | 状态永远判成 `ok`，显示"该参数没有枚举定义" |
| 第 46 轮 | 本次 | `withValue` 永远 > 0，"还没读到值"的提示永不出现 |
| — | 其余同类 | 只要涉及这两个函数的返回值 |

**做法**：
- 判断"有没有"一律用 `x != null`（同时排除 null 与 undefined）
- 判断"具体等于什么"（如 `r.value === null`）才用严格等于
- 反例：`FencePanel` 的 `rows.every(r => r.value === null)` 是对的——
  那里明确在问"是不是 null"，不是问"有没有"

**根因**：两个 API 的返回约定不一致（一个 `| null` 一个可能 `| undefined`）。
理想做法是统一成 `| null` 或都用 `undefined`，但改动面大；在那之前只能每次都记得。

---

## G. Agent 自身的行为陷阱

| 陷阱 | 应对 |
|---|---|
| **臆造规格**：不知道单位就假设是米 | 留 `TODO(unknown-spec)`，不许猜 |
| **顺手优化协议**：觉得逐条请求太慢就改批量 | 禁止。协议层不许"现代化" |
| **用显示名做逻辑判断** | 禁止。只用 ID / 枚举 / 常量 |
| **不加防御地 Parse 用户可见字符串** | 必须 TryParse + 降级 |
| **批量实现后面板一起验收** | 禁止。一个面板一验收 |
| **忘了并发会堆积未验证代码** | 验收带宽是瓶颈，不是 agent 数量 |

---

## H. 从 Mission Planner 学到的反例（避免重犯）

| MP 的问题 | 实测数据 | 新项目的对策 |
|---|---|---|
| 依赖版本失控 | 133 个包 / **16 个存在多版本冲突**（SkiaSharp 2.80.2 与 2.88.8 并存导致运行时撕裂） | workspace 统一 `[workspace.dependencies]` |
| 无测试 | **476 行测试 / 95 万行代码 = 1:2000**，CI 不跑测试 | 每 crate 必须有测试进 CI |
| 无发布纪律 | 331 个 commit 未进任何带版本号的发布 | 从第一天就打 tag、出产物 |
| UI 与领域逻辑耦合 | `FlightData.cs` 6766 行，协议+绘制+配置+线程混在一起 | 严格分层，ui 只依赖 api |
| 面板无抽象 | 61 个配置面板全部手写 WinForms | **先做声明式 DSL** |
| 在高频路径做昂贵操作 | `IsInDesigner()` 每次调用都 `Process.GetCurrentProcess()` 遍历全部进程，且在 10 Hz 回调里被调用 | 昂贵判断必须缓存（`OnceLock` / 初始化时算好） |
| 标识符被当普通词翻译 | `Maestro`（硬件名）被译成「大师」，导致跟踪器创建失败 | 标识符进保护名单，不参与翻译 |
| 语义反转 | 日志页把"请上锁"译成"请解锁"（安全相关） | 安全相关文案必须人工复核 |

---

## I. 每次提交前的自检清单

- [ ] 新增字段是否注明了**来源消息 + 原始单位**
- [ ] 是否有未经 TryParse 的字符串→数字转换
- [ ] 是否用显示名做逻辑判断
- [ ] 是否在热路径（>10 Hz）里做了昂贵操作
- [ ] 协议相关改动是否仍兼容 v1
- [ ] 坐标系是否明确（WGS84 / GCJ-02 / BD-09）
- [ ] 不确定的规格是否留了 `TODO(unknown-spec)` 并打了 warn
- [ ] `cargo clippy -D warnings` / `pnpm lint` 是否干### E6. 串口读取：**serialport 在 open 时会 tcflush，抢跑的数据全丢**（已定位并解决）

T0-004 一直标着“代码已写未测”。用 pty 造虚拟串口补测时，遇到一个非常迷惑的现象：

```text
INFO 打开串口 port=/dev/pts/2 baud=115200
INFO 链路已建立
WARN 5 秒没有心跳，判定链路失效 hb_age_s=5.94
```

打开成功、写方向正常，但**一帧都收不到**。而且时好时坏（3 次里 1 次成功）。

**根因**：`serialport` 在 open 末尾调用 `tcflush(fd, TCIOFLUSH)`
（`serialport-4.10.1/src/posix/tty.rs:173`），**把输入缓冲清空**。
如果对端在 open 完成**之前**就开始发数据，那些字节会被直接丢掉。

**怎么排除的其他可能**（每一步都有实验）：

| 怀疑 | 实验 | 结论 |
|---|---|---|
| pty 通路坏 | `dd if=$PTY bs=1 count=64` 读到标准 `fd 09 00 00 ...` | 排除 |
| termios 行规程 | 消费者就位后重设 `tty.setraw` 再投喂 | 排除 |
| 我们的读取循环 | `RUST_LOG=debug` 看到 `rx sysid=1 name=HEARTBEAT` | 排除 |
| 字节没进进程 | `/proc/<pid>/io` 的 rchar 增量 = 78251（与投喂字节数完全一致） | 排除 |
| Duplex 包装 | blanket impl，`SerialStream` 直接满足 | 排除 |

**修法（测试侧）**：等日志出现 `链路已建立`（= open 完成、tcflush 已发生）再开始投喂。
固化进 `scripts/vserial-test.sh`，**3/3 稳定通过**。

**这条对真实部署同样成立**：USB-TTL / 飞控要等主机打开端口后才开始发，否则开头几个帧会丢。
不是 bug，是串口的物理事实——但测试脚本不处理它，就会得到一个“时好时坏”的假故障。

---

净
### A10. 日志：**扩展名白名单必须三处一致，否则「下载完了但列表里没有」**（2026-12-08 实测）

日志目录有三处扩展名白名单（list / import / delete）。加 PX4 ULog 时只改了 import，
结果是：下载真机日志 → 文件确实落盘（9,000 字节，日志里写着"已落盘"）→ 但 `log.list`
不返回它 → 界面显示"没下载成功"。**两处代码都说自己成功，只有用户看到失败。**

规则：任何"按扩展名过滤"的地方，都写死成同一个常量数组，并互相引用。

### A11. tlog 解析：**两趟转换会把内存放大到文件大小的 13 倍**（2026-12-08 实测）

第一版是 `parse_bytes` → `Vec<TlogEntry>`（每条消息一堆 String）→ `to_logfile`。
34.7 MB 的 tlog 峰值 454 MB、1.80 s。而 300 MB 的 tlog（用户手上真有）会直接把进程打爆。

改成单趟（`parse_to_logfile`：解析一条就写进 blob，不保留中间结构）之后：**62 MB / 0.74 s**。

规则：给"文件 → 内存结构"写转换时，先想清楚峰值是几倍文件大小；
任何 `Vec<Struct with String>` 的中间层都是放大 5–10 倍的信号。

### A12. ULog 的 `_padding` 是字段，但不是数据（2026-12-08 实测）

PX4 会在记录尾部写对齐填充，ULog 的格式串里也包含 `_padding0` 这类字段。
合法宽度区间是 `[去掉尾部 padding, 含 padding]`：

- **不能**按"含 padding 的宽度"取字段（多出来的字节会让后面的记录错位）；
- **也不能**把中间的 `_padding` 剥掉（后面的字段偏移全靠它）。

实测：`px4-log40.ulg` 有 3 条记录带 3 字节尾部 padding；处理对了之后三个真机 .ulg
的 `resync / unknown_type / truncated` 全是 0。


### A13. 抽稀的输出**必须按时间升序**——否则前端画出折返锯齿（2026-12-08 实测，用户报障）

`log.series` 的抽稀是「每桶取 min/max」。第一版把两个极值**按值的顺序** push：
先最小值、后最大值。同一个桶里 max 的时刻可能早于 min，于是输出序列的时间戳
在局部是倒序的。两个后果都发生在**前端**，所以后端自测完全看不出来：

1. 按数组顺序连线 → 画出**折返的锯齿**（用户看到的就是这个）；
2. 前端按时间二分查找 → 直接失效，框选放大后窗口里「一个点都没有」。

修法：同一桶内按**时间**顺序输出两个极值（桶之间本来就递增）。
回归测试：`server/src/log_ws.rs::tests::downsample_keeps_time_order`。
前端另加一层保底（`toSeries` 检测到乱序就排序）——协议不能只靠一端守。

### A14. 稀疏段按像素列画 min/max 会变成阶梯，看着像抽稀坏了（2026-12-08）

密集时「每列一条竖线」是对的（保尖峰）；但放大到**点数少于像素宽度**时，
每列只有一个点，竖线退化成没有长度的线段，列与列之间再一横连——视觉上就是方波/阶梯。
现在的判据：`可见点数 <= 像素宽度 * 1.5` 就**点对点画折线**（那本来就是原始采样），
否则才走列聚合。

### F10. canvas 不能被 `{#if}` 销毁重建（2026-12-08，实测）

日志面板的曲线 canvas 原来放在 `{#if 分析视图} ... {:else} canvas {/if}` 里。
切到分析再切回来，canvas 元素被销毁重建，而 `createLogPlot()` 里的 handle 仍指向
**已脱离文档的旧 canvas**：曲线还在画（画在看不见的地方），但鼠标事件全落到新元素上——
表现是「放大/框选彻底没反应」。

修法：canvas 常驻，用 CSS `display:none` 隐藏。顺带 ResizeObserver 也能正常触发。

### F11. 200 ms 一次的镜像不能无条件 setSeries（2026-12-08，实测）

面板每 200 ms 把 logState 镜像进 `$state`，顺手调了 `plot.setSeries(...)`。
而 setSeries 会把视图重置成全览——用户框选放大出来的那一段 **200 ms 后自己跳回去**。
这条比「没有框选」更难查：拖拽明明生效了，但眼睛还没跟上就复原了。

修法：只比较**引用**（logFeed 每次换新数组），引用没变就什么都不做。

### F12. 恢复现场的两个变量必须分开（2026-12-08，实测）

「刷新后恢复上次的日志 + 字段选择」需要两样东西：要打开的**路径**（可以重试），
以及打开之后要重建的**字段组**（只能等 `log.opened` 回来才用得上）。
第一版合成一个 `pendingRestore`，并在「发送成功」时清掉——结果文件恢复了、字段丢了。
只测文件名会以为这功能是好的。


### A15. 抽稀必须**按视口**做，不能"打开文件时一次性做掉"（2026-12-08，用户质疑后改）

第一版 `log.series` 只有 `max_points`：打开文件按 4000 点抽一遍，之后前端无论
怎么缩放，手里都是这 4000 个点。放大到 1/30 的窗口后窗口里只剩一百多个——
**原始采样已经丢了，再也拿不回来**。用户看到的"点越放越稀、变阶梯"就是这个。

现在 `log.series` 带可选窗口 `t0`/`t1`（绝对微秒）：

- 全览：按像素列 min/max 抽到 `max_points`（≈ 2× 绘图区像素宽度）；
- 缩放/平移后：界面去抖 180 ms 带新窗口重新请求，**窗口内点数 ≤ 预算就原样返回**。

实测（apm-copter.bin，框选到 18 s 的窗口）：`downsampled=false`、4107 点——
和"全览一次性抽稀后放大的 3 个点"是两回事。

配套两条铁律：
1. 窗口应答必须 `keepView`（否则每次重新取数都把用户刚放大到的视图弹回全览）；
2. 平移**松手才通知**一次，拖动过程不取数（否则每帧一次 `log.series`，WS 直接打满）。


### F13. 分轴判断写反了，比没画更迷惑（2026-12-08，用户报障）

左右轴的第一版判据：`sp / baseSpan > 100`，baseSpan 还取自 `series[0]`。
这等于「**比分母大 100 倍才进右轴**」——于是 BARO 的 Press(≈96000) 与 Alt(≈400) 里，
Alt 被留在左轴，被 96000 的刻度压成一条贴底的线；右轴因为没有数据，画出 0.0~1.0 的假刻度。
用户看到的是「分了左右轴，但曲线没了」。

现在：基准取**最大跨度**，`baseSpan / sp > 50` 的小量级进右轴；没有数据就不画那根轴；
y 轴范围用 0.5%/99.5% 分位（一个 0 值不再能把整条曲线压平）。
另外图例可点击手动切换左右轴——两根轴装不下三组量级时，人能自己解决。

### E6. 串口「读到 0 字节」不是 EOF —— 真机一帧都收不到（2026-12-09，用户报障）

**现象**：`gcsd --source serial:COM5:115200` 连 Pixhawk 6C，日志是
`链路已建立` → 18 ms 后 `mavlink read error: Kind(UnexpectedEof)` → 无限重连。
一帧收不到，参数 0 条，`AUTOPILOT_VERSION` 无响应。
同一时刻：**Mission Planner 连得好好的，串口助手也能看到 `fd 09 00 00 …` 心跳**。

**根因**：Windows 的 COM 口在「这一刻没有数据」时也可能报告可读，
底层 `ReadFile` 返回 0 字节；`tokio-serial` 如实返回 `Ok(0)`，
而 `mav-core` 的读循环把 `Ok(0)` 当 EOF。于是链路刚建好就被判死。

为什么一直没暴露：TCP / UDP / SITL / 回放都不走这条路，
而 MP 与串口助手用的是**阻塞读**——0 字节在它们那里等价于「超时，继续等」，
语义完全不同。**同一个口，两种读法，两种结论**。

**修法**（`crates/transport/src/serial.rs`）：

1. `open()` 显式设 `timeout(100ms)` —— 不给 timeout 时 `serialport` 会把
   `COMMTIMEOUTS` 配成非阻塞；
2. 返回一个 `NoEof` 包装：`Ok(0)` 翻译成「1 ms 后再试」而不是 EOF；
3. 但**连续 30 s 都是 0 字节**时仍然返回 EOF —— 否则拔掉 USB 后链路永远挂着
   `connected`，用户看到一条绿链路配一架不存在的飞机（比误判更糟）。

**验证**：同一条命令现在 3 秒内拿到 `vehicle.info`：
`ArduPilot / ArduCopter 4.7.3 / Quadrotor`，`vendor_id=12642 (0x3162) product_id=83 (0x53)`，
参数拉到 799 条并继续补齐。

**教训**：`Ok(0)` 的语义由**设备类型**决定，不由 `Read` 决定。串口、管道、
`read(2)` 在 0 字节上的含义各不相同 —— 凡是自己决定「0 字节 = 结束」的地方，
都要能说清这句判断对**这个设备**成立。
### E7. tokio-serial 在 Windows 上每次往返多 29 ms —— 刷固件慢 9 倍（2026-12-09，用户报障）

**现象**：刷 1.5 MB `.apj` 用 205 s（7.8 KB/s），而官方 `uploader.py` 刷同一个文件只用 **21.9 s**。
一开始我把它归因于「PX4 bootloader 逐 word 写 flash 的物理成本」——**这个结论是错的**。

**实测**（同一块 Pixhawk 6C、同一条 `GET_SYNC` 往返、40 次取平均）：

| 实现 | 一次往返 |
|---|---|
| pyserial（阻塞 `ReadFile`） | **0.99 ms** |
| 裸 tokio-serial（`bench2` 例子） | **30.29 ms** |
| 我们的 `NoEof` 包装 + tokio-serial | 30.25 ms |

6378 块 × 29 ms ≈ 185 s —— 与第一版实测的写入 190 s 完全吻合。
所以慢的**不是设备、不是协议、也不是我们的 `NoEof`**，是 tokio-serial 在 Windows 上的唤醒开销。

**修法**：刷写专用一条**阻塞串口**（`crates/firmware/src/port.rs`，`serialport` crate），
整个刷写流程放进 `spawn_blocking` —— 与 uploader.py / Mission Planner 同构（它们本来就是阻塞的）。
MAVLink 链路继续用 tokio-serial：30 ms 的唤醒延迟对 1 Hz 心跳毫无影响，对刷写就是 9 倍。

改完实测：**1.5 MB / 25.8 s / CRC 0xd6f32994**，与官方脚本同一量级。

**教训**：性能问题里，「同一操作在两种实现下差 30 倍」必须**两边都量**。
只量自己这一侧（31 ms/块）就得出「硬件极限」的结论，等于把锅甩给设备 ——
而对照实验只要 20 行代码（`cargo run -p firmware --example bl_bench` vs `bench2`）。

### E8. MAVFTP 的三处协议错位把机载日志下载拖成 0 B/s（2026-12-10，用户报障「比 QGC 慢」）

**现象**：PX4 1.18（Pixhawk 6C / USB CDC，`serial:COM14:115200`）上下载 2.8 MB 的 `.ulg`，
10 分钟没下完（< 4.6 KB/s），界面进度长期停在 0；偶尔报
`MAVFTP 打开失败（飞控 NAK，错误码 3）`。同一台机器上 QGC 是几十秒下完。

**三个独立错误叠在一起**，修掉任何一个都还是慢，所以先前几次"看起来改了但还是不动"：

| # | 错在哪 | 后果 | 修法 |
|---|---|---|---|
| 1 | `parse_reply` 把**所有**应答的 `data[0]` 当错误码 | MAVFTP 的 ACK **没有 error 前缀**，于是每个数据包的第一字节（真实数据）被当成错误码、且整包被丢弃；`burst_pending` 被清 → 上层立刻再发一个 burst → 飞控从同一 offset 重发。进度永远是 0 | ACK 与 NAK 分开处理：只有 NAK 的 `data[0]` 是错误码 |
| 2 | PX4 的 burst 请求把 `size` 填成 `min(255)`，注释还写着"PX4 用 size 表示要读多少" | **错**。PX4 的 `_workBurst` 根本不读 `size`（长度由固件按 35 KB 一段自己管），它只做合法性检查：`size > 239` → `kErrInvalidDataSize`（=3）。每个 burst 都被 NAK 3 弹回，一个字节的日志都收不到 | PX4 分支发 `size = 0` |
| 3 | RESET 与 OPEN 连发 | PX4 的会话状态机不接受：OPEN 回 103（`kErrInvalidSession`）。`ftp_speed` 例子里早就写着这条，主程序没照做 | 收到 RESET 的应答后才发 OPEN |

**还有一处不算错、但用户会当成"下载慢"的**：PX4 的日志列表要遍历 `@MAV_LOG` 下 20 个日期目录，
每个目录死等 800 ms → **17 秒**列表。改成"静默 150 ms 或空应答即推进"后是 **6 秒**。
（注意：**不能用"应答不足 239 字节"判断目录列完了** —— 实测那样会漏掉一整目录，144 条变 133 条。）

**改完实测**（同一飞控、同一条 USB、`cargo build --release`）：

| 项目 | 修复前 | 修复后 |
|---|---|---|
| 2.8 MB `.ulg` | 600 s 未完成（< 4.6 KB/s） | **7.7–8.2 s = 340–361 KB/s** |
| 529 KB `.ulg` | 同上，进度 0 | 2.0 s = 264 KB/s |
| 日志列表（20 个日期目录） | 17 s | 6 s |
| 独立探针 `examples/ftp_speed`（同一协议、极简实现） | — | 325 KB/s |

**教训**：三个错都藏在"看起来合理的注释"里 —— 旧注释写着「PX4 的 OPEN 应答没有 error 前缀」，
但代码只对 OPEN 做了特例，没意识到**所有 ACK 都没有**。协议实现要按「ACK 语义」而不是
「我见过的那个固件的行为」写；每一条错都值得一个单测
（`mavftp::tests::burst_payload_keeps_every_byte` / `open_accepts_px4_style_size_only`）。

**回归口径**：`node scripts/log-speed-probe.mjs ws://127.0.0.1:8080/ws <id>`，
PX4 + USB 上 `kbps` 不得低于 **150 KB/s**，且 `stalls` 不得随文件变大而增长。

### E9. 装了地面站、飞控也能连，但**地图一片空白**（2026-12-13，用户报障「装好了不加载地图」）

**现象**：安装版（`.tmp/installed/rgcs-desktop.exe`）打开后地图全黑，其它面板正常。

**直接原因**：后端的瓦片代理根本没启用。

```
$ curl http://127.0.0.1:47823/tile/osm-de/4/13/6
瓦片代理未启用          [HTTP 404]
```

而前端瓦片层**只走本机代理**、没有直连回落（`web/src/lib/tiles.ts` 第 6 行写死了这条），
所以代理一挂，`/tile/*` 全 404 → 整块地图空白。

**为什么没启用**：`TileStore::new` 读的是 `<data_dir>/providers.yaml`，而安装版的 data_dir 落在
`%APPDATA%\com.rgcs.gcs\data` —— 那是个空目录。两处都漏了：

1. `tauri.conf.json` 的 `bundle.resources` 只打了 `web/dist`，`data/providers.yaml` 不在包里；
2. 负责释放它的 `ensure_providers` 定义在 `#[cfg(mobile)] mod web_assets` 里面 —— **只有 Android 构建存在这段代码**。

桌面分支解析 data_dir 时要求「目录里含 providers.yaml」才采用它（`desktop/src/lib.rs`），
落空后回落到 appdata 的空目录，而**没有任何代码去补这个文件**。

**修法**：`ensure_providers_desktop()`（`#[cfg(desktop)]`，`include_str!` 内嵌同一份 YAML），
在 `sidecar.spawn()` **之前**调用 —— 顺序不能反，gcsd 只在启动那一刻建 `TileStore`，没有热重载。

**教训**：`#[cfg(mobile)]` 里的「兜底初始化」最容易变成桌面端的盲区 —— 手机上因为
没有 data/ 目录树，被迫写了一套释放逻辑；桌面上「仓库里就有 data/」只在开发模式成立。
凡是「配置缺失就静默降级」的模块，都要问一句：**降级之后用户看到的是什么？**
这里降级的代价是整块地图消失，而日志只有一行 warn。

### E10. 大屏上字号像针尖（2026-12-13，用户报障「大屏幕看起来特别小」）

**现象**：2560×1440（Windows 缩放 100%）上，整套 UI 是 11–12px 排的密集仪表盘，
11px 就是 11 个物理像素 —— 能看清但费眼。

**为什么难改**：项目里 396 处硬编码 `font-size: 10/11/12px`，换成 rem 是不现实的工程，
而直接 `zoom` 会让 canvas 糊。

**关键区别（这条要记住）**：

| 手段 | 改的是什么 | canvas |
|---|---|---|
| CSS `zoom` | 合成层缩放 | **糊**。布局尺寸变了，`devicePixelRatio` 没变，位图被拉伸 |
| WebView2 `ZoomFactor`（Tauri `set_zoom`） | 布局缩放 | **清晰**。它会同步抬高 `devicePixelRatio`，hud/map/plot 按新 DPR 重绘 backing store |

所以缩放走原生 `set_zoom`，CSS `zoom` 只当**浏览器标签页**里的兜底。

**实现**：`desktop/src/lib.rs` 的 `default_ui_zoom()` 在首次导航前设一次，公式是
`(屏幕CSS宽 / 1920).clamp(1.0, 1.25)` —— 1920 屏 = 100%，越宽越大，**封顶 125%**。
用户在设置面板里可覆盖（`set_ui_zoom` 命令 + `web/src/lib/uiZoom.ts`，偏好只存 localStorage）。

**第一步踩空的地方**：最初按分档表给到 2560 → **150%**，用户当场反馈「字太大了」。

**第二步踩空的地方**：缩放生效后整页冒出滚动条（用户：「页面不要滚动才能看完」）。
`.app { height: 100dvh }` 的 dvh 取的是**未随缩放变化**的视口高度 —— 125% 下 .app 比
可见区域高约 25%，于是底部那排必须滚动才看得见。改成百分比链：
`html / body / #app { height: 100% }` + `.app { height: 100% }`，再加 `overflow: hidden`。
**百分比只认父容器多高，跟缩放因子无关**；需要滚的地方由面板自己滚。

**回归口径**：任何缩放下 `document.scrollingElement.scrollHeight === clientHeight`，
地图/HUD 面板内各自 `overflow: auto`。

### E11. 地图上整片「Map data not yet available」灰块（2026-12-13，用户报障「没数据就该用上一级放大，而不是报错」）

**现象**：某些缩放级别下地图中间露出一排灰底白字的 `Map data not yet available`，
周围却是有图的 —— 看起来像我们这边报错，其实是上游的占位图。

**根因**：上游对**没有覆盖**的区域不返回错误码，而是回 **200 + 一张灰图**：

| 源 | 占位图特征 |
|---|---|
| Esri World Imagery | 256×256，主色 `#cccccc` 占 94%，量化后只有 3 种颜色，2521 字节 |
| Bing 路网 | 256×256 纯色 `#f0e0e0`，159 字节 |

我们把它当正常瓦片**存进了磁盘缓存**。后果不只是显示灰块：命中磁盘就不再回源，
那张灰图**永久有效**（`Cache-Control: immutable`，7 天）。清掉服务端缓存也没用 ——
WebView2 的 HTTP 缓存里还有一份。实测当时 3262 张缓存里有 **629 张是灰图（19%）**，
集中在 esri-world-imagery（276）、esri-hybrid（321）、bing-road（26）。

**修法（三段，缺一段都不行）**：

1. **服务端识别**（`crates/server/src/tiles.rs::looks_blank`）：解码后缩到 32×32、
   按 4 bit/通道量化，**主色占比 ≥ 90% 且 色数 ≤ 6** 判为占位。命中则**不落盘**，
   写一个 0 字节的 `<y>.empty` 标记，回 **404**。
2. **前端主动要父层**（`web/src/render/map.ts`）：404 让 `entry.img === null`，
   父层兜底本来只 `peek`（查已解码缓存）—— 冷启动时父层也没下，于是满屏占位块。
   补一条：没画上时对 z-1..z-4 走 `cache.get()` **主动请求**（已存在时不会重复入队），
   优先级 +40 排在正片后面。
3. **清历史脏数据**：`scripts/purge-blank-tiles.py`（同一判据扫磁盘，删图 + 写标记）。
   不清的话，旧灰图仍在缓存里、且 WebView2 还有自己的 HTTP 缓存副本。

**判据的余量**（同一批缓存的对照，为什么阈值能定这么死）：

| 样本 | 主色占比 | 量化色数 |
|---|---|---|
| Esri 占位图 | 94.3% | 3 |
| Bing 纯色块 | 100% | 1 |
| 城区卫星图 | 16.3% | 96 |
| 海面卫星图 | 29.2% | 97 |
| 高德路网（白底为主） | 76.2% | 25 |
| OSM 标准样式 | 33.0% | 34 |

真实瓦片哪怕是大片海面也有近百种量化色。单测 `placeholder_tile_is_detected` /
`real_tile_is_not_placeholder` 守住这条线。

**教训**：**「HTTP 200 + 一张图」不等于「这里真的有数据」**。凡是要长期缓存的第三方内容，
都得问一句「这张图会不会是它自己的『查无此项』」。而且这类占位图一旦进缓存，
**清服务端缓存也不够** —— 客户端的 HTTP 缓存也留了一份，得连它一起清（或让 URL 变）。

### E12. 飞控连上了，但「拉取不到参数」；参数值还是一串魔法数字（2026-12-13，用户报障两次）

两个症状同一天报来，根因完全不同。

#### 症状 A：参数面板整个不可用

链路是通的（`link.status phase=connected vehicle=true`），但 `params.list` 回：

```json
{"code":"bad_request","message":"本进程未启用参数通道（gcsd --no-params）","type":"params.error"}
```

**根因**：`<data_dir>/apm.pdef.xml` 不存在 → `load_pdef_file` 失败 → 参数通道关闭。
**这和 E9 是同一个病**：桌面端从不释放这几份只读元数据（释放逻辑只写在
`#[cfg(mobile)] mod web_assets` 里），而安装版的 data_dir 是 `%APPDATA%\com.rgcs.gcs\data`，
全新安装时是空目录。

三份文件、三种不同的用户可见后果，全都不超过一条 warn：

| 文件 | 缺了会怎样 |
|---|---|
| `providers.yaml` | `/tile/*` 全 404 → **地图整块空白**（E9）|
| `apm.pdef.xml` | 参数通道关闭 → **一个参数都拉不到**（本条的 A）|
| `px4-parameters.xml` | PX4 上参数名/单位大面积对不上（ArduPilot 不受影响）|

**修法**：统一的 `ensure_data_files_desktop()` 一次把三份写到位，在 `sidecar.spawn()` **之前**调。
验证方式要「真」，别只测文件在不在 —— 临时把两份 XML 挪走（模拟首次安装），重启后
确认它们被自动补回来，并且参数通道恢复（`params.progress stage=done total=1370`）。

#### 症状 B：数值类参数显示成 `0.13500000536`

参数值是 MAVLink 的 **f32**。点开编辑框，里面是 `String(0.135f32)` = `0.13500000536`；
而 Mission Planner / QGC 都显示 `0.135`。

还有第二个不一致（第一次修完才暴露）：列表按 `increment` 做 `toFixed(d)`，
`ATC_RAT_PIT_D` 真实值 **0.0036**、increment=0.001 → 列表显示 **0.004**，
而编辑框显示 **0.0036** —— 同一行两个数，用户不知道信哪个。

**修法**：f32 的**最短往返表示**，两端各一份、算法一致：

| 端 | 实现 | 说明 |
|---|---|---|
| Rust（`params_ws::short_f32`）| `format!("{v}").parse::<f64>()` | f32 的 Display 走 Ryu，给的就是最短往返 |
| TS（`paramsFeed::shortestF32`）| 从 1 位到 9 位有效数字试 `toPrecision`，取第一个能 `Math.fround` 往返的 |

并且**列表不再用 `toFixed(increment)`**：increment 表达的是「这个参数的有效精度」，
不是「要四舍五入到几位」。真实值只有 0.0036 那么多信息，四舍五入反而凭空造了 0.0004 的误差。
现在列表与编辑框都走同一个函数，`0.0036` 就是 `0.0036`。

### E13. 整型参数全变成天文数字：`BATT_CAPACITY = 1162756100 mAh`（2026-12-13，用户对比 MP 截图）

**现象**：参数面板里 `BATT_CAPACITY` 显示 **1162756100 mAh**，Mission Planner 显示 **3300**。
顺带解释了更早的一个谜：`EK3_ENABLE` 一直是 0，其实飞控上是 1。

**根因**：`param_type` 报 INT32 时，`param_value`（一个 f32 字段）里放什么，**两家飞控不一样**：

| 飞控 | 载荷 | 实测样本 |
|---|---|---|
| PX4 | 整数的**位模式** | `IMU_INTEG_RATE` → `f32::from_bits(500)` = 5.6e-43 |
| ArduPilot | **真值** | `BATT_CAPACITY` → 3300.0；`STAT_RUNTIME` → 496098.0 |

我们只实现了 MAVLink 规范的字面意思（位模式），ArduPilot 上就变成
`3300.0f32` 的位模式 = **1162756100**。踩到这个是因为**一直是拿 PX4 在用**，
换成 ArduCopter 4.7.2 才显形。

**修法**（`params::IncomingParam::decoded_value`）：按「载荷本身是不是规整整数」分流——

```text
value.fract() == 0 && |value| < 1e9  →  ArduPilot 形态，直接用
否则                                →  PX4 形态，按位模式解
```

这条判据不靠猜飞控型号：位模式解出来的 f32 是 denormal 量级（1e-43），
而任何真的整数参数都不会长成那样；反过来，载荷若已经是规整整数，
再按位模式解只会得到 1e9 量级的垃圾。零值两条路一致（0 == 0）。

**验收**（同一台 ArduCopter 4.7.2）：

| 参数 | 修复前 | 修复后 | MP 显示 |
|---|---|---|---|
| `BATT_CAPACITY` | 1162756100 | **3300** | 3300 |
| `STAT_RUNTIME` | 1231… | **496191** | 496191 |
| `BATT_LOW_VOLT` | 1.1e9 量级 | **10.5** | 10.5 |
| `EK3_ENABLE` | 0 | **1** | 1 |
| `SERIAL1_BAUD` | 1.1e9 量级 | **57** | 57 |

**教训**：**同一个字段在不同固件里可以有不同约定，规范写的是其中一种**。
PX4 与 ArduPilot 对 `PARAM_VALUE.param_value` 的用法就不一样，而我们只在 PX4 上验过。
凡是有「位模式塞进浮点」这种电线格式技巧的地方，接第二种固件时都要**先抓一帧原始数据看**——
这次抓 `PARAM_VALUE` 原始帧（`param_value: 496098`）一分钟就定位了，比读代码快。

**顺带修掉的两处 MAVLink 接口缺口**（同一轮「检测 ArduPilot 的 MAVLink 接口」时发现）：

1. `SET_MESSAGE_INTERVAL`(511) 的服务端白名单只放行 IMU 三条消息（27/26/105），
   导致「消息速率」面板只能看不能改。官方文档（dev/docs/mavlink-requesting-data）
   明确：4.6/4.7 之后 `SRx_`/`MAVn_` 参数只是「开机按组预置」，**逐条控制只有这条路**。
   现在放开到任意 msgid，间隔 0.1–400 Hz，`-1` 表示停发。实测：ATTITUDE 10.2 Hz → 改成 5 Hz
   → 4.9 Hz，`COMMAND_ACK result=0`。
2. `REQUEST_MESSAGE`(512) 加进了白名单，**但映射表 `mav_cmd_of` 里没有对应项** ——
   表现是界面上一次静默 `timeout`（「这条命令没有 MAV_CMD 映射」）。
   补上 `512 => MavCmd::MAV_CMD_REQUEST_MESSAGE` 之后实测：请求 msgid 36，立刻收到 `SERVO_OUTPUT_RAW`。
   仓库里本来就有 `every_whitelisted_command_has_a_mapping` 这条测试（E7 那次事故的回归钉），
   **它当场就该失败** —— 教训是：加了白名单要立刻跑那条测试，别只 `cargo check`。

### E14. 全新安装后第一次打开就红字「目标计算机积极拒绝 (os error 10061)」（2026-12-13，用户报「为什么还是显示这个」）

**现象**：装好之后连接面板常驻一条红色错误，端点 `tcp:127.0.0.1:5760`，而同一台机器上
5762 明明是通的（`Test-NetConnection` 也证明 5760 连不上、5762 能连）。

**根因**：`gcsd --source` 的默认值是写死的 `tcp:127.0.0.1:5760`，而**桌面壳启动 sidecar
时不传 `--source`**。于是全新安装第一次打开就直奔 5760 —— SITL 的 5760 是单客户端
servertcp，别处占着就连不进来。用户看到的是一条常驻红字，很像「地面站坏了」。

**修法**：默认值改成 `auto`。`open_link` 展开 auto 时会走「用户的候选表 → 内置默认表」
并发探测，并且优先试 `last-link.txt` 里上次成功的端点。改完之后实测：装好直接启动，
端点自动落在 `tcp:127.0.0.1:5762`、`phase=connected`、心跳 0.8 s、错误为空。

**顺手把报错翻译成人话**（`friendly_link_error`）：原来直接把
`io 错误: 由于目标计算机积极拒绝，无法连接。 (os error 10061)` 甩到界面上 ——
这句话是对的，但对飞手没有任何可操作性。现在三种常见失败各给一句「下一步做什么」：

| 原始错误 | 界面文案 |
|---|---|
| 10061 / refused | 端口上没有服务在监听（连接被拒绝）：SITL 是否启动、5760 是否被别处占着、数传是否上电；不确定就点「自动连接」 |
| timed out | 地址不可达：检查网线/USB、是否同一网段 |
| busy / access denied | 串口被占用：先关掉 MP / QGC 这类占着串口的程序 |

### E15. 右键菜单「点 A 弹到 B」，而且「飞到这里」也飞到别处（2026-12-13，用户报「位置差太远」）

**现象**：地图上右键，菜单出现在点击点右下方几百像素处；点「飞到这里」，飞机也真的飞到**菜单那边**
（其实飞的是点击处 —— 用户以为点的是菜单位置）。

**根因**：WebView2 的 **ZoomFactor**（E10 为了字号给到 125%）会把 `style.left/top` 里的 px
**再乘一次缩放因子**渲染出去，而 `clientX` / `getBoundingClientRect()` 都是视觉坐标。

```text
点 (726, 461)              ← clientX/clientY（视觉坐标）
canvas.width / offsetWidth = 1.25   ← 界面缩放
style.left = 418px         ← 相对 canvas 的视觉偏移，直接塞进去
渲染位置 = 308 + 418×1.25 = 830    ← 实测值，偏差 104 px = 418×0.25
```

**修法**：写入前除以缩放比例。比例用 `el.getBoundingClientRect().width / el.offsetWidth`
量出来（`offsetWidth` 是布局 px，不含缩放），菜单在 `.cw` 里 `position: absolute`。
改完实测偏差 **dx=0 dy=0**。

**这一路上还修掉两个真 bug**：

1. `canvas.addEventListener('contextmenu', onContextMenu)` **写了两行** —— 右键触发两遍，
   编辑态删航点会删两个，非编辑态弹出两个叠在一起的菜单（看起来也像「位置漂了」）。
2. 先试过 `position: fixed` + `clientX`：**同样错**，因为 fixed 的 left/top 一样被缩放。
   换成 absolute 只是让「收边」能用容器尺寸算，缩放问题必须靠除以比例解决。

**影响面**：所有用 px 定位的浮层都会中招（`.morepop`、菜单、任何 tooltip）。

**同一轮又补了两个漏网的**（用户报「点右侧弹窗卡住、飞过去偏得厉害」「下侧也是」）：

1. **指针坐标也要过同一道换算**。`map.ts` 里画图用布局 px（`cssW = canvas.clientWidth`），
   而 `ev.clientX - rect.left` 是视觉 px —— 125% 下差 1.25 倍。
   后果不是「整体偏移」，而是 **`(sx - cssW/2)` 里两个数不同单位，越远离中心错得越多**，
   所以「点右侧飞过去偏一大截」。现在统一走 `localXY()`：`(clientX - rect.left) / scale`。
2. **收边不要「压」，要「翻」**。原来写 `min(坐标, 容器 - 菜单尺寸)`，
   在地图右侧/下侧点任何位置，菜单都停在同一个坐标 —— 用户的原话是
   「固定到某一片区域过不去了」。改成放不下就翻到指针另一侧（底边贴住指针），
   和系统右键菜单一致。菜单尺寸是视觉 px、容器是布局 px，比较前也要 ÷ scale。

九宫格回归（`ContextMenu` 在 3×3 个位置各点一次）：六个点偏差 `0,0`，
最下一行 `0,-220`（= 菜单高度，向上展开，符合预期）。
**判据**：在 125% 缩放下点一下，看浮层是否正好落在指针位置；差 (zoom-1)×坐标 就是这个问题。

**另附**：地图轨迹的锯齿（同一轮）—— 遥测字段是 f32，经度分辨率约 0.85 m，
每个采样点都被量化到 1 米网格上，画出来一格一格；Mission Planner 用 f64 所以是顺的。
现在链路任务把 `GLOBAL_POSITION_INT` 的 int32 原值算成 f64 存进 hub，由 1 Hz 的 `stats` 帧带给前端画轨迹。

**教训**：**缩放是一个横切关注点**。把「看着太小」改成 WebView2 ZoomFactor 的那一笔，
在 canvas 内是干净的（DPR 跟着变、按新 DPR 重绘），但在**用 px 定位的 DOM 浮层**上是灾难 ——
坐标来源（clientX）和写入目标（style.left）被缩放了一样的倍数，只有在两者的比例上才对得上。

**教训**：**默认值也是产品决策**。`--source` 的默认值在「有人显式传参」的开发场景下永远
不会暴露问题；一旦打包，它就是用户的第一印象。凡是「默认指向某个具体地址/端口」的参数，
都要问一句：这个地址在用户的机器上一定存在吗？

**教训**：

1. **f32 出网必须显式格式化**。直接 `json!({ "v": 0.135f32 })` 会先升成 f64，
   把二进制表示暴露给界面。这不是「精度问题」，是**没做序列化决策**。
2. **同一个量在界面上只能有一种写法**。列表一套规则、编辑框另一套，用户迟早会发现，
   而且发现的那一刻会怀疑所有数值。
3. 元数据类文件缺失的降级路径，**每一条都要能一眼对应到用户看到的现象**。
   这三份文件缺哪个、界面上是什么样，现在写在 `ensure_data_files_desktop` 的文档注释里 ——
   下一回出问题，先在注释里对照，而不是从 curl 开始猜。

### 自动连接的候选端点可编辑（不是 bug，是补的旋钮）

`auto_groups()` 是「什么都试一遍」：TCP 5760/5763/5762、本机串口 115200/57600、UDP 14550。
插了十几个 COM 口的机器上（USB 转串口 + 蓝牙 SPP + 虚拟串口各占一个），每次重连都要挨个探测一轮。

现在 `settings.json` 多一个 `auto_connect: ["tcp:127.0.0.1:5760", ...]`，设置面板里是多行文本框：
**空 = 内置默认表**，填了就只用你给的那几条。解析不了的项在 `normalize` 里丢掉（不会让建链报错），
上限 16 条。生效时机是**下一次建链**（重连 / 换数据源 / 重启），因为 `open_link` 每轮才读一次 settings。
量一下就知道为什么：2560 / 1.5 = **1706** 逻辑宽，仪表盘本来并排的三栏被挤成两栏，
信息密度反而下降。**缩放的目标是「跟屏幕走」，不是「越大越舒服」**；
而且上限要保守 —— 现在封顶 125%，2560 屏剩 2048 逻辑宽，跟 1920 屏接近，排版不会变形。

**同时踩到的坑**：Tauri 2 **没有** `dangerousRemoteDomainIpcAccess`（那是 v1 的字段，
写进去会直接让 `tauri-build` 的 build script 失败并报 `unknown field`）。
v2 的等价物是 `capabilities/*.json` 里的 `remote.urls`：

```json
{ "identifier": "default", "windows": ["main"],
  "remote": { "urls": ["http://127.0.0.1:*"] }, "permissions": ["core:default"] }
```

再配合 `app.withGlobalTauri: true`，页面上的 `window.__TAURI__.core.invoke` 才存在。
**别忘**：我们的页面是 gcsd 用 `http://127.0.0.1:<port>` 提供的，属于远程源，本地页面那套默认权限不适用。


### F14. 换飞控后**参数表里混着上一台的参数**（已修，2026-12-14 用户报障）

现象：参数面板满屏「（暂无参数说明）」，顶部红字「元数据与固件不匹配 · 覆盖 48%」，
而参数总数显示 **2503**，PX4 真机明明只有 1199 个。

```text
done · 1199 / 1199        <- 进度说拉了 1199
有元数据 1199 / 2503      <- 表里却有 2503 行
覆盖率 48%（1199/2503）
```

**根因不是拉取失败，是表里混进了上一台飞控的参数。** 铁证：表里同时存在

- ArduPilot 专有：`FRAME_CLASS=1`、`FRAME_TYPE=0`、`SERVO1_FUNCTION=33`、
  `ATC_RAT_RLL_P=0.2`、`EK3_ENABLE=1`、`LOG_BITMASK=180222`（**正是上一轮 SITL 的值**）
- PX4 专有：`SYS_AUTOSTART=4001`、`CA_ROTOR_COUNT=4`、`COM_FLTMODE1=2`、`EKF2_EN=1`

两套固件的参数不可能同时出现在一台飞控上。

机制：`ParamsHandle::publish()` 只做 `guard.insert(name, …)`，**从不删**。而
`reset_for_new_link()` 只复位 `received`/`total`/`stage`，参数值是**刻意保留**的
（原注释：「值由 handle 保留到新链路覆盖」）—— 这在**同一台飞控掉线重连**时是对的，
界面不会闪空白；但换飞控时新固件不会发旧参数，覆盖不掉的旧值就永远留着。

**「重新拉取」按钮也救不了**：它只置 `fetch_req` 标志位，不清 `values`。
用户唯一能做的是重启进程 —— 这就是「怎么弄都拉不对」的原因。

**修法**：`ParamsHandle::clear_values()`（清 values + 进度归零），由 **gcsd 在端点变化时**调用。
判据用端点而不是「每次建链」：`tcp:…:5760` → `serial:COM14` 是换设备，
同端点的抖动重连仍走保留路径，不会被误清。

**顺带修的**：PX4 在 `PARAM_REQUEST_LIST` 前会先发一条 hash 校验帧
（`param_index = -1`、名字 `_HASH_CHECK`），它不是参数。混进表里会多一行没有元数据的
`_HASH_CHECK`，覆盖率永远停在 99.9%（1199/1200）。`params_link::incoming_from_value`
改为返回 `Option`，按**名字**过滤它 —— 不能按 `index == -1` 过滤，
`PARAM_REQUEST_READ` 的单条应答同样是 `-1` 但那是真参数。

**验证**：修前 2503 条 / 48%；修后 **1199 条 / 100% / 0 条缺元数据**，红字消失，
说明文字全部正常显示。

**教训**：任何时候都要问「这个集合的生命周期属于谁」。参数值属于**当前链路**
（也就是当前那台飞控），不属于进程；进程级缓存必须能回答「什么时候该丢」。

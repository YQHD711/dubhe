# 进度：阶段 0 第一轮

> **这是一份历史记录**（2026-12-06 当时的实测输出，含当时的版本串 `gcsd/0.1.0`）。
> 当前状态与最新数字请看 [SUMMARY.md](SUMMARY.md)；版本与发版见 [README](../README.md) 与 [DEVELOPMENT.md](DEVELOPMENT.md)。

> ⚠ **文中的 `--synth` 与 `?mock=1` 已是历史**：合成数据源于 2026-12-14 删除
> （见 [DECISIONS.md](DECISIONS.md) D-016）。下面的命令块是**当时实际跑过的记录**，
> 不是现在可用的命令 —— 现在要数据请连 SITL 或回放日志。

> 时间：2026-12-06
> 对应 TASKS：T0-001 / 002 / 003(部分) / 005 / 006 / 007 / 008 / 013
> 另加 REVIEW 提出的 T0-014 / T0-015 的部分落地（见末尾）

## 1. 已完成并实测通过的

| 任务 | 交付 | 验证方式 | 结果 |
|---|---|---|---|
| **T0-001** workspace | 8 个 crate + `rust-toolchain.toml` + 统一 `[workspace.dependencies]` | `cargo build` | ✅ |
| **T0-002** MAVLink 核心 | 方言接入、v1/v2 逐帧识别、心跳、消息广播 | `cargo test -p mav-core` → 4 个集成测试（v1 帧、v2 帧、粘包混合、心跳周期） | ✅ |
| **T0-003** 传输 UDP/TCP | `Transport`/`Duplex` 抽象 + tcp / udpin / udpout / serial / file 回放 | 端点解析单测 4 个；UDP 桥接方向修正后手动验证 | ✅ |
| **T0-005** 遥测聚合 | 60 个字段（id 1..60），单位全部注释来源消息 | `cargo test -p telemetry` → 7 个（弧度原样、脏标记、deg×1e7、毫伏/毫安/千分比、armed 位） | ✅ |
| **T0-006** WS 服务 + 帧协议 | `/ws`、hello/snapshot/stats/ping、定长二进制数据帧、慢客户端丢帧 | `cargo test -p server` + 真的跑起来连 | ✅ 20.3 fps、0 malformed |
| **T0-007** 前端骨架 | Vite+Svelte+TS strict、WS 自动重连、visibilitychange、decode | `pnpm build`（120 modules / 60.6 kB gz 23 kB）+ headless Edge 实测 | ✅ |
| **T0-008** HUD | Canvas2D 地平仪 + 航向带 + 速度/高度带，直接读 `Float32Array` | 页面 fps 统计 | ✅ |
| **T0-013** 合成源 | `gcsd --synth` | 端到端冒烟脚本 | ✅（**合成源已于 2026-12-14 删除**） |

## 2. 端到端实测记录

```text
$ target/debug/gcsd.exe --synth --listen 127.0.0.1:8080 --web web/dist
$ node scripts/verify-e2e.mjs ws://127.0.0.1:8080/ws 3

[ok] connected ws://127.0.0.1:8080/ws
[ok] hello proto=1 fields=60 server=gcsd/0.1.0
frames=61 in 3s => 20.3 fps, bytes=4674, malformed=0
seq range 72..132
field ids seen: 1..39（39 个）
  1 (roll) = -0.3666 rad
 10 (alt_rel) = 39.6830 m
 21 (battery_voltage) = 16.7760 V
 36 (armed) = 0.0000
RESULT: PASS
```

## 3. 未做 / 下轮要做

| 任务 | 状态 | 说明 |
|---|---|---|
| T0-004 串口 | 🟡 代码已写未测 | `transport::serial` 已实现（含 `\\.\COM10` 规范化），但没有真机可测 |
| T0-009 地图 | 🔴 未做 | 依赖坐标系实测表（T0-015） |
| T0-010 SITL 脚本 | ✅ 脚本已写 | 本机没装 mavproxy，未实测 |
| T0-011 交叉编译 | 🟡 脚本已写 | 三目标（win-x64 / linux-x64 / linux-arm64）；本机没装 cargo-zigbuild / zig，linux 目标未实测 |
| T0-012 CI | ✅ 配置已写 | win/linux 双矩阵 + linux-arm64 交叉编译；无 macOS（D-003）。未在 GitHub 上跑过 |
| T0-V1 推流性能 | 🔴 未验证 | 需要真 SITL 的 68 msg/s |
| T0-V2 移动端渲染 | 🔴 未验证 | 需要 iPad |
| T0-V3 ARM 部署 | 🟡 **产物已验证，待上机** | 见下方「T0-V3 交叉编译实测」 |

## 4. 已知偏差（诚实记录）

1. **HUD 用 Canvas2D 而不是 WebGL2**。PLAN/TASKS 要求 WebGL2 主渲染。当前实现先保证"能显示、30 Hz、零对象分配"这条底线，WebGL2 路径留了 `TODO`。在没验证 T0-V2 之前，先做 WebGL2 是过早优化。
2. **地图未做**。C1/C2 的坐标系问题必须先有实测表（provider → WGS84/GCJ-02/BD-09、XYZ/TMS），否则写出来就是错的。
3. **字段 43/47/48/57/58/59/60 是占位**，未接线（`TODO(unknown-spec)`）。前端已按契约容忍它们恒为 0。
4. **`link_quality` 的期望帧率用的是估算值 68 msg/s**（REVIEW 2.5），真机需要用 `SET_MESSAGE_INTERVAL` 之后的实际计数校准。

---

# 追加：前端（由 web-frontend 子代理完成，Lead 已复核）

## 交付
`web/` 下 12 个源文件 + `scripts/smoke.mjs` + `dist/`。
`pnpm check` 0 errors 0 warnings；`pnpm build` 通过。

## 前端自证（子代理实测，非口头）
| 项 | 结果 |
|---|---|
| decode 单测 | `web/scripts/smoke.mjs` 12/12，断言是**手拼字节**而非走自己的编码器（可信） |
| `?mock=1` | pill=mock，RX 30 fps，HUD 60 fps，rAF 60.6 Hz，无 pageerror |
| 后端不可达 | pill=disconnected + overlay，不白屏不抛异常 |
| 自建假后端 | 经 vite /ws 代理，hello/status/snapshot/30 Hz 脏帧全部解出，丢帧 0 |
| iPad 视口（834×1112 dpr2） | canvas css 834×512 / bitmap 1668×1024，60 fps |

## Lead 复核（真实 gcsd，不是假后端）
```text
gcsd --synth --listen 127.0.0.1:8080 --web web/dist
→ HTTP 200 / /healthz ok
→ node scripts/verify-e2e.mjs：60 帧/3s = 20.0 fps，malformed=0，字段 1..42 全部到位
→ headless Edge 截图：HUD 地平仪/航向带/速度高度带/40 字段表全部渲染，链接状态 connected
```
（旧截图已移除：画面含改名前的界面品牌）

> 截图里的 `RX 2 fps / HUD 0 fps` 是 headless + `--virtual-time-budget` 造成的：虚拟时间会冻结 rAF 与计时器。真实浏览器下为 RX≈20–30 fps、HUD 60 fps（见上表子代理实测）。

## 遗留
* HUD 仍是 Canvas2D（WebGL2 只留接口注释）——见 `docs/REVIEW.md` 与本文件 §4.1
* 地图未做（等 T0-015 实测表）

---

# 追加：真实 SITL 联调（2026-12-06）

## 环境
本机 Mission Planner 自带的 SITL（`C:\Users\asus1\Documents\Mission Planner\sitl`）。

```powershell
# 按 MP 的方式起（-M+ -O... 在 PowerShell 里会被逗号拆成数组，所以用长选项+引号）
$env:HOME = "$env:USERPROFILE\Documents\Mission Planner\sitl\copter"
.\ArduCopter.exe --model "+" --home "47.3977419,8.5455939,488,270" `
  --defaults "...\default_params\copter.parm" --serial0 "tcp:0"

# 另开一个：连 SITL
gcsd --source tcp:127.0.0.1:5760 --listen 127.0.0.1:8080 --web web/dist
```

## 实测结果（真实 MAVLink，不是合成源）

```text
rx_msgs: 721 → 800 → 878 → 955 → 1033   即 ~78 msg/s
frames=101 in 5s => 20.2 fps, malformed=0
field ids: 1..42 全部有值
  roll  = 0.0003 rad      （静止，水平）
  yaw   = -1.5574 rad     （= -89.2°，home hdg=270 → 完全对）
  alt_msl = 488.1 m       （home alt=488）
  heading = 271.0 deg
  battery_voltage = 12.60 V, 100%
  gps_fix = 6 (RTK Fixed), 10 sats
  autopilot = 3 (ArduPilotMega), system_status = 3 (STANDBY)
  attitude_age = 0.036 s  → 实际 ATTITUDE ≈ 28 Hz（请求 50 Hz，被 cap_message_interval 夹紧）
```

（旧截图已移除：画面含改名前的界面品牌）

## 这轮抓到并修掉的两个真 bug

1. **心跳误判导致建链瞬间断链**：`tokio::time::interval` 的第一次 tick 立即就绪，
   此时 `last_heartbeat` 还是 `None`（age = INFINITY），于是刚连上就判"5 秒无心跳"。
   修法：吃掉第一次 tick + 加 10 秒宽限期 + 只有"确实收到过消息"后才用心跳超时判死。
2. **数据流请求用错了协议**：发 `MESSAGE_INTERVAL` 消息（id 244）ArduPilot 根本不处理，
   症状是只收到 1 Hz 心跳、没有任何姿态数据、日志零报错。改成
   `COMMAND_LONG{command=MAV_CMD_SET_MESSAGE_INTERVAL, param1=msgid, param2=interval_us}`
   并放在收到飞控心跳之后发，rx 从 1 msg/s 变 78 msg/s。已写入 PITFALLS A6。

## T0-V1 的判定

| 指标 | 实测 | 结论 |
|---|---|---|
| 后端能否吃下真实速率 | 78 msg/s 无丢帧，`bad_frames` 0 | ✅ |
| 推流频率 | 20.2 fps 稳定（配置 20 Hz） | ✅ |
| 帧格式 | malformed = 0，字段 1..42 | ✅ |
| 前端 CPU | headless 截图无法测；需在真浏览器看 fps 面板 | 🟡 待真机 |

**结论（后端侧）**：T0-V1 通过——78 msg/s 无丢帧、20 fps 推流稳定、帧格式零 malformed。

### T0-V1 前端侧（2026-12-06 补测，真实浏览器）

web-frontend 子代理回归时，8080 上跑着真实 gcsd（连着 SITL），用 headless Edge 经 vite /ws 代理直连：

| 指标 | 实测 | 结论 |
|---|---|---|
| 连接 | `connected`，hello `gcsd/0.1.0 · proto 1` | ✅ |
| RX 帧率 | **20–31 fps** | ✅ 达到推送频率 |
| HUD 帧率 | **60 fps** | ✅ |
| 丢帧 | 0 | ✅ |
| 字段 | 40 个有值 | ✅ |
| pageerror | 无 | ✅ |
| seq | 15043（持续递增，说明长时间运行未断） | ✅ |

**T0-V1 判定：通过**（后端 78 msg/s + 前端 60 fps，均为真实 SITL 数据）。
仍未验证的是 **T0-V2（iPad Safari + WebGL2）**——需要真机，headless Chrome 不等于 iPad Safari。

---

# 追加：T0-V3 交叉编译实测（2026-12-06）

## 环境
```
pip install ziglang              → zig.exe 190 MB（在 python site-packages 里，不在 PATH）
cargo install cargo-zigbuild     → 0.24.1（37 s）
rustup target add aarch64-unknown-linux-gnu   → 已装
```

## 命令与结果
```powershell
$env:PATH = "<...>\site-packages\ziglang;$env:PATH"
cargo zigbuild -p gcsd --release --target aarch64-unknown-linux-gnu
# Finished release in 1m 16s
```

产物 `target/aarch64-unknown-linux-gnu/release/gcsd`，3.76 MB，ELF 头核对：

| 字段 | 值 | 期望 |
|---|---|---|
| magic | `7F 45 4C 46` | ELF ✓ |
| class | ELF64 | ✓ |
| endian | little | ✓ |
| e_machine | **183 (EM_AARCH64)** | ✓ |
| e_type | 3 (DYN/PIE) | ✓ |

**结论**：`T0-V3` 的"能不能产出 aarch64 单二进制"已确认为 **能**。
剩下的是"能不能在 Orin 上通串口"——那必须上机，交叉编译证明不了。

## 这一条也顺手验证了 cross-build 脚本的必要改动
zig 装在 python 的 site-packages 里，不在 PATH。`scripts/cross-build.ps1` 已加 fallback：
找不到 `zig` 时自动 `python -c "import ziglang..."` 定位并临时加 PATH。
否则"明明装了却检出不到"会变成又一条没人查的 TODO。

## 时机说明
这次是**趁 gcsd 还没接上 recorder（foxglove SDK 会引入 aws-lc-rs 等 C 依赖）**先把干净的
交叉编译打通。等 recorder 接进去之后，aarch64 目标可能需要额外处理 C 交叉编译，
届时如果失败，至少知道"干净基线是通的"，能把问题定位在新增依赖上。

---

# 追加：阶段 1 服务端完成（T1-001 + T1-002，2026-12-06）

## T1-001 pdef 解析与索引（全部为实测数字）

| 指标 | 实测 | PLAN 指标 | 结论 |
|---|---|---|---|
| 首次加载（release） | **24.8 ms**（多次 25–40 ms） | < 200 ms | ✅ 8 倍余量 |
| 首次加载（debug） | 250–340 ms | — | 只影响开发，不影响交付 |
| 解析条目 | 6092 条 `<param>` → **5855 唯一名** | ~2800 | 比预估多：含 `<libraries>` 段 5762 条 |
| ArduCopter 段 | 93 条 | — | 机型专有 |
| `search(q, 50)` | **最慢 0.80 ms** | < 50 ms | ✅ 60 倍余量 |
| 位掩码 / 枚举 / 范围 / 裸参数 | 270 / 1385 / 3187 / 834 | — | 四类都要有对应渲染 |

> 237 条同名重复被去重——**ArduPilot 官方 pdef 本身有重复条目**，不是解析 bug。

## T1-002 参数拉取（SITL 实测）

用一个关键发现：SITL 除了被 gcsd 占用的 `5760`，还有 **`5762` / `5763` 两路空闲 MAVLink 端口**
（对应 SERIAL1 / SERIAL2）。所以测试用 `tcpout:127.0.0.1:5762` 连，**全程没碰 gcsd 的连接**。

```text
PARAM_REQUEST_LIST → 1370 条 PARAM_VALUE 收齐，642 ms
progress 1370/1370, stage Done
pdef 对账命中 1366/1370 = 99%
未命中 4 条: GND_EFFECT_COMP / SIM_ACC_TRIM_X / SIM_ACC_TRIM_Y / SIM_ACC_TRIM_Z
   → SITL 专有参数，ArduCopter pdef 里本来就没有（符合 PITFALLS D4：无元数据的参数要能显示）
PARAM_REQUEST_READ 按名字(index=-1) 与按序号，两条路径都有应答
```

## 两个新踩到的坑（已进代码注释与单测）

1. **`param_index = 0xFFFF`**：ArduPilot 对"按名字读取"的应答里 index 填 -1。
   如果这种帧进了"已收序号集合"，缺失判定会算错（会以为收到了一个不存在的序号）。
2. **`mavlink` crate 的 TCP 同步连接自带 100 ms 读超时**（`mavlink-core/src/connection/tcp/sync.rs:16`）。
   `recv` 返回 `TimedOut` 是"暂时没数据"，**不是错误**。gcsd 接线时必须当非致命处理，
   否则参数拉取会随机中断。

## 测试
`cargo test -p params` → 23 passed / 0 failed / 2 ignored（两个 `ignored` 是联机测试，需要活 SITL）。
其中 `tests/sitl_live.rs` + `tests/sitl_probe.rs` 是可重复的联机探针。

## 还差什么才能算阶段 1 完成
- **T1-003 参数表前端**（虚拟滚动、搜索、分组）——未开始
- **T1-004 与 MP 导出的零差异对比脚本**——未开始，且**需要 MP 侧导出样本**才能判定"零差异"

## 顺带修正一条原计划的错误假设（2026-12-06 实测）

PLAN §7.4 与 PITFALLS E1 都写着"MP 和新系统不能同时连，必须用 mavproxy 转发成两个端点"。
**对 SITL 而言这是错的**：

```text
实测：两个 gcsd 同时跑，一个连 tcp:5760、一个连 tcp:5762
      两边都 20 fps、字段 1..42 齐全、malformed = 0
```

ArduPilot SITL 默认开 **5760 / 5762 / 5763** 三路 TCP（SERIAL0/1/2），各接一个客户端。
所以 SITL 下的对照联调直接分端口即可，**mavproxy 只在真机单串口场景才需要**。

已更新 `docs/PITFALLS.md` E1 与 `scripts/sitl.ps1` 的说明。

> 这类"文档互相抄、没人实测"的假设是最贵的一种债：它会让每个新人多装一套 mavproxy，
> 还会让人误以为"多客户端"是不可能的，从而放弃 PLAN §2.3 的杀手特性。

---

# 追加：T0-015 坐标系实测完成（2026-12-06）

## 判定表（全部实测，z=15 配准 + z=4 海陆判据 + NCC 特征投票）

| provider | crs | tile_scheme | 强度 |
|---|---|---|---|
| OSM 标准样式（openstreetmap.de） | WGS84 | xyz | high |
| OSM HOT（openstreetmap.fr/hot） | WGS84 | xyz | high |
| 高德 路网（webrd0x） | **GCJ-02** | xyz | high |
| 高德 卫星（webst0x） | 倾向 GCJ-02 | xyz（非独立实测） | medium |
| Esri World Imagery | 倾向 WGS84 | xyz | medium |

**未验证（拿不到内容，一律没编）**：腾讯（返回纯色瓦片）、百度（纯色 + 自有投影需另做 BD-09）、
天地图（需 token，418）。

## 三条硬证据

1. **北京 amap 盲搜位移 +145.0,−43.0 px，GCJ-02 理论值 +145.5,−42.6 px，残差 0.6 px**；
   NCC 对照：WGS84 假设 0.002 vs GCJ-02 假设 0.668；三特征 3/3 投票。
2. **零偏置对照**：osm-fr-hot 这个 WGS84/XYZ 源在同样两点实测偏移都是 **0.0,0.0 px**（NCC 0.748/0.931）
   —— 证明方法本身不会凭空造出偏移。
3. **缩放比例检验**：北京 z=15 偏移 145.5 px，z=16 理论 291.0 px，正好 2 倍 ——
   证明偏移发生在**投影之前**（若投影后偏移，像素量不会随 z 成比例）。这条直接证实了 REVIEW 2.3。

## 实测偏移量（进 PITFALLS C1）

| 位置 | 东向 | 北向 | 直线 | 方位 |
|---|---|---|---|---|
| 北京 | +533.1 m | +155.2 m | **555.3 m** | 74° |
| 武汉 | +521.8 m | −266.4 m | **585.8 m** | 117° |
| 苏黎世 | 0 | 0 | 0 m | —（境外） |

> 原文"几十到几百米"**偏小**；两处都 >500 m，且**方向随位置变化**（74° vs 117°）。
> 实现上：按 ≤1 km 留容差，**禁止硬编码偏移方向**。

## 对 REVIEW 2.2 的回应：原文那条确实是错的

REVIEW 2.2 说 PITFALLS「高德 y 轴与 OSM 相反」是误导。**实测 5 个端点全部 xyz，没有一个需要翻转**。
PITFALLS C2 已改写成"y 翻转是 TMS vs XYZ 的事，与哪家地图无关；tile_scheme 字段保留但不许全局假设"。

## 交付物
- `scripts/geo/probe.mjs`（可重复：`node probe.mjs --patch 5 --factor 8 --json last-run.json`）
- `scripts/geo/lib/{mercator,raster}.mjs`（唯一依赖 sharp，理由写在注释里）
- `data/providers.yaml`（只放 5 条已确认的）
- `docs/PROVIDERS.md`（208 行）

---

# 追加：阶段 1 收口 + 工作台 S1–S5（2026-12-06）

## 阶段 1（参数只读）状态：**除"与 MP 零差异对比"外全部完成**

| 任务 | 状态 | 实测 |
|---|---|---|
| T1-001 pdef 解析与索引 | ✅ | 24.8 ms / 5855 条 / search 0.8 ms |
| T1-002 参数拉取服务 | ✅ | 1370 条 788 ms，pdef 对账 99% |
| T1-003 参数表前端 | ✅ | 5855 行 61.3 Hz，搜索 31.8 ms，DOM 50 行 |
| T1-004 与 MP 零差异对比 | 🔴 **缺样本** | 需要 MP 的 ConfigRawParams 导出文件才能判定 |

> T1-004 不是代码问题，是**没有对照物**。运行 Mission Planner → 配置/调试 → 全部参数 →
> 导出，把文件放进 `data/mp-params-export.txt`，就能跑对比脚本。

## 工作台（docs/STUDIO.md）S1–S5 全部完成

| 步 | 交付 | 关闭时的硬指标 |
|---|---|---|
| S1 | 布局系统 + 面板注册表 | 两栏/三面板 60 fps；布局持久化与分享链接 |
| S2 | Plot 曲线 | 4 条 × 3000 点，0.4–0.6 ms/帧（按像素列 min/max 抽稀） |
| S3 | Raw Messages | DOM 固定 56 行（20000 条时仍 56）；契约联调 4/4 |
| S4 | 时间轴回放 | 拖 seek 误差 < 0.02 s；MCAP 回放前端零改动 |
| S5 | 参数面板 | 5855 行 61.3 Hz；搜索 31.8 ms；DOM 50 行 |

## 这一轮修掉的三个真 bug（都是"看着正常但没生效"类）

1. **seek 后只推脏字段**（后端）：跳到另一时刻时未变化的字段不会被重新确认，画面停在原地。
   修法 `Aggregator::mark_all_dirty()`。
2. **纯 table 布局所有字段显示 0.000**（前端）：`commit()` 原本只由 HUD/Map/Plot 的 rAF 调用。
3. **参数请求被静默丢弃**（前端）：面板 onMount / WS 尚未 OPEN 时那次 `requestList()` 发给了
   `null` 或非 OPEN 的 socket，而引用计数决定了不会重试 —— 界面停在 0/0 且没有任何报错。

> 这三个的共同点：**失败路径上没有任何日志或 UI 反馈**。这也是为什么它们能活过自测。

## 下一步
- S6 3D 场景（飞机姿态 + 航点 + 轨迹）
- **阶段 2**：参数写入通道 + 10 个声明式面板（docs/PANEL_DSL.md 已定稿）

---

# 全阶段总览（2026-12-06 更新）

## 功能面：五个阶段全部实现

| 阶段 | 核心交付 | 实测证据 |
|---|---|---|
| **0** 只读监控器 | HUD / 地图(GCJ-02) / 布局 / 六面板 | 真实 SITL 78 msg/s、前端 60 fps、1200 航点 60 fps |
| **1** 参数只读 | pdef 索引 5855 条 + 拉取服务 + 参数表 | 解析 24.8 ms、拉取 1370 条 788 ms、搜索 <1 ms、5855 行 61 Hz |
| **2** 参数写入 + 10 面板 | 写通道 + DSL(7 类型) + 10 个面板 | 写入 4/4 实测、恢复 5 条 163 ms、电机测试 result=0 |
| **3** 任务规划 + 控制动作 | 上下传协议 + 地图编辑 + 命令白名单 | 上传下载 int32 精确相等、拖动改位生效、白名单拒绝 185 |
| **4** 日志分析 | .bin / .tlog / MCAP 三格式 + 曲线面板 | .bin 3 份真实日志(93k/119k/74k 记录)、.tlog 2088 条、曲线 3930 点 0.2 ms/帧 |

工作台（docs/STUDIO.md）S1–S6 全部完成：布局系统、Plot、Raw Messages、时间轴回放、参数表、3D 场景。

## 验收面：还有 5 个缺口，全部需要"我们没有的东西"

| 缺口 | 需要什么 | 为什么不能自己补 |
|---|---|---|
| T1-004 参数与 MP 零差异 | **MP 的 ConfigRawParams 导出文件** | 我们的导出格式是自己的；要判"零差异"必须有对方的基线 |
| 阶段 3 与 MP 互传航线 | **MP 客户端操作** | 我们自测闭环通过（int32 相等），但没和 MP 对过 |
| 阶段 4 与 MP 解析对比 | **MP 日志解析结果** | 同上；我们只验证了"解析不崩、条数合理" |
| T0-V2 移动端 | **iPad / 真机 Safari** | headless Chrome 的 60 fps 不等于 iPad Safari |
| T0-V3 ARM 部署 | **Jetson Orin** | 交叉编译产物已验证（EM_AARCH64），但没上机跑过串口 |

> 这五项都不是代码问题，是**对照物问题**。写进这里是为了避免"功能都写了 = 都验收了"的错觉。
> 补法都很简单：把对应的文件/设备给我，每一项是一次脚本或一次点击。

## CI：四平台全绿（2026-12-06 实测）

`f9b1555` 的 CI run（475-476 号）：

| job | 结果 | 说明 |
|---|---|---|
| rust ubuntu-latest | ✅ success | Linux 原生编译 + clippy + test |
| rust windows-latest | ✅ success | Windows 原生 |
| **linux arm64** | ✅ success | `cargo zigbuild --target aarch64-unknown-linux-gnu`（Jetson Orin 产物） |
| web | ✅ success | `tsc --noEmit` + `pnpm lint` + `pnpm format:check` + `pnpm build` |

**顺带记一次真实教训**：`847957c` 那次 CI 是**红的**，原因是
`mav-core` 的 `let session = Self {...}; session` 触发了
`clippy::let_and_return`（CI 用 `-D warnings` 把它升成 error）。

而本地 `cargo clippy` 当时**没报**——因为我在那之后才修。真正的问题是：
**本地与 CI 的 clippy 严格度必须一致**。CI 的 `RUSTFLAGS: -D warnings`
会让所有 warning 变 error，本地不加这个 flag 就会漏。

规则：提交前跑 `cargo clippy --workspace --all-targets -- -D warnings`，
不要只跑不带 flag 的版本。

## 多客户端浸泡测试（2026-12-06 实测）

PLAN §2.3 的杀手特性是"**一个后端，多个前端同时访问**"，这一条此前只有架构论证、
没有实测。现在有数据了（`scripts/soak.mjs`，合成源 20 Hz 推送）：

| 轮次 | 客户端 | 时长 | 帧率 | 内存 |
|---|---|---|---|---|
| 1 | 3 | 60 s | 全部 **20.0 fps** | 15.4 → 17.1 MB |
| 2 | 5 | 45 s | 全部 **20.0 fps** | 17.1 → **17.3 MB** |

**结论**：
- 多客户端不互相拖慢：5 个客户端时每个仍是精确 20.0 fps
- **没有内存泄漏**：第二轮只涨 0.2 MB（且两轮之间稳定在 17.1），
  说明第一轮的 1.7 MB 是缓冲/分配器的首次增长，不是累计
- 缺口（`broadcast lagged`）0–4 帧/分钟，是设计内的"慢客户端丢最旧帧"，
  不是丢数据——服务端队列策略按预期工作

> 顺带修正一个测试自身的坑：**关闭连接时 Node 会补发一个 `error` 事件**，
> 第一版把它计入失败导致 3/3 全红。判定改成只看帧率与是否收到过数据，
> errors 作为参考输出。这类"把正常收尾当故障"的判定会让整套测试失去意义。

## Linux 运行时验证（2026-12-06，WSL2 Ubuntu 22.04）

此前"Linux 能跑"只有两条弱证据：CI 里编译通过、产物 ELF 头对。这轮补了**真正启动起来**的验证：

```text
$ ./gcsd --version
gcsd 0.1.0                       ← 交叉编译产物真的能执行（无缺失依赖）

$ ./gcsd --synth --listen 127.0.0.1:18081 \
    --web /mnt/g/RGCS/rgcs/web/dist \
    --pdef /mnt/g/RGCS/rgcs/data/apm.pdef.xml \
    --log-dir /mnt/g/RGCS/rgcs/data/logs
$ curl http://127.0.0.1:18081/healthz
ok
参数通道已就绪 meta=5855        ← 参数索引在 Linux 上正常加载
日志分析目录 dir=/mnt/g/...     ← 日志通道就绪
HTTP/WS 已启动 addr=127.0.0.1:18081
```

**顺带发现一个部署脆弱性**：默认路径 `data/apm.pdef.xml` 是**相对 cwd** 的。
在 `~/rgcs` 里启动时参数通道会静默关闭（只有一条 WARN）。已把 WARN 改成
明确指引"用 `--pdef` 指定路径（或 cd 到项目根）"——部署时不在项目根目录是很常见的，
不该让人猜。

> `T0-V3` 的结论更新：**x86_64 Linux 验证完成**；`aarch64`（Jetson Orin）
> 仍只有交叉编译产物与 ELF 头验证，上机跑串口这条还缺硬件。

## aarch64 运行时验证（2026-12-06，Docker + qemu 用户态模拟）

上一轮说 aarch64"只有交叉编译产物与 ELF 头验证"。这轮补了**真的跑起来**：

```text
$ docker run --platform linux/arm64 -v G:\RGCS\rgcs:/work debian:bookworm-slim ...
$ ./gcsd --version
gcsd 0.1.0

$ ./gcsd --synth --listen 127.0.0.1:18084 --pdef /work/data/apm.pdef.xml --web /work/web/dist
$ GET /healthz
HTTP/1.0 200 OK                       ← axum 在 aarch64 上正常工作
参数通道已就绪 meta=5855              ← pdef 解析在 aarch64 上正常
gcsd HTTP/WS 已启动 addr=127.0.0.1:18084
```

**顺带发现一个自己造成的坑**：第一次跑时报 `unexpected argument '--pdef' found` ——
因为 `target/aarch64-.../gcsd` 是**加 --pdef 之前**编译的旧产物。
**交叉编译产物同样会过期**，改了 CLI 之后必须重编所有目标，否则测的是旧二进制。

## T0-V3 结论（分三层，不要混）

| 层次 | 状态 | 证明了什么 |
|---|---|---|
| 交叉编译产出 | ✅ | `cargo zigbuild` 能出 aarch64 单二进制 |
| **用户态运行** | ✅ **本轮完成** | 二进制能启动、axum 能服务、pdef 能解析、合成源能跑 |
| 硬件相关 | 🔴 缺 Orin | 串口（`/dev/ttyTHS1` / `ttyACM0`）、USB 枚举、`dialout` 权限、供电 |

qemu 用户态模拟能验证**用户态代码**，但**验证不了任何硬件相关的东西**——
它没有真实串口。所以"ARM 部署"这条仍然只有前两层。
## 串口路径：验证通过（2026-12-06）

上一轮报「写方向通过、读方向未定论」。这轮定位并解决：

| 环节 | 结果 |
|---|---|
| 打开串口 / 波特率 | OK |
| 写方向 | OK |
| **读方向** | **3/3 通过**（scripts/vserial-test.sh） |

**根因**：serialport 在 open 末尾 `tcflush(fd, TCIOFLUSH)` 清空输入缓冲
（serialport-4.10.1/src/posix/tty.rs:173）。对端抢跑发的数据被直接丢掉 →
「打开成功、链路已建立、5 秒收不到心跳」，且时好时坏。

修法是测试侧等 `链路已建立` 再投喂；对真实部署同样是「设备要等主机打开端口后再发」。

**这仍然是 pty 验证**，不是真实 USB-TTL / Orin 串口。它证明了我们的读取路径与
serialport 的集成是对的，但没覆盖硬件层（电平、流控、USB 枚举、dialout 权限）。
## T0-017 姿态对照：实测最大差异 0.008°（2026-12-06）

REVIEW 1.2 的原条款「姿态差异 < 0.5°」原本不可判定。现在可判定：

同期录制两份数据，按 `time_boot_ms` 二分取最近邻对齐（门限 200ms）：

| 数据 | 来源 | 条数 |
|---|---|---|
| `verify.tlog` | 地面站收到的 ATTITUDE（弧度） | 1073 |
| `00000012.BIN` | 飞控内部记录的 ATT（度） | 353 |

```text
对齐样本: 1073 条（最大时间偏差 67 ms）
最大差异: roll 0.000°  pitch 0.000°  yaw 0.008°
平均差异: roll 0.000°  pitch 0.000°  yaw 0.001°
RESULT: PASS（< 0.5°）
```

**yaw 一开始比出恒定 360°**：DataFlash 的 `ATT.Yaw` 与 MAVLink 的 `ATTITUDE.yaw`
角度约定不同（0..360 vs -180..180）。改成按**最小角差**后降到 0.008°。
（第一版用 `max-360 < 0.5` 兜了一下，那是 hack：真实差异也会被放过。）

**顺带**：SITL 默认 `LOG_DISARMED=0`，未解锁不写 DataFlash，抓不到对照数据。
做法是复制 `copter.parm` 追加 `LOG_DISARMED 1`（不动原文件）；
另外 `--defaults` 的路径**不能加引号**，ArduPilot 会把引号当路径一部分。

**界限**：这证明「我们收到的 == 飞控内部记录的」，比和 MP 比更直接；
但仍不等于「与 MP 一致」——那需要 MP 的日志。
## 5 分钟长时浸泡：内存零增长（2026-12-06）

之前只测过 45–60 秒，短测试看不出泄漏。这次跑满 5 分钟、5 个客户端：

```text
浸泡 300 s，5 个客户端
  #0..#4 全部 20.0 fps，帧号 48..6052，缺口 0–4（broadcast lagged，设计内）
RESULT: PASS
```

随后对已运行 **311 秒** 的进程采样 108 秒（每 12 秒一次）：

```text
18:43:27  17.42 MB  18 threads
18:43:40  17.42 MB  18 threads
18:43:52  17.42 MB  18 threads
18:44:04  17.42 MB  18 threads
18:44:16  17.42 MB  18 threads
18:44:28  17.42 MB  18 threads
18:44:40  17.42 MB  18 threads
18:44:52  17.42 MB  18 threads
18:45:04  17.41 MB  17 threads
```

**内存完全平直**，线程数稳定（18 → 17 是计时器等任务自然退出）。
累计推送 5 × 6052 = 30260 帧之后没有任何增长。

复现：`node scripts/soak.mjs 300 5` + `powershell -File scripts/mem-sample.ps1 -TargetPid <pid>`
## 资源占用实测（2026-12-06，PLAN 阶段 0 验收第 3 条）

PLAN 要求：**前端 CPU < 20%，后端 < 15%**。这一条此前从未验证过。

### 后端（可测准）

```text
gcsd，SITL 20 Hz 推送 + MCAP 录制，20 秒采样：
  CPU 时间增量 0.39 s  →  单核 2.0%  →  16 核整机 0.12%
  内存 19.7 MB
```

**远低于 15% 的要求**。且这是 debug 构建，release 会更快。

### 前端（headless 测不准，要说清）

同一台机器，单面板 15 秒采样（单核 %）：

| 面板 | CPU |
|---|---|
| **map** | **51.4%（无GPU） / 23.4%（带GPU）** |
| scene3d | 34.2% |
| hud | 29.3% |
| plot | 20.1% |
| log | 16.4% |
| raw | 11.2% |
| table | 7.7% |
| params | 7.1% |

**关键对照**：同一张地图，`--disable-gpu` 是 51.4%，带 GPU 是 23.4%——**差 2.2 倍**。

结论必须分成两句：
1. **headless 的数字不能用来判定 PLAN 的 20% 门槛**：它走的是软件光栅化，
   20 个 256×256 瓦片 × 60 fps = 7800 万像素/秒的软件合成，真实浏览器有硬件合成。
2. **但 map 是明确的热点**，即便带 GPU 也有 23.4%（headless），真实环境可能在阈值附近。
   若后续要优化，正确做法是**把瓦片层画到离屏 canvas，只在瓦片变化时重绘**，
   每帧只 blit 一次 + 画飞机（现在每帧 20 次 drawImage）。

> 复现：`powershell -File scripts/panel-cpu.ps1`（注意它用 --disable-gpu，
> 看相对大小有意义，绝对值不代表真实浏览器）。
## 一次失败的优化：瓦片层离屏缓存（2026-12-06，已回滚）

上一轮测出 `map` 是前端唯一明确的热点（无 GPU 51.4% / 带 GPU 23.4%）。
按常规思路做了优化：**把瓦片层画到离屏 canvas，只在瓦片网格变化时重绘**，
每帧从 20 次 `drawImage` 降到 1 次。

**结果变差了**：

| 配置 | 优化前 | 优化后 |
|---|---|---|
| 无 GPU | 51.4% | **62.8%** |
| 带 GPU | 23.4% | **37.7%** |

**原因**：原来 20 次 `drawImage` 在 `sc ≈ 1` 时基本是 **1:1 无缩放拷贝**（最便宜的一类贴图）；
换成整层 blit 后变成**一次大图缩放**（1536×1280 世界像素 → 约 1400×900 CSS 像素），
重采样面积并没有减少，反而多了一次整层插值。

也就是说：**减少 drawImage 的次数不等于减少工作量**——工作量取决于「像素数 × 是否缩放」。

已 `git checkout` 回滚。保留这条记录的原因：
- 下次有人想"用离屏 canvas 优化瓦片"时，这里是现成的数据
- 真正的收益点在别处：**地图静止时整帧跳过绘制**（`follow` 关闭且无输入时），
  或者 `sc` 恰好为 1 时走整数对齐的无缩放 blit 快路径
## 关于 headless CPU 测量本身的一个发现（2026-12-06）

做瓦片优化时连续测了几轮，发现**同一配置、同一命令、连着测两次，差 8.6 个百分点**：

```text
带 GPU 第 1 次: 26.9 %
带 GPU 第 2 次: 18.3 %
```

也就是说这套测法的**噪声约 ±8 点**（最大约 ±4σ）。由此得到两条：

1. **小于 8 点的差异不能下结论**。我先前用单次测量得出\"带 GPU 下 23.4% → 29% 变差\"，
   那是噪声，不是结论。
2. 上一条\"离屏缓存让性能变差\"（51.4→62.8 / 23.4→37.7）的差值 11~14 点，
   勉强超过噪声，所以\"那个方向不对\"的结论仍然成立——但严格说该重复测量再来一次。

### 结论修正后的瓦片优化（保留）

```text
整数缩放级别下让 drawImage 走 1:1 拷贝（去掉 Math.ceil(tileCss)+1 引入的 257/256 缩放）：
  无 GPU: 51.4% → 37.8%   （差 13.6，超过噪声，真实改善）
  带 GPU: 23.4% → 26.9/18.3（差在噪声内，无法判断）
```

保留的理由：无 GPU 是真实场景（嵌入式屏、远程桌面、节能模式），改善超过噪声；
且这个改动没有副作用（整数级别下本来就不需要 +1 盖缝）。

> 方法论教训：**测一个指标之前，先测这个指标本身的噪声**。
> 否则会把抖动当成优化效果，或者把真改善当成噪声忽略掉。
## PLAN 阶段 1 第 1 条「全量参数首次加载 < 200 ms」的实测与归因（2026-12-06）

**这一条不达标**（实测 808 ms），但差距的来源需要说清楚，否则会去优化错的地方。

### 实测拆解

```text
gcsd 拉全量（SITL，1351 条）:        808 ms   ← 从发 PARAM_REQUEST_LIST 到收齐
  其中 tlog 里 PARAM_VALUE 跨度:     581 ms   ← 第一条到最后一帧
  差值 ≈ 227 ms                            ← 飞控收到请求后的准备时间
```

### 那 581 ms 又是怎么花的（`cargo run -p logparse --example param_rate`）

```text
条数 1351 / 总跨度 581.3 ms
中位间隔 84 µs   （≈ 11900 条/秒）
p10/p90  36 / 143 µs
最大间隔 100.5 ms   ← 一次明显的停顿（最大/中位 = 1197x）
若按中位间隔跑完只需 113.4 ms
```

### 归因（补测后修正）

1. **不是我们解析慢**：pdef 解析 24.8 ms，喂服务是每帧一次 map 写入。
2. **不是重传造成的**：给 gcsd 加了 stage 变化日志（Listing → Retrying 会打 warn），
   重跑 SITL 后**没有出现该告警** —— 1351 条是一次收全的，没有逐条补发。
3. **停顿集中在最后 5 条**：`param_rate` 列出最大的 5 次间隔，全在 #1346–#1350，
   间隔 72–100 ms，且这些窗口里**没有任何其他消息**（不是被别的流量挤掉）。
4. 前 1345 条按 84 µs 跑约 113 ms；加 227 ms 飞控准备，正常应在 400 ms 内完成。
   最后 5 条那 400 ms 停顿**发生在飞控侧**（我们没重传、没丢帧），具体原因未定位。

### 这意味着

- 如果 PLAN 的 200 ms 指的是**元数据加载**（pdef → 内存索引），我们 **24.8 ms，达标 8 倍**。
- 如果指的是**从飞控拉全量**，那 200 ms 在 ArduPilot 上基本不可达（仅飞控准备就 227 ms），
  除非固件侧改发送策略。这一条应视为**协议/固件侧下限**，不是地面站实现缺陷。

> 复现：`cargo run -p logparse --example param_rate -- data/logs/live.tlog`
> （需要先录一份 tlog：`gcsd --record-tlog data/logs/live.tlog`）

---

# 门禁复核：为什么「全绿」是假的（2026-12-08）

## 现象

一次机械复核（`cargo clippy --workspace --all-targets -- -D warnings`）直接 exit 101。
跑完整 `scripts/pre-commit.ps1` 后，9 项里有 **4 项红**：

| 项 | 失败内容 |
|---|---|
| 1/9 `cargo fmt --check` | 若干文件未过 rustfmt（`cargo fmt --all` 才统一） |
| 2/9 `cargo clippy -D warnings` | **21 条**：transport 2 / server 15 / gcsd 4 |
| 5/9 `pnpm format:check` | **18 个前端文件**未过 prettier |
| 9/9 `check-proto-types` | 文档写了 `link.error/bad_endpoint`，代码里没有这个字符串 |

## 根因（三层，都不是「手滑」）

1. **文档里的项数比脚本落后**：README / ACCEPTANCE 写「6 项」，脚本早就是 8 项。
   项数一旦不同步，「与 CI 完全对齐」这句话就没有被验证的对象了。
2. **最先被跳过的恰好是最不需要外部依赖的三步**：fmt / clippy / prettier 一秒钟能跑，
   却是唯一需要「记得跑」的三步；cargo test 因为有 SITL 依赖反而每次都被跑。
3. **契约检查脚本能发现文档与代码不一致，而它自己没进过任何一次「真的跑完」**：
   `check-proto-types` 报 `bad_endpoint` 报了不知多久，它存在的意义就是报这个。

## 修复

| 项 | 改了什么 |
|---|---|
| clippy 21 条 | transport 2（`sort_by_key` / 合并 if）；server 15（`AppState` 与 handler 可见性统一 `pub(crate)`、`Counters::fetched` 接入 `/tiles/stats` 而不是删、删未用的 `counters()`、`fetch_to_disk` 9 个位置参数收成 `FetchReq`、`submit_rtcm` 改返回 bool、rtcm 两处无效运算、`IpCacheSlot` 类型别名）；gcsd 4（拆分挤在同一行的 if、doc 列表缩进、deprecated 的 `MAV_CMD_DO_MOUNT_CONTROL` 显式 allow + 说明为什么保留 205） |
| fmt / prettier | `cargo fmt --all`、`pnpm exec prettier --write .`（纯格式，无逻辑改动） |
| `bad_endpoint` | **补实现而不是改文档**：端点语法错误只有链路循环知道，原来只写进 `link.status.error`，用户点「连接」当场没有任何反馈、要等 1 Hz 状态推送。现在补发 `link.error/bad_endpoint` |
| 前端零测试 | 新增 `web/scripts/test-decode.mjs`（10 例）+ `test-calib.mjs`（14 例）：`node --test` 直接吃 `.ts`，覆盖坏帧不污染 out、未知 field_id 不越界、同值不置脏、单例 header、`[cal]` 文本全分支、42429 面编号、180° 正负等价、位掩码回落。`pnpm test` 接进门禁第 4 项与 CI |
| 文档 | README / ACCEPTANCE / SUMMARY 的项数改成「以脚本 Step 编号为准（9 项）」，并把这次复核写进 ACCEPTANCE 6.6 |

## 证据

```text
$ powershell -File scripts/pre-commit.ps1
[1/9 cargo fmt --check]  ok
[2/9 cargo clippy -D warnings]  ok
[3/9 cargo test]  ok               workspace 全绿（server 80 / params 39 / mission 19 / …）
[4/9 pnpm test（前端单测）]  ok    27/27
[5/9 pnpm format:check]  ok
[6/9 pnpm lint]  ok
[7/9 pnpm check + build]  ok
[8/9 check-dsl-types]  ok
[9/9 check-proto-types]  ok       每个错误码代码里都有对应字符串

RESULT: 全部通过，可以提交
```

> 教训：**「门禁全绿」必须是一次真实执行的输出，不能是上一次的结论**。
> 这次四处红都不是新引入的——它们红了很久，只是没人跑那四步。

## 收尾这一轮的清单（同日下半场）

| 项 | 状态 | 交付 |
|---|---|---|
| `mcap-info.py` → Rust | **完成** | `cargo run -p gcsd --example mcap_info -- <file.mcap> [--n 5] [--json]`；`--json` 字段与旧 Python 版一致；`scripts/mcap-info.py` 已删 |
| criterion 基准 | **完成** | `benches/frame.rs`（帧编码 / dirty 扫描 / 参数搜索）。release 实测 317 ns / 764 ps，参数搜索 `rll` 567 µs、`ATC_RAT` 11.3 µs、`batt` 257 µs，已写进 ACCEPTANCE |
| hub 通道收敛 | **完成** | 9 个 `Mutex<Option<Sender>>` → 一个 `Channels`；28 处 `expect("... poisoned")` 清零（含 link_state / last_hb / replay / vehicle_info 的 9 处）；新增 `clear_link_channels()` 供 pump 退出时整体清空 |
| 协议类型化 | **完成第一批** | `server/src/frames.rs`：`#[serde(tag = "type")]` 的 `Frame` 枚举覆盖 8 种连接/错误帧 + 3 个契约测试；其余 43 种按文件头的形状逐个迁 |
| 字段级契约检查 | **完成（新增能力）** | `scripts/check-frame-fields.mjs`：拿 `frames.rs` 的类型定义当事实来源，与 `decode.ts` 逐字段比对。**首次运行抓出两处真缺陷**：① `status` 帧的 mavlink_version / sysid / compid 前端声明了而后端从不发（已补实现）；② auth_required / link.switching / link.error 三帧前端根本没有 interface（已补） |
| CI 真正对齐 | **完成** | CI 补 `check-dsl-types` / `check-proto-types` / `check-frame-fields`——此前这三条只在 pre-commit 里跑，「与 CI 完全对齐」这句话本身不成立 |

## 仍未做：拆两个 god function（需要一次能端到端验证的窗口）

| 位置 | 现状 | 拆法 |
|---|---|---|
| `gcsd/src/lib.rs` `pump()` | **662 行**，一个 `select!` 里塞了参数状态机 / 通用命令 / 手动控制 / RTCM / 执行器 / GUIDED / 心跳 / 重连 | 先抽 `struct LinkCtx`（session / param_svc / commander / 各 sender / hold 状态），再把 8 个 `select!` 分支各自变成 `async fn handle_xxx(&mut LinkCtx, ...)`。分支之间没有共享可变状态，只有 ctx |
| `server/src/lib.rs` `client_loop()` | **734 行**，所有 WS 控制帧内联在 match 里 | 先抽 `struct ClientCtx`（socket / authed / hub / params），再把每个 `"xxx" =>` 分支变成 `async fn on_xxx(&mut ClientCtx, &Value) -> Flow`。有了 `Frame` 类型之后这一步才划算——分派可以按类型而不是字符串 |

**为什么这一轮不做**：这两个函数是「链路上的每条消息」与「每个 WS 控制帧」的唯一入口，
而手上唯一的端到端手段 `regression.mjs` / `ui-smoke.mjs` 都要 SITL。
在没有 SITL 的机器上改 1300 行 async 分派，只能得到「它编译过了」——比不拆更危险。
拆之前先把 `transport-e2e.mjs`（自起 gcsd，不需要 SITL）扩成覆盖四条链路命令，
让拆分有一张回归网。

---

# 日志通道收尾：下载 / 三种格式 / 分析（2026-12-08）

> 上一轮的阶段 4 只有"DataFlash 解析 + 曲线"。这一轮把它补成**能用的日志功能**：
> 从飞控下载、打开三种格式、给出飞行概要。

## 交付物

| 面 | 内容 | 实测证据 |
|---|---|---|
| **格式** | ArduPilot DataFlash（`.bin`）+ **PX4 ULog（`.ulg`）** + MAVLink tlog（`.tlog`），按**魔数**识别 | 真机日志：`sample.bin` 93,585 记录/65 类；`px4-log40.ulg` 78,146 记录/101 类/1,122 参数；`apm-fw.tlog` 33,911 记录/33 类 |
| **下载** | LOG_REQUEST_LIST / LOG_ENTRY / LOG_REQUEST_DATA / LOG_DATA 状态机；落盘扩展名按首包魔数；进度帧 + 取消 | 假飞控 `fake-log-vehicle.mjs`：9,000 B ULog → `remote-…-0.ulg`（9,000/9,000 字节，逐字节相等）；512 B DataFlash → `.bin`；`log-download-probe.mjs` 9/9 PASS |
| **打开** | 本机目录 + **HTTP 导入**（`POST /logs/import`，把任意目录里的文件传进日志目录） | `log-probe.mjs` 37/37 PASS（三种格式各走 open→series→analysis，外加导入端点 200 / 非白名单 400） |
| **分析** | 飞行概要：时长 / 解锁时长 / 最大相对高度 / 最大地速 / 航迹里程 / 模式变化 / 检查项 / 事件流 / 缺失说明 | `sample.bin`：131.0 s、解锁 106.5 s、高 511.8 m、速 17.75 m/s、里程 1,060.89 m、模式 4 段；`px4-log40.ulg`：725.95 s、解锁 111.74 s、模式 3 段（nav_state 兜底） |

## 性能（真机日志，release）

| 文件 | 大小 | 解析 | 记录 |
|---|---|---|---|
| DataFlash（ArduCopter） | 82.6 MB | **274 ms** | 2,555,515 |
| ULog（PX4） | 4.45 MB | 9 ms | 78,259 |
| tlog（ArduPlane） | 34.7 MB | **737 ms** / 峰值 **62 MB** | 478,031 |

> tlog 这一项有个前因：两趟转换（先建 `Vec<TlogEntry>` 再转 LogFile）实测峰值 454 MB /
> 1.80 s，是文件大小的 13 倍。改成单趟（`parse_to_logfile`）之后 62 MB / 0.74 s ——
> 300 MB 的 tlog 从"会把进程打爆"变成"约 6 秒能开"。

## 三条设计取舍（写在 proto/log.md 里）

1. **格式看魔数，不看扩展名**：用户会改名，下载到一半的文件扩展名也会撒谎。
2. **一次只缓存一个日志**：用户是在分析，不是比对。
3. **分析的每个数都能指回某条消息**：算不出来就给 0 并在 `notes` 里点名缺什么，
   绝不拿另一个量顶替（AMSL 高度当相对高度、地面速度当空速）。


---

## 日志下载速度：MAVFTP 三个协议错位修好（2026-12-10，真机 PX4 1.18）

用户报障：「日志下载比 QGC 慢」。实测确实如此 —— 2.8 MB 的 `.ulg` 10 分钟没下完（< 4.6 KB/s），
界面进度长期 0。根因不在带宽、也不在 gcsd 的处理开销，而是三处**协议语义**写错了
（完整复盘见 `PITFALLS.md` E8）：

1. MAVFTP 的 **ACK 没有 error 前缀**，旧代码把 `data[0]` 当错误码 → 每个数据包被丢弃；
2. PX4 的 `BurstReadFile` 请求里 `size` **必须 ≤ 239**，旧代码填 255 → 每个 burst 被 NAK 3；
3. **RESET 与 OPEN 必须串行**（PX4 不接受连发，否则 open 回 103）。

顺带把 PX4 的日志列表从「每个目录死等 800 ms」改成「静默 150 ms 或空应答即推进」。

| 项目 | 修复前 | 修复后 |
|---|---|---|
| 2.8 MB `.ulg` | 600 s 未完成 | **7.7–8.2 s = 340–361 KB/s** |
| 8.5 MB `.ulg` | — | **22.6 s = 374.6 KB/s** |
| 529 KB `.ulg` | 进度 0 | 2.0 s = 264 KB/s |
| 日志列表（20 个日期目录） | 17 s | 6 s |
| 独立探针 `examples/ftp_speed`（同一协议、极简实现） | — | 325 KB/s |

**为什么可以认定"已经和 QGC 一样快"**：同一条 USB 链路上，只做 FTP、不做任何其他事的
`examples/ftp_speed` 是 325 KB/s，而 gcsd 端到端是 340–375 KB/s ——
**gcsd 的处理开销不再是瓶颈**，剩下的上限来自「PX4 每传满 35 KB 就停一下、等下一个 burst 请求」
这条固件节奏，任何走同一协议的客户端（含 QGC）都在这个上限之下。

**回归口径**（新增脚本）：

```bash
node scripts/log-speed-probe.mjs ws://127.0.0.1:8080/ws <id>   # 实时时间线 + 最终吞吐
# 门槛：PX4 + USB 上 kbps ≥ 150，stalls 不随文件变大而增加
```

单测覆盖了这两个曾经的静默错误：
`mavftp::tests::burst_payload_keeps_every_byte`（ACK 一个字节都不能剥）、
`mavftp::tests::open_accepts_px4_style_size_only`（PX4 的 OPEN 应答格式）。


---

## 2026-12-15：v0.3.0 之后的功能补齐（签名 / GNSS / 元数据 / 直通）

- **MAVLink v2 签名**：mav-core 启用 `mav2-message-signing`；会话层入站验签、出站签名帧；server 设置脱敏与自动重连；gcsd 时间戳水位落盘 `<data_dir>/signing-state.json`；SettingsDock 新增签名区块。
- **GPS 完整性**：`mav-core` 切到 all 方言，解析 `GNSS_INTEGRITY`(441)；新增核心版 `GnssPanel`，`test-gnss.mjs` 16 项。
- **SERVO / RELAY 元数据**：本地 pdef 中 250 个定义替换为 ArduPilot 官方完整定义（`SERVOx_FUNCTION` 128 项枚举等），补 26 个中文枚举词条。
- **串口直通与 DShot（BLHeli 4way）直通**：新增拓展版 `passthrough` 面板（面板总数 47）、`SerialPassthrough` 状态机、`BlheliRuntime`/`RawTap`、`MavSession` 原始字节出站模式；直通期间修正心跳超时与 pump 看门狗误判断链。proto 新增 `passthrough.md`；本机假飞控 WS 冒烟 14 项断言通过。
- **文档**：重写 README、SUMMARY、HANDOFF，更新 EDITIONS / STUDIO / GAP / ACCEPTANCE 等，面板计数 11 / 39 / 47。
- **验证**：Rust 627 passed；前端 257 passed；clippy / fmt / svelte-check / eslint / prettier / build 与契约脚本全部通过。
- **限制**：以上均未在真实飞控 / 电调 / 接收机硬件上验证；直通不含固件刷写（已内置 AM32 / BLHeli_S 电调调参：读取 / 修改 / 写入并回读校验，BLHeli_32 / Bluejay / JESC 只读拒绝写入）。


---

## 2026-12-15：拓展版内置 ROS 2 数据源（Foxglove Bridge 只读客户端）

- 新增 `crates/gcsd/src/ros2.rs`：`ros2msg` schema 解析 + CDR 解码（基础类型、嵌套消息、定长/变长数组、Header/Time/Duration、大数组截断预览、错误处理），并覆盖 bounded string 与常量识别。
- 新增 `crates/gcsd/src/ros_bridge.rs`：Foxglove WebSocket 只读客户端（serverInfo / advertise / unadvertise / subscribe / unsubscribe / Time 忽略 / 自动重连）与 `RosManager`（频道表、订阅集合、10 Hz 广播限速、droppedFrames、解码错误限频、`ros.get` 快照）；新增 `domain-ros` 拓展版专属 feature。
- server 新增 `ros_cmd.rs` 与 WS 命令 `ros.configure / ros.disconnect / ros.subscribe / ros.get`；非拓展版返回 `not_supported`；Hub 的 ROS 通道独立于飞控链路。
- 前端新增 `rosFeed.ts`、`RosPanel.svelte`（Topic/Schema 浏览器、订阅、Raw JSON 树、数值字段曲线、错误展示）与 `RosJsonTree.svelte`；注册为拓展版第 48 个面板并进「调试分析」预设。
- 文档：新增 `proto/ros.md`，同步 README / SUMMARY / EDITIONS / DEVELOPMENT / GAP / ACCEPTANCE / I18N 等计数与说明。
- 验证：Rust 646 passed；前端 265 passed；假 Foxglove Bridge 集成测试与真实 debug gcsd 冒烟 9 项通过；clippy / fmt / svelte-check / eslint / prettier / build / 文档计数通过。
- 边界：ROS 2 `ros2msg` + CDR 与 JSON；不支持 `ros2idl`、ROS 1、`wss://`、发布/服务调用；未在真实 ROS 2 环境实测。

## 2026-12-15（续）：前端完整显示各种 ROS 数据

- Rust `ros2.rs` 新增富数据提取 `decode_rich`：Image / CompressedImage、OccupancyGrid、LaserScan、PointCloud2，以 base64 完整携带二进制载荷（单条 16 MiB 上限），返回 `ros.rich` 事件；`RosManager` 缓存最新富数据并在 `ros.get` 中重发。
- 前端新增 `RosRichView.svelte`：Canvas 绘制原始图像（rgb8/bgr8/rgba8/bgra8/mono8/mono16/32FC1）与压缩图像、栅格地图灰度/未知色、LaserScan 极坐标散点、PointCloud2 XY/XZ/YZ 投影散点；String / Log / DiagnosticArray 文本、日志与诊断卡片视图；`RosJsonTree` 不再截断长字符串。
- **修复前端通用缺陷**：`parseControlFrame` 的未知控制帧从丢载荷的 `{type:'unknown'}` 改为透传原始 type + 全部字段（保留 `unknownType` 便于调试），否则 `ros.*` / `passthrough.*` 等扩展帧无法在真实 WS 链路上到达 feed。同步更新 smoke/test-log-decode 断言。
- 测试：Rust 646 passed；前端 265 passed（`test-ros.mjs` 8 项）；Edge headless + 假 Foxglove Bridge 真实浏览器冒烟 6 项通过（图像像素、栅格、扫描、点云、文本、无异常）。
- 边界：Raw 预览对超过 4096 项的原始数组仍截断；富数据单条 16 MiB；点云绘制最多抽样 40000 点；未在真实 ROS 2 环境实测。

## 2026-12-15（续）：预设布局优化（18 → 20 套）

- 新增两套场景化预设：**串口与直通**（`console` + `passthrough`，两列同屏）与 **ROS 2 数据**（`ros` + `plot`，ROS 富数据视图与飞控曲线对照）。
- 「调试分析」恢复为 4 块 2×2：`raw` / `plot` / `params` / `def-stream-rates`，不再把 ROS 与直通面板挤进同一屏。
- 预设总数 18 → 20；所有预设继续满足 2–6 块、每块 ≥240×140 px、最多 2 层 split、每层等分等密度回归（`test-presets` 103/103）；三档裁剪、每面板至少一个预设收留。
- 文档同步：README、SUMMARY、ACCEPTANCE、DEVELOPMENT、GAP、STUDIO、MP-PLUGINS-COMPARISON 预设数改为 20；`check-doc-counts` 通过。

## 2026-12-15（续）：QGC .plan / Mission Planner .waypoints 任务互导

真机只读探测：COM14 USB CDC 自动发送 MAVLink v2，`target/debug/gcsd.exe --source serial:COM14:115200` 识别为 **PX4 1.18.0-rc · Quadrotor · uid 0x3034511631343739**，1199 个参数 0.78 s 拉取完成，任务下载返回 0 条（只读，未上传/未写参数）。

- 后端 `mission::io` 新增 `export/import_qgc_plan`（fileType=Plan、version=1、mission.version=2 的 SimpleItem，7 参数、doJumpId→本地 seq 映射、QGC ComplexItem 明确拒绝）与 `export/import_mp_waypoints`（QGC WPL 110，12 列、首行 home 跳过、连续 index 与 DO_JUMP 目标校验）。坐标帧在文件普通帧（0/3/10）与 RGCS 内部 INT 组（5/6/11）之间换算；QGC/MP 导出可选 `home`，缺省时用首个非零坐标任务项占位、海拔写 0，界面提示。
- 服务端 `mission.export/import` 增加 `qgc_plan` / `mp_waypoints`，`parse_home` 校验可选 home；`mission.export.result/import.result` 回显 format，前端只接受与请求一致且 req_id 匹配的答复。
- 前端 `MapPanel` 任务文件弹层新增 QGC「导出/导入 .plan」与 Mission Planner「导出/导入 .waypoints」按钮，任务文件选择器接受 `.plan/.waypoints`；导出携带 `missionState.remoteHome`；修复成功提示被重开弹层清空的问题，导入 note（忽略围栏/集结点、home 行跳过等）可在重开后查看。
- 验证：Rust 单测新增 mission io 11 项 + server 1 项，全量 **658 passed / 0 failed**（2 个既有 ignored）；前端 **267 passed / 0 failed**，clippy `-D warnings`、fmt、svelte-check 0 errors、eslint、prettier、build 通过；真实 debug gcsd + 只读真机连接 WS 端到端 **33 项断言**；Edge headless 真实界面 **27 项断言**（导入 PX4 官方 .plan 样例、导出 QGC/MP 文本校验、占位 home 提示、MP 回导 note、无未捕获异常）。
- 边界：只支持 QGC SimpleItem 与 MP QGC WPL 110；QGC ComplexItem（Survey/CorridorScan/StructureScan 等）明确报错；两种格式均只转换任务项，不导入/导出围栏、集结点、planned home；未在真实 QGC / Mission Planner 客户端打开验证，也未向真机上传任务。

## 2026-12-15（续）：MAVLink v2 离线帧验签与签名面板

- 后端：`mav-core::signing` 新增纯函数 `verify_v2_frame / verify_v2_frame_hex`（`FrameVerification`）：校验单条原始 MAVLink v2 帧结构（STX/length/flags/SYSID32/签名长度），用给定 32 字节密钥重算 SHA-256/48 并比较 6 字节签名；返回 sysid/compid/msgid/sequence/payload_len/flags/link_id/timestamp/signature/computed_signature。未签名 v2 帧返回 `signed=false, valid=false`；v1/截断/多帧/坏 flags/坏十六进制/坏密钥明确报错。**只验签名，不检查 CRC-16、消息语义、时间戳新鲜度或重放**。
- 服务端：新增 WS 命令 `signing.verify`（`frame_hex` + `key_hex` + 可选 `req_id`），纯计算、密钥不回显不落盘不写日志；成功回 `signing.verify.result`，坏输入/坏帧回 `signing.error / bad_request` 并回显 `req_id`。原有 `signing.status / signing.get` 会话级验签/防重放/出站签名保持不变。
- 前端：`signingFeed.ts` 新增 `requestSigningVerify`（单 pending、8 秒超时、`req_id` 关联、结果防御式归一化、错误清理）、`signingTimestampToUnixMs` 与测试重置；新增核心面板 `signing`「MAVLink 签名」`SigningPanel.svelte`（三档 12/40/49）：250ms 镜像实时状态与五类计数（通过/未签名放行/校验失败或重放/拒收/已签发送）+ 离线验签器（原始帧 hex、密钥 password 可切换显示、有效/篡改/清空示例、结果明细，不写 localStorage）；新增预设 `signing`（signing + raw，共 21 套）。注册表/editions/预设计数与相关文档同步。
- 验证：Rust 全量 **660 passed / 0 failed**（新增 mav-core 签名单测 2 项）；前端 **271 passed / 0 failed**（test-signing 8 项、test-edition 12 项、test-presets 108/108）；clippy `-D warnings`、fmt、svelte-check 0 errors、eslint、prettier、build 通过；真实 debug gcsd + 真飞控只读连接 WS `.tmp/signing-verify-e2e.mjs` **39 项断言**；Edge headless `.tmp/signing-ui-smoke.mjs` **22 项断言**（有效/篡改/未签名/v1 错误/客户端密钥拦截/清空/无 localStorage 密钥/无异常，截图 `.tmp/signing-panel.png`）。
- 边界：演示密钥 `0xA5×32` 仅作公开测试向量；离线验证不替代实时会话层 CRC/防重放。

### 真机同密钥签名联调（2026-12-15，PX4 1.18.0-rc，COM14）

- 先确认飞控 `ARMED=false`、发送帧全部未签名（`SIGNED_FRAMES=0`）；通过一次性串口助手向 sysid=1/compid=1 发送 unsigned `SETUP_SIGNING`（随机 32 字节密钥，不写入文档），飞控随后开始发送带 `IFLAG_SIGNED` 的签名帧。
- 在运行中的已安装 RGCS 后端配置同密钥、`mavlink_signing_enabled=true`、`link_id=1`、`allow_unsigned=false` 并重连 COM14：WS 显示 `state=signed`、`enabled=true`、`key_set=true`；8 秒窗口 `rx_signed` 0→3436、`tx_signed` 24、`rx_unsigned=0`、`rx_bad=0`、`rx_rejected=0`，`hb_age_s≈0.38s`，vehicle 识别为 PX4 1.18.0-rc。
- Edge headless 打开安装版签名面板（`http://127.0.0.1:47823`，layout=`signing`）：11 项断言通过——徽标「已启用 · 已收到签名帧」、严格模式、Link ID 1；`rx_signed` 6899→7223、`tx_signed` 36→37 持续增长，`rx_unsigned/rx_bad/rx_rejected` 恒为 0，无未捕获异常；截图 `.tmp/signing-live-real-fc.png`。
- 恢复：断开链路后发送带当前密钥签名的零密钥 `SETUP_SIGNING`（link_id=2），串口复核飞控恢复 `SIGNED_FRAMES=0`、`UNSIGNED_FRAMES>0`、`ARMED=false`；RGCS `POST /settings` 恢复 `enabled=false`、清除密钥、`link_id=0`、`allow_unsigned=false` 并重连成功（`state=disabled`）。临时助手与密钥文件已删除；未测试 ArduPilot 同密钥联调与跨设备时钟偏差。

### 签名面板内配置（2026-12-15）

- `SigningPanel.svelte` 现包含「签名配置 · 本机 RGCS」区：启用、允许未签名帧、密钥输入（password/可显示/留空保持）、清除密钥、Link ID 0–255、保存签名配置、重新读取；读写 `/settings` 签名子集，不触碰其它设置、不回显密钥、不写 localStorage。新增 `buildSigningConfigPatch` 纯逻辑与 1 项单测（test-signing 共 9 项）。
- 真机 UI 闭环：Edge headless + 临时 debug `gcsd`（独立数据目录，COM14 已签名 PX4 1.18.0-rc）+ `.tmp/signing-config-ui-smoke.mjs`，**18 项断言通过**：初始读入未启用/无密钥/Link ID 0；非法密钥客户端拦截不落盘；页面输入随机密钥并勾选启用/Link ID 1/严格模式保存，提示自动重连；设置 `enabled=true/key_set=true/link_id=1/allow_unsigned=false`、响应密钥为空；实时区自动变 `signed`，`rx_signed 236→1681`、`tx_signed 16→18`，`rx_unsigned/rx_bad/rx_rejected=0`；同页取消启用、清除密钥、Link ID 0 保存后配置恢复默认并提示签名未启用；无未捕获异常；截图 `.tmp/signing-config-live.png`。测试后再次禁用飞控签名并复核 `SIGNED_FRAMES=0`，清理临时助手与密钥。

### 数值表显示全部字段（2026-12-15）

- `TelemetryPanel.svelte` 保留 78 项归一化快照，并新增「全部消息原始字段」：从 `rawFeed.lastFieldsOf()` 读取所有已收到消息的完整 fields（`series.ts::flattenRawFields` 递归展开数组/嵌套对象，保留数值/0/NaN→—/布尔/字符串/null）；按消息分组、默认全部展开、可按消息名/字段名过滤、可单独折叠组、可分别开关快照与原始区域；面板通过 `setWant(wantId, [], 10)` 自动订阅全部消息（唯一 id 由 `TablePanel` 的 panelId 生成），卸载 `dropWant`。新增 `flattenRawFields` 单测（test-series 共 12 项）。
- 真机浏览器验证：Edge headless + debug `gcsd`（COM14，PX4 1.18.0-rc）+ `.tmp/table-ui-smoke.mjs`，**20 项断言通过**——实时 11 种消息 / **140 字段（124 数值）** + 78 快照；DOM 行数=汇总字段数；数组 `pose_covariance[i]` / `q[i]` 展开；按 `HIGHRES_IMU` / `xacc` 过滤、组折叠/展开、快照/原始开关均通过，无未捕获异常；截图 `.tmp/table-full-real-fc.png`。
- 全量前端回归：**273 passed / 0 failed**（test-series 12、test-signing 9、test-edition 12、test-presets 108/108），svelte-check 0 errors / 7 既有 warning，eslint / prettier / build 通过；文档面板 49 / 预设 21 计数同步。原始字段集随飞控实际发送的消息动态增长（未收到的消息不列字段）。


## 2026-12-19：文件管理面板、统一导出、构建/首屏优化与开发磁盘清理

- **文件管理**：新增 `crates/server/src/files_ws.rs`（四类白名单根、路径消毒与越界防护、原子上传、列表/删除/清理/重命名、打开日志保护、部分失败语义、7 项单测）与 WS `files.*` / `log.rename`、HTTP `/files/upload` / `/files/download`；新增 `proto/files.md`。前端新增 `filesFeed.ts`、`fileDownload.ts`、`FileManagerPanel.svelte`，注册 `files` 面板（核心/标准/拓展 12/42/51），「日志分析」预设改为日志 + 地图 + 文件三列；`LogPanel.svelte` 增加拖拽导入、时间/大小筛选、批量导出与重命名，`logFeed.ts` / `decode.ts` 增加 `log.renamed`。所有面板导出改走 `downloadBlob`（浏览器下载 + 尽力写入 `data/exports`）。
- **构建/首屏**：`vite.config.ts` 拆出 `zh-dict` chunk（主入口 2.17 MB → 585.49 kB，gzip 212.03 kB），sourcemap 默认关闭（`RGCS_SOURCEMAP=1` 才开）；`tower-http` 启用 gzip / brotli 在线压缩；Cargo release 启用 thin LTO / codegen-units=1 / strip。dist 由约 10 MB 降到约 3.4 MB。
- **磁盘清理**：新增 `scripts/clean-dev.mjs`（默认只读报告，`--clean` 安全项，`--cargo` 清 `target` / `desktop/target`，`--scratch` 清工作区根 `../.tmp`，`--all` 合并，`--data-logs` 显式清 `data/logs`，支持 `--dry-run` / `--json`）。实测 G: 盘曾用 623/684 GB：Cargo 构建产物 249.9 GB、临时目录 11.6 GB；执行清理后释放约 245 GiB。
- 验证：Rust `cargo test --workspace --offline` **1080 passed / 0 failed / 2 ignored**，clippy、fmt、edition-core/standard check 通过；前端 `pnpm test` **381 passed / 0 failed**，svelte-check 0 error / 7 既有 warning，lint、prettier、extended build 通过；7 个契约/文档脚本全部通过；真实 debug `gcsd` 冒烟 9 项通过（上传 / 下载 / 越界拒绝 / 扩展名白名单 / WS files.list）。

# 验收清单（每一条都能用一条命令复现）

> 这份文件的目的：**不让人靠记忆或相信叙述来判断某个结论还成立不成立**。
> 每一行都是「结论 + 数字 + 复现命令」。命令跑不出同样的数字，就当它不成立。
>
> 实测日期：2026-12-06 · 环境：Windows / ArduCopter SITL 4.x / Node 26 / Rust 1.100

---

## 0. 前置

```powershell
# 起 SITL（注意两个坑：HOME 必须设；--defaults 的路径不能加引号，见 PITFALLS E5）
$env:HOME = "$env:USERPROFILE\Documents\Mission Planner\sitl\copter"
cd "$env:USERPROFILE\Documents\Mission Planner\sitl"
.\ArduCopter.exe --model "+" --home "47.3977419,8.5455939,488,270" `
    --defaults "$env:USERPROFILE\Documents\Mission Planner\sitl\default_params\copter.parm" `
    --serial0 tcp:0

# 起地面站
gcsd --source tcp:127.0.0.1:5760 --listen 127.0.0.1:8080 --web web/dist
# 成功标志：参数拉取结束 received=1351 total=1351
```

**跑全量回归**（11 项）：
```powershell
node scripts/regression.mjs
```

---

## 1. 阶段 0 · 只读监控器

| 结论 | 数字 | 复现 |
|---|---|---|
| 遥测帧格式与频率正确 | 20 Hz 推送，字段与 proto/frames.md 一致 | `node scripts/verify-e2e.mjs ws://127.0.0.1:8080/ws 3` |
| Raw 通道限流与原始单位 | 4 s 内 ATTITUDE ≤ 10 Hz，单位是弧度/毫秒（未归一化） | `node scripts/raw-probe.mjs ws://127.0.0.1:8080/ws 4000` |
| Raw 前后端契约 | 4 条断言全过 | `node scripts/check-raw-contract.mjs ws://127.0.0.1:8080/ws` |
| 服务端吞吐 | **78 msg/s**（`SET_MESSAGE_INTERVAL` 生效后） | SITL 日志 + gcsd 的 `rx_msgs` |
| 地图 GCJ-02 偏移 | 北京 z=15 偏移 **+145.5 px**，随 z 线性放大 | `node scripts/geo/probe.mjs` → docs/PROVIDERS.md |
| 地图 provider 坐标系 | 实测 5 个端点**全部 xyz**，其中高德为 GCJ-02 | docs/PROVIDERS.md §0 |
| 多客户端不互相拖慢 | 5 客户端 × 45 s，每个都是 **20.0 fps**，内存 17.1→17.3 MB | `node scripts/soak.mjs 45 5` |

---

## 2. 阶段 1 · 参数只读

| 结论 | 数字 | 复现 |
|---|---|---|
| pdef 解析 | **5855 条**，**24.8 ms** | gcsd 启动日志 `参数通道已就绪 meta=5855` |
| 全量拉取 | **1351–1370 条**，**≈800 ms** | gcsd 日志 `参数拉取结束 received=N total=N` |
| 参数表渲染 | 5855 行虚拟滚动 **61 Hz** | 浏览器 Performance 面板 |
| 服务端搜索 | **< 1 ms** | 参数面板输入关键字 |

> 与 MP 逐项零差异：**脚本就绪，缺 MP 导出样本**。
> `node scripts/compare-mp-params.mjs data/mp-params-export.txt`

---

## 3. 阶段 2 · 参数写入 + 10 个面板

| 结论 | 数字 | 复现 |
|---|---|---|
| 单参数写入 | 4/4 成功，飞控回帧值一致 | `node scripts/param-write-probe.mjs ws://127.0.0.1:8080/ws ATC_RAT_RLL_P 0.2` |
| DSL 四类参数写入 | 4/4（number/enum/bitmask/bool） | `node scripts/dsl-write-e2e.mjs ws://127.0.0.1:8080/ws` |
| 串行写入不丢 | 连续 5 条，**163 ms**，done 5 / failed 0 | 参数备份面板导入 |
| 备份导出 | **1352 条 / 34.1 KB** | 参数备份面板「导出」 |
| 电机测试命令 | result=**0 (ACCEPTED)**，32/170/172 ms | 电机测试面板 → 确认 |
| 面板定义 | **10 个**，7 种类型全覆盖，JSON 驱动 | `web/src/studio/panels/defs/*.json` |

---

## 4. 阶段 3 · 任务规划 + 控制动作

| 结论 | 数字 | 复现 |
|---|---|---|
| 任务下载 | 逐条拉齐，含 seq=0 的 home | `node scripts/mission-probe.mjs ws://127.0.0.1:8080/ws` |
| 上传→下载闭环 | **int32 精确相等** | `node scripts/mission-upload-e2e.mjs ws://127.0.0.1:8080/ws` |
| 地图编辑后上传生效 | 拖动航点往返 **60 ms**，坐标一致 | 地图面板拖动 → 上传 |
| 命令白名单 | 9 条放行，185 被拒 | `node scripts/command-probe.mjs ws://127.0.0.1:8080/ws` |
| 上传前必须先下载 | 未下载时**不发任何帧** | 地图面板直接点上传 |

**关键背景**：ArduPilot 的 mission index 0 是 home，飞控**会静默丢弃**对它的写入
（`AP_Mission.cpp:529-533`），所以上传时 schema 从 seq=1 开始（PITFALLS A7）。

---

## 5. 阶段 4 · 日志分析

| 结论 | 数字 | 复现 |
|---|---|---|
| DataFlash .bin | 3 份真实日志：93,772 / 119,204 / 74,736 记录 | `cargo run -p logparse --example report -- <file.bin>` |
| .tlog | **2088 条 / 10 种消息 / 25.6 ms** | `cargo run -p logparse --example tlog_report -- <file.tlog>` |
| 日志通道 WS | list→open→series 三段全通，93772 记录 / 38 ms | `node scripts/log-probe.mjs ws://127.0.0.1:8080/ws sample.bin` |
| **大日志（45 MB / 119 万条）** | 解析 **463 ms**（427 MB/s），WS 往返 656 ms；取 3 条曲线 75 ms | 见下 |
| 曲线绘制 | 3930 点 **0.17–0.23 ms/帧**，60 fps | 日志面板选 ATT 三字段 |
| 回放通道 | play/pause/seek/rate **6/6** | `node scripts/replay-full-probe.mjs`（需 mcap 模式） |


大日志的复现：
```powershell
# 把一份真实日志拼接 10 份 -> 45.5 MB / 1,192,040 条记录
$b = [IO.File]::ReadAllBytes('数据源.bin')
$fs = [IO.File]::Create('data/logs/big-test.bin')
for ($i=0; $i -lt 10; $i++) { $fs.Write($b,0,$b.Length) }; $fs.Close()

cargo run -p logparse --release --example report -- data/logs/big-test.bin
# 解析 106 ms / 427.5 MB/s / 11.20 M 条记录/s

# 走 WS 打开（gcsd --log-dir data/logs）
# log.open -> 1,192,040 条 / 463 ms；log.series(ATT 三字段, max 2000) -> 75 ms
```

> 拼接会让文件带 10 份 FMT 定义，解析器正确识别成 1871 条 FMT 而不是报错——
> 顺带验证了「同一文件里重复定义」的容错路径。

---

## 6. 横向：传输层 / 姿态 / 安全 / CI

| 结论 | 数字 | 复现 |
|---|---|---|
| tcp | SITL 全程使用 | 全量回归 |
| udpin / udpout | 400 条 / 双向通 | `node scripts/transport-e2e.mjs` |
| serial（pty） | **3/3 通过** | `bash scripts/vserial-test.sh`（Linux/WSL） |
| serial（Windows COM） | COM11 能打开（修复前报「指定的路径无效」） | `gcsd --source serial:COM11:9600` |
| **姿态对照** | 最大差异 **0.008°**，1073 对齐样本 | `cargo run -p logparse --example verify_attitude -- a.tlog b.BIN` |
| 安全边界 | **8/8**（路径穿越/坐标越界/危险命令） | `node scripts/security-probe.mjs` |
| CI | 4 个 job 全绿（linux/win/arm64/web） | GitHub Actions |
| Linux 运行时 | x86_64 与 aarch64 都真的启动过、HTTP 200 | WSL / Docker --platform linux/arm64 |

---

## 6.5 资源占用与性能（PLAN 阶段 0 第 3 条 + 阶段 1 第 1 条）

| 结论 | 数字 | 复现 |
|---|---|---|
| **后端 CPU** | **2.0% 单核**（16 核整机 0.12%），远低于 15% 要求 | `node scripts/soak.mjs 60 3` + 任务管理器 |
| 后端内存 | 19.7 MB（5 分钟 3 万帧后 17.4 MB，零增长） | `scripts/mem-sample.ps1` |
| 帧编码（60 字段） | 8.1 μs（debug） | `cargo test -p server --test perf_guard -- --nocapture` |
| 帧编码（60 字段，release） | **317 ns**（criterion 中位数，CI 不定） | `cargo bench -p server --bench frame` |
| dirty 位图扫描（release） | **764 ps** | 同上 |
| 参数搜索（release，5855 条） | `rll` **567 µs** / `ATC_RAT` **11.3 µs** / `batt` **257 µs** | 同上 |
| 参数搜索（5855 条） | 1.64 ms（debug）/ <1 ms（release） | 同上 |
| **前端 CPU** | ✅ **飞行预设 14.9% 主线程**，见 §15 | `node scripts/perf-cpu.mjs` |
| 参数拉取归因 | 808 ms = 227 ms 飞控准备 + 581 ms 传输（其中最后 5 条停顿 400 ms） | `cargo run -p logparse --example param_rate -- <tlog>` |

### 前端 CPU 为什么标黄

同一张地图面板：`--disable-gpu` 51.4%，带 GPU 23.4% —— **差 2.2 倍**。
更关键的是**同一配置连测两次差 8.6 点**（26.9% vs 18.3%），即这套测法噪声 ±8 点。

所以：
- 小于 8 点的差异不能下结论
- PLAN 的「< 20%」需要**真实浏览器**（有硬件合成）才能判定，headless 只能看相对大小
- 逐面板相对值仍有意义：map > scene3d > hud > plot > log > raw > table > params

**方法论**：测一个指标之前，先测这个指标本身的噪声。

### 参数「首次加载 < 200 ms」的归属

```text
gcsd 从发 REQUEST_LIST 到收齐:  808 ms
  tlog 里 PARAM_VALUE 跨度:     581 ms
  差值 ≈ 227 ms                ← 飞控准备时间
中位间隔 84 µs → 按这个速度跑完全表只要 113 ms
最大间隔 100.5 ms，集中在最后 5 条（#1346–#1350），且窗口内无其他消息
```

**没有重传**（加了 Listing→Retrying 的 warn 日志，重跑 SITL 未触发）。
所以 200 ms 在 ArduPilot 上不可达属**协议/固件侧下限**，不是实现缺陷。
如果 PLAN 的 200 ms 指的是 pdef 元数据加载，我们 24.8 ms，达标 8 倍。

---

## 6.6 提交流程门禁

| 结论 | 数字 | 复现 |
|---|---|---|
| 本地门禁与 CI 完全对齐 | 9 项全过 | `powershell -File scripts/pre-commit.ps1` |

9 项 = cargo fmt --check / clippy -D warnings / cargo test / pnpm test（前端单测）/
pnpm format:check / pnpm lint / pnpm check+build / check-dsl-types /
check-proto-types + check-frame-fields（帧名 + 已类型化帧的字段）。

> 2026-12 复核：此前这份表写的是「6 项」，而脚本早就是 8 项；实际跑一遍发现
> `clippy -D warnings` 是**红的**（21 条 warning：transport 2 / server 15 / gcsd 4）。
> 也就是说这条结论当时是假的——文档里的项数与代码里的项数各说各话，而没人真跑。
> 现在三者对齐到脚本的 Step 编号，并已修复到全绿。

> 这条存在的原因：我在同一个坑里踩了三次（clippy 没带 -D warnings、clippy 失败但 commit 照执行、
> fmt 完全没跑），三次都是「本地门禁比 CI 少做一步」。能自动化的就不该靠记性。

---

## 6.7 验证体系本身

| 结论 | 数字 | 复现 |
|---|---|---|
| 提交前门禁 = CI 的 9 项 | 9/9 | `powershell -File scripts/pre-commit.ps1` |
| **前端单测**（解码器 + 校准协议） | **27/27** | `cd web && pnpm test` |
| **探针自检**（不依赖 SITL） | **5/5** | `node scripts/probe-check.mjs` |
| 端到端回归 | 12/12 | `node scripts/regression.mjs`（需 SITL） |

三层独立，任一层失败不会伪装成通过：

| 层 | 失败模式（如果不做这层） |
|---|---|
| 门禁 | 本地绿、CI 红（已发生 3 次） |
| 自检 | 探针一碰就崩，但列表里仍显示"有 12 项"（已发生 1 次，15 轮未发现） |
| 回归 | 功能坏了但没人知道 |

> 探针自检的每个探针都自己起 gcsd（端口 18120–18124），跑完即杀，
> 所以它对环境零要求——这恰恰是它能发现"工具坏了"的原因。

---

## 6.8 契约与实现的一致性（2026-12-06 全量核对）

逐份契约提取 JSON 字段名，再 grep 实现里的同名帧，比对集合差。

| 契约 | 结果 |
|---|---|
| `frames.md` | ✅ 布局 / MAGIC / KIND / `12+6*count` / 4 条规则逐条一致 |
| `command.md` | ✅ queued(id,command) / ack(id,command,result) / error(code,message) |
| `mission.md` | ✅ 修正 2 处（见下） |
| `params.md` | ✅ 修正 1 处（idle） |
| `replay.md` | ✅ 修正 2 处（`t` 而非 `position_s`；补 `replay.state`） |
| `log.md` | ✅ 一致 |

**修正的五处**（代码都没错，全是文档写错）：

| 契约 | 原来写的 | 实际 |
|---|---|---|
| `replay.md` | `replay.seek {position_s}` | `{t}` |
| `replay.md` | 没定义 `replay.state` | seek/rate 的即时回执就是它 |
| `mission.md` | `mission.items` 带 `home` | 不带，前端从 `items[0]` 取 |
| `mission.md` | `mission.error` code 少 `bad_request` | 坐标越界时返回它 |
| `params.md` | stage 无 `idle` | 有，且**不能**映射成 fetching |

> 这类问题的危险在于：**照着契约写探针会得到假通过**。
> `replay.seek` 那个就是——用 `position_s` 发请求，实现读 `t` 得到 0，
> 于是所有 seek 都落回起点，而我当时以为"负数被正确夹紧"。

---

## 7. 明确**没有**验证的（不要当成通过）

| 项 | 缺什么 | 影响 |
|---|---|---|
| 与 Mission Planner 参数零差异 | MP 的 ConfigRawParams 导出文件 | 只能保证「我们与飞控一致」，不能保证「与 MP 一致」 |
| 与 MP 互传航线 | MP 客户端操作 | 我们自测闭环通过，但没和 MP 对过 |
| Jetson Orin 真串口 | 硬件 | 用户态已验证（qemu），硬件层（电平/流控/dialout/供电）未验证 |
| iPad Safari 真机 | 设备 | headless Chrome 的 60 fps 不等于 Safari |
| 固件刷写 / bootloader | — | **不在范围内**（刻意不做） |

---

---

## 9. 原生 App（Windows）

| 结论 | 数字 | 复现 |
|---|---|---|
| 安装包体积 | **4.56 MB**（含后端 + 前端 + 壳） | `powershell -File scripts/build-desktop.ps1` |
| 后端随包分发 | gcsd 作为 Tauri sidecar（7.4 MB），不再依赖外部二进制 | 同上 |
| 启动链路 | 壳 spawn gcsd → 读到 `HTTP/WS 已启动` → 导航 WebView | `desktop/target/release/rgcs-desktop.exe` |
| 运行时内存 | rgcs-desktop 28.6 MB + gcsd 19.0 MB | 任务管理器 |
| **退出不丢录制** | 收尾后 24,946 → **32,948 字节**，且文件可被 `--source mcap:` 读回 36 帧 | 见下 |

退出收尾的复现：
```powershell
gcsd --synth --record data/shutdown-test.mcap --listen 127.0.0.1:18091
# 等 4 秒让它录一点
curl -X POST http://127.0.0.1:18091/shutdown
# 日志应出现「收到 POST /shutdown，开始收尾」-> 「录制已收尾 written=N bytes=M」
gcsd --source mcap:data/shutdown-test.mcap --listen 127.0.0.1:18092   # 能读回 = footer 完整
```

> 对照：直接 kill 进程不会写 mcap footer，文件看起来完好但内容缺一截。
> 这种损坏只在几个月后翻旧日志时才会发现。

---

## 10. 仍缺外部条件的三项

## 8. 复现这套东西的最小成本

```powershell
# 1. 全量回归（需要 SITL + gcsd 在跑）
node scripts/regression.mjs

# 2. 传输层（自己起临时 gcsd，不占 8080）
node scripts/transport-e2e.mjs

# 3. 安全边界
node scripts/security-probe.mjs

# 4. 多客户端浸泡
node scripts/soak.mjs 60 3

# 5. Rust 侧
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
```

整套跑完约 **3 分钟**。任何一项偏离上表的数字，都应视为回归。
---

## 11. 面板矩阵（24 个，2026-12-07）

这一节是「把地面站做到 MP 水平」这一轮扩张后的**面板级验收**。
每个面板都标了验证方式与**没验证到的部分**——后者比前者更重要。

| # | 面板 | type | 数据来源 | 验证方式 | 没验证到的 |
|---|---|---|---|---|---|
| 1 | HUD | `hud` | 遥测 60 字段 | 截图（地平仪/速度带/高度带/航向带/底部状态全在） | 真实飞行姿态下的可读性 |
| 2 | 地图 | `map` | 遥测 + 任务 + 参数 | CDP 双击加航点 / 截图（航点+航线+围栏圈） | 真机长航时轨迹密度 |
| 3 | 曲线 | `plot` | plotBuffer 环形缓冲 | 截图 + CSV 导出实测（t_s 相对秒对齐） | 多轴同时开关时的性能 |
| 4 | 原始消息 | `raw` | raw 通道（≤50 Hz） | CDP 频率统计：ATTITUDE 31.9 / VFR_HUD 7.5 / GPS_RAW_INT 3.2 / SYS_STATUS 1.0 Hz | 高频下 2000 条缓冲的滚动表现 |
| 5 | 数值表 | `table` | 遥测 5 Hz | 截图 | — |
| 6 | 参数 | `params` | pdef 5855 + paramsFeed | CDP 就地编辑：写 0.16 → ack 回 0.15999999642 → 行显示 0.2（飞控取整） | 大范围批量改写在 UI 上的观感 |
| 7 | 参数备份 | `backup` | paramsFeed | 阶段 2 已有的导出/导入流程 | — |
| 8 | 日志分析 | `log` | DataFlash / tlog | 45 MB / 119 万条：解析 463 ms，取曲线 75 ms | — |
| 9 | 3D 场景 | `scene3d` | 遥测 + 任务 | 阶段 0 已有 | 真机姿态平滑度 |
| 10 | 状态总览 | `status` | 遥测 60 字段 | CDP：链路 0.47s/100%、GPS RTK fixed·10 颗·1.2m、8 项无数据如实标注 | 电池/振动/EKF 项（SITL 无这些传感器） |
| 11 | 动作 | `actions` | 遥测 + commandFeed | CDP：8 个模式按钮 + 解锁/起飞/降落/返航/开始任务；起飞在未解锁时禁用 | **没有真的解锁起飞过**（会改变 SITL 状态） |
| 12 | 遥控通道 | `rc` | raw 通道订阅 RC_CHANNELS | 空状态提示正确（SITL 无遥控接收机） | **有数据时的渲染完全没验证过** |
| 13 | 电机测试 | `motortest` | commandFeed | 勾选「桨已拆除」后按钮解锁；真实发 DO_MOTOR_TEST → result=0 已接受（834 ms） | 电机是否真的转动（SITL 无电机） |
| 14 | PID 调参 | `pid` | pdef + paramsFeed | CDP：15 个滑块，值 = ArduCopter 默认（Roll P=0.2 / Pitch P=0.135 / Yaw P=0.3） | 拖动后写入的完整往返 |
| 15 | 传感器校准 | `calib` | pdef + commandFeed | CDP：加速度计/罗盘/水平三项都判为「已校准」（判据方向修过一次） | **没有真的触发校准**（会改变 SITL 传感器状态） |
| 16 | 地理围栏 | `fence` | FENCE_* 参数 | CDP：ENABLE=0 时警告、TYPE 位掩码=7、RADIUS=150/ALT_MAX=100/MARGIN=2 | 多边形围栏（未实现，需 FENCE_POINT 状态机） |
| 17 | 相机/云台 | `camera` | commandFeed + MNT_* | 校验生效：pitch=200 被拒、param7≠2 被拒 | **两条命令都不回执**（SITL 无相机/云台硬件） |
| 18-24 | DSL 独立面板 ×8 | `def-*` | defs/*.json | 截图：失效保护读到 FS_THR_ENABLE=1、飞行模式读到 FLTMODE1=Circle…FLTMODE6=Stabilize、FLTMODE_CH=5 | 各定义里 cond 条件不满足时的灰显（有渲染，没逐个验） |

### 这一轮修的两个框架级问题

| 问题 | 症状 | 根因 |
|---|---|---|
| `PanelSpec.defaultConfig` 从未被消费 | 「失效保护」面板显示的是空速计的内容 | PanelFrame 只传 `node.config`，新建面板时是空对象，PanelEditor 退回 `ALL_DEFS[0]`（按字母序 = airspeed） |
| `paramsFeed` 需先订阅才能读 | 围栏参数明明写进去了，地图上的圈不出现 | `getParamValue` 依赖 `byName`，而 `byName` 只在 `acquireParams()` 之后才有数据 |

> 两个都是「函数能用，但依赖别处的状态先就绪」——类型检查不会报，
> 只有真正建一个新面板、真正跑一遍才会暴露。

### 面板数量的变化

阶段 2 时 10 个 → 现在 **24 个**（含 8 个 DSL 独立项）。
五套预设（飞行 / 调试分析 / 传感器调校 / 规划 / 日志分析）覆盖了其中的常用组合。

---

## 12. 明确**没有**验证的面板级功能

按纪律单独列出来，避免被当成"已完成"：

1. **遥控通道有数据时的渲染** —— SITL 没有 RC 输入，面板只验证了空状态提示。
2. ~~**动作面板真的解锁/起飞**~~ —— **已改为已验证，见 §13**。
3. **校准命令的完整回路** —— 同上，校准会改变传感器状态。
4. **相机/云台的实际动作** —— SITL 没有这两类硬件，命令发了但飞控不回执。
5. **多边形围栏** —— 需要实现 FENCE_POINT 上传状态机，本轮只做了圆 + 高度。
6. ~~**PID 拖动后写入的完整往返**~~ —— **已改为已验证，见 §16**。

> 这六项都需要真机或需要"愿意破坏当前 SITL 状态"，本轮都停在"代码写完 + 静态可验证"。
---

## 13. 完整飞行链路实测（2026-12-07）

这是本项目第一次在 SITL 上跑通「解锁 → 切模式 → 起飞 → 降落」的完整链路，
四条命令全部 `result=0`，飞机真的离地 10 米并稳定降落。

```
发 COMMAND_LONG command=400 (COMPONENT_ARM_DISARM param1=1)   -> result=0 已接受
发 COMMAND_LONG command=176 (DO_SET_MODE param1=1 param2=4)    -> result=0 已接受   (GUIDED)
发 COMMAND_LONG command=22  (NAV_TAKEOFF param7=10)            -> result=0 已接受
发 COMMAND_LONG command=21  (NAV_LAND)                          -> result=0 已接受
```

### 高度遥测（alt_rel，字段 10）

| 阶段 | 读数 |
|---|---|
| 起飞后 1–5 s | 9.99 → 10.00 m（稳定悬停在目标高度） |
| 发 NAV_LAND 后 | 9.98 → 9.53 → 9.01 → 8.46 → 7.97 → … → 4.47 m |
| 下降速率 | 约 0.50 m/s（ArduPilot LAND 的标准速率） |

### 一个必须先满足的前置条件（踩过）

第一次解锁返回 **`result=4`（MAV_RESULT_FAILED）**。
原因不是代码问题：**SITL 启动后 EKF 需要约 30–40 秒收敛**，
期间飞控拒绝解锁。等待后重试即 `result=0`。

> 这条值得写进任何"自动化测试"的说明里：如果脚本在 SITL 刚起来就解锁，
> 会得到一个假的失败。之前所有涉及控制动作的验证都刻意避开了这一步，
> 正是因为知道它会改变 SITL 状态——现在证明这条路是通的。

### 证据边界

- ✅ 命令被飞控接受（ACK result=0）
- ✅ 飞机姿态/高度确实变化（alt_rel 读数）
- ✅ 降落速率符合预期
- ❌ 没有验证 UI 上按钮点击到命令发出的完整路径（这一次是直接发 WS 帧）

> **2026-12-07 补测：三段已串通。** 详见 §14。

---

## 14. UI 按钮 → 飞控动作 的完整闭环（2026-12-07）

§13 只验证了命令能被接受；这一节把 **UI 点击** 也串进去了。

### 操作与回执

| UI 操作 | 命令 | 回执 |
|---|---|---|
| 点「GUIDED」 | DO_SET_MODE(176) | 模式从 LAND 变成 GUIDED(4) |
| 点「解锁」 | COMPONENT_ARM_DISARM(400) | 已接受 · **9 ms** |
| 点「起飞」（高度 10） | NAV_TAKEOFF(22) | 已接受 · **26 ms** |
| 点「降落」 | NAV_LAND(21) | 已接受 · **25 ms** |

### 状态与遥测（同一时刻的设备状态）

```
起飞后 6 秒采样：  alt_rel = 10.00 m   armed = 1   mode = 4 (GUIDED)
降落 20 秒后：     alt_rel =  0.00 m   armed = 0   mode = 9 (LAND)
```

**落地后飞控自动上锁**（armed 从 1 变 0），说明 LAND 的落地检测也正常工作。

### 一个模式相关的坑（第一次没解锁的原因）

第一次点「解锁」失败，当时模式是 **LAND(9)**。ArduPilot 在 LAND 模式下拒绝解锁。
先点「GUIDED」再点「解锁」就成功了。

> 面板上的提示「飞控处于 STANDBY，可以解锁」只看 `system_status`，
> **没考虑当前模式是否允许解锁**。这是一条可以改进的地方——
> 但错误的模式直接给出 `result=4` + UI 回执，用户能立刻看到，不算静默失败。

### 结论

「UI 按钮 → 控制帧 → 飞控动作 → 遥测变化」这条链**四段全部打通**，
这是地面站最核心的一条路径：用户点一下，飞机真的动。
---

## 15. 前端 CPU 实测（2026-12-07）

**这一节替换掉之前那句「headless 测不准」**——换了个测法之后就准了。

### 方法

用 CDP 的 `Performance.getMetrics` 读 `TaskDuration`（浏览器自己累计的主线程忙时间），
在**进程内**做除法算占比。之前的做法是从外部采样 chrome 进程的 CPU，
受调度、其他进程、采样时机影响，同一配置连测两次差 8.6 个点。

```
node scripts/perf-cpu.mjs http://127.0.0.1:8080/ 8
```

浏览器的启动参数里**刻意不加 `--disable-gpu`**：要测的就是真实浏览器（有硬件合成）。

### 结果（每项 8 秒窗口）

| 场景 | 主线程占用 | busy / 墙钟 |
|---|---|---|
| 空白（单表对照） | 1.4% | 0.11s / 8.0s |
| HUD | 9.5% | 0.76s / 8.0s |
| 地图 | 12.0% | 0.96s / 8.0s |
| 曲线 | 7.9% | 0.64s / 8.0s |
| 3D 场景 | 7.0% | 0.56s / 8.0s |
| **飞行预设（5 面板）** | **14.9%** | 1.19s / 8.0s |

### 噪声检查（这次是真的测了）

```
地图连测两次：10.1% / 9.8%   差 0.4 点
```

**0.4 点**，而之前的外部采样是 8.6 点。差 20 倍——**测法选错了，测多少次都没用**。

### 结论

1. 最重的单面板是**地图 12%**，比 HUD 的 9.5% 还高一点（瓦片解码 + 航点投影）
2. 五面板同开 14.9%，**不是简单的线性叠加**（1.4 + 9.5 + 12 + 7.9 + 7.0 = 37.8 那种算法是错的，
   因为各面板的 rAF 回调共用同一帧）
3. PLAN 的「< 20%」在**真实浏览器**下达成，不再是「headless 下测不准」

> 唯一没覆盖的：这是在 1400×900 的窗口下测的。
> 全屏 2K 下的瓦片数量会翻倍，地图占比可能上升——**没有测，所以不写**。
---

## 16. PID 滑块写入往返（2026-12-07）

### 操作

通过 CDP 在「PID 调参」面板上**用真实鼠标拖动**第一块滑块（横滚 速率 P）：

```
滑块范围 min=0.01 max=0.5 step=0.005，初始值 0.2
按下 -> 分 8 步移到 60% 位置 -> 松手（触发 onchange 才写）
```

### 结果

| 读数来源 | 值 |
|---|---|
| 界面显示 | 0.3050 |
| 写入状态标记 | `OK` |
| **独立回读飞控（params.list）** | **0.3050000071525574** |
| **SITL 重启后再读** | **仍是 0.3050000071525574** |

最后一行是重点：**值被写进了 eeprom**，不是只改了内存。
float32 的 0.305 → 0.3050000071525574 是正常的精度表现。

### 顺带看到的完整 ack 生命周期

恢复默认值（0.2）时抓到了三段：

```
ack queued   0.2
ack pending  0.20000000298023224
ack done     0.20000000298023224
```

三条都到了，说明服务端的参数写入状态机（`queued → pending → done`）在真实链路上是完整的。
之前只测过 `done`，没确认过中间态。

### 结论

「拖动滑块 → 松手写入 → 飞控接受 → 独立回读一致 → 重启后仍在」这条链完整打通。

> 测试完成后已把 `ATC_RAT_RLL_P` 恢复成默认 0.2，SITL 状态干净。
---

## 17. 高级参数（Ctrl+F）与面板栏分组（2026-12-07）

### Ctrl+F 切换高级参数（对齐 MP）

MP 的 Ctrl+F 会显示 `Advanced` / `Dev` 级参数；现在我们也有。

| 状态 | 显示行数 | 按钮文案 |
|---|---|---|
| 默认 | **3043** | 高级参数：隐藏 |
| Ctrl+F 后 | **5855** | 高级参数：显示中 |
| 再按一次 | **3043** | 高级参数：隐藏 |

5855 条里只有 3043 条是 `Standard`——**2812 条（48%）默认被藏起来**。
不分级的话，用户打开参数面板看到的是近六千行，找不到 `ATC_RAT_RLL_P`。

过滤依据是 pdef 的 `user` 属性，服务端经 `params.meta` 的 `user` 字段下发。

实现的两点：
1. 快捷键要 `preventDefault()`，否则浏览器会打开自己的查找框
2. 除了快捷键还放了一个**看得见的按钮**——只有快捷键的功能等于没有功能，
   用户不知道有它

### 面板栏按功能区分组

24 个面板原来平铺在一个 `<select>` 里。现在用 `<optgroup>` 分组：

```
飞行操作      HUD / 地图 / 状态总览 / 动作 / 曲线 / 数值表 / 3D 场景
传感器与调校  遥控通道 / 电机测试 / 传感器校准 / PID 调参
调试          原始消息 / 参数
规划与载荷    地理围栏 / 相机云台
日志与备份    日志分析 / 参数备份
声明式面板    8 个 def-* + 通用面板
```

分组名写死在 `registry.ts` 里而不是由 UI 猜前缀——面板与分区的对应关系是**设计决定**，
不是能从名字推导出来的（比如 `pid` 属于传感器调校而不属于调试）。
---

## 18. 配置约束校验（requires / conflicts）—— 机制就位，但没触发过

### 做了什么

DSL 的 `ItemDef` 新增两个字段：

```ts
requires?: RequireDef[];   // 写入前必须满足
conflicts?: RequireDef[];  // 满足则拒绝（互斥）
```

`RequireDef` 复用 `CondDef` 的五个操作符，但**多一个必填的 `reason`**——
只说"条件不满足"等于没说。

四个写入路径（number / enum / bool / bitmask）都过同一个 `guard()`。

### 一个诚实的发现：**当前没有真实场景需要它**

我本来给 `FS_THR_VALUE` 加了 `requires`（要求 `FS_THR_ENABLE != 0`），
但实测发现：**`cond` 已经先拦住了**——`FS_THR_ENABLE=0` 时那一行是灰的，
根本点不到「应用」，`requires` 永远走不到。

翻了一遍 8 份定义，**所有的"依赖"关系都用 `cond` 表达了**：

| 定义 | 依赖方式 |
|---|---|
| failsafe | FS_THR_VALUE 依赖 FS_THR_ENABLE |
| battery | BATT_CAPACITY/ARM_VOLT/ARM_MAH 依赖 BATT_MONITOR |
| flight-modes | FLTMODE_CH 无依赖 |
| 其余 | 同上，全是 cond |

### 那 requires 什么时候才有用

只有**「可编辑但写了无效」**的场景——`cond` 表达不了、或者表达起来很别扭的：

1. **位掩码组合**：`FENCE_TYPE` 的 bit0 开着但 `FENCE_RADIUS=0` →
   围栏半径是 0，等于没围栏。`cond` 无法表达"某个位是 1"。
2. **枚举值的隐含依赖**：`BATT_MONITOR=4`（电压+电流）但 `BATT_AMP_PERVLT=0` →
   电流永远读 0。

这两种都涉及"参数的某一位/某个枚举值"，而 `CondDef` 只有 eq/neq/in/gt/lt，
做不到按位判断。**要真正用上 requires，得先给 CondDef 加 `bit` 操作符**。

### 所以现在的状态

| 项 | 状态 |
|---|---|
| 类型定义 | ✅ |
| 四个写入路径的 guard | ✅ |
| 拒绝时的原文提示 | ✅ |
| **真实场景触发** | ✅ **已触发（见下）** |

> 机制写好了但没用上，和"做了但没验证"是同一类问题。
> 按纪律记在这里，不写进"已完成功能"。

### 顺带修的一个真问题

`failsafe.json` 里原本引用 `FS_LONG_TIMEOUT`，但这个参数在 ArduCopter 4.x 的
**当前 pdef 里根本不存在**（grep `data/apm.pdef.xml` 无匹配）。
面板上显示"（无元数据）"——之前以为是正常现象，实际是**定义引用了不存在的参数**。
已删除该项。

> `FS_THR_ENABLE` / `FS_THR_VALUE` / `FS_GCS_ENABLE` / `FS_OPTIONS` 都在，
> 只有 `FS_LONG_TIMEOUT` 不在。所以不是 pdef 缺整类，是这一个参数被改名/删除了。
### 补充：加上按位判断后，requires 真的用上了（2026-12-07）

`CondDef` 新增两个字段：

```ts
bit?: number;      // 检查第几位
bitIs?: 0 | 1;     // 期望值，默认 1
```

**为什么必须有**：位掩码类参数的依赖本质是"某一位开没开"。
围栏半径只在 `FENCE_TYPE` 的 bit0（圆形围栏）开着时才有意义，
而 `FENCE_TYPE` 可能是 1/3/5/7（任意组合），`neq 0` 表达不了。

然后新建了 `defs/fence.json`，把围栏参数搬进 DSL 并用上它。

### 实测拦截

把 `FENCE_TYPE` 从 7 改成 6（关掉 bit0）后，尝试写 `FENCE_RADIUS=123`：

```
FENCE_RADIUS · Circular Fence Radius · m · 应用 ·
  校验：FENCE_TYPE 没有打开「圆形围栏」（bit0）。
        半径写下去不会生效——先去上面把圆形围栏勾上。
```

**写入被拒，且给出了可操作的下一步。** 测完已把两个参数恢复（7 / 150）。

### 顺带发现一个元数据问题

`FENCE_TYPE` 的位标签渲染出来是 pdef 的版本：

```
bit0 Max altitude
bit1 Circle Centered on Home
bit2 Inclusion/Exclusion Circles+Polygon
```

而 ArduPilot 4.x 实际的位定义是 **bit0 圆形 / bit1 多边形 / bit2 高度 / bit5 自动启用**。

> 也就是说 `data/apm.pdef.xml` 里这一条**与固件不符**（大概率是旧版 pdef）。
> 我在 fence.json 里写的 help 文本是对的，但位标签来自 pdef，所以两个并存看起来矛盾。
> **没有修**：pdef 是外部数据，改成手写会失去"以官方文档为准"的意义。
> 记在这里，等换一份匹配的 pdef 再对齐。
---

## 19. pdef 换源与面板级修复（2026-12-07，第 20–30 轮汇总）

### 最大的一个问题：Copter 段几乎是空的

| | 之前 | 现在 |
|---|---|---|
| `name="ArduCopter:*"` 数量 | **93** | **4691** |
| SERIAL 类 | 0 | 14 |
| SR 类 | 0 | 43 |
| EK3 类 | 0 | 87 |

之前一直说的「6092 个参数」是**所有机型**（Plane/Rover/Sub）的总和。
Copter 那一段是空的，所以很多面板显示「（无元数据）」不是那几个参数特殊，
是整段都没有。

数据来自 Mission Planner 的 `ParameterMetaData.xml`（18586 个，Copter 段 4691 个），
用 `scripts/convert-mp-metadata.mjs` 转成本项目的格式。

### 转换时踩的两个坑

**① `&` 没编码**：XML 解析直接失败
```
entity or character reference not closed: `;` not found before end of input
```
`escAttr` 只转了引号和尖括号，忘了先转 `&`。

**② Values/Bitmask 格式不对**：所有枚举变成空
MP 是 `<Values>1:MAVlink1, 2:MAVLink2</Values>`，
后端要的是 `<values><value code="1">MAVLink1</value></values>`。
原样照抄的结果是**所有**枚举/位掩码的 values/bitmask 都是空数组。

### 面板级 bug

| 问题 | 症状 | 根因 |
|---|---|---|
| `battery.json` 的 id 是 `battery-monitoring` | 电池面板显示的是空速计 | PanelEditor 匹配失败退回 `ALL_DEFS[0]`（字母序 = airspeed） |
| `getParamMeta` 返回 `null` | 状态判定永远走 `ok` 分支 | 写了 `!== undefined`，而实际是 `null` |
| `idle` 被当成 `loading` | 没飞控时说「元数据加载中…」，永远等不到 | 只判了 `stage !== 'done'` |

### 「（无元数据）」拆成五态

这条提示三轮里对应过三种不同根因，已拆开：

```
ok       有元数据
nofc     未连接飞控
loading  元数据加载中…
absent   该固件无此参数
bare     有值但无文档（裸参数）
```

**`bare` 是真实存在的**：飞控有 `ARSPD_TYPE`，但 ArduCopter 的 pdef 里没有它的文档。

### 新增的 DSL 定义（5 份，总数 14）

| 定义 | 内容 |
|---|---|
| `serial` | SERIAL0..6 的协议与波特率 |
| `stream-rates` | SR0/SR1 各类消息频率 |
| `logging` | LOG_BACKEND_TYPE / LOG_BITMASK / 缓冲 |
| `ekf` | EK3 的 20 个关键项（87 个里挑的） |
| `fence` | FENCE_* + 按位 requires |

### 顺带

- `CondDef` 加了 `bit` / `bitIs`（按位判断），`requires` 终于有了真实场景
- `ItemDef` 加了 `bits`（覆盖 pdef 的位标签）与 `notes`（面板级说明）

---

## 20. 明确**没有**验证的（第 20–30 轮新增）

| 项 | 状态 |
|---|---|
| 多边形围栏 | **SITL 拒绝 FENCE_POINT**，`Invalid FENCE_TOTAL`，判据未知（需 ArduPilot 源码） |
| 遥控通道有数据时的渲染 | 只验证过空状态（SITL 无 RC） |
| 校准完整回路 | 只验证了触发命令（会改变 SITL 传感器状态） |
| 相机/云台动作 | 命令发了但飞控不回执（SITL 无硬件） |
| 位标签与固件是否一致 | 用面板 `bits` 覆盖了，但**没有一份匹配 4.x 的 pdef 做交叉验证** |
---

## 21. 「安全设置」预设端到端走查（2026-12-07）

预设不只是布局，它是**一个使用场景**。所以验证不能停在"能渲染"，
要看这一屏是否真的能支撑那个场景。

### 场景
起飞前逐项核对。四块缺一项就不该起飞：
围栏 / 失效保护 / 飞行模式 / 健康度。

### 实测（CDP 真实切换预设）

```
layoutName: "safety"      20 项 · 9 组
absent: 0                 没有"该固件无此参数"
loading: 0                全部加载完成
```

### 逐列内容（真实 SITL 值）

| 列 | 内容 |
|---|---|
| 围栏 | FENCE_ENABLE=开 / TYPE 勾了 4 位（标注"位定义来自面板（非 pdef）"）/ ACTION=1 RTL or Land / RADIUS=150 / MARGIN=2 / ALT_MAX=100 / ALT_MIN=-10 |
| 失效保护 | FS_THR_ENABLE=1 / FS_THR_VALUE=1000 / FS_GCS_ENABLE=0 / FS_OPTIONS 位掩码 6 项 / FS_CRASH_CHECK=1 |
| 飞行模式 | FLTMODE1=7 Circle … FLTMODE6 / FLTMODE_CH=5 |
| 状态总览 | 链路 0.75s·100% / GPS RTK fixed·10 颗·1.2m / EKF / 振动 / 环境 |

### 走查发现的一件事

这四列**确实是起飞前会看的**：围栏范围对不对、失效保护开没开、模式对不、GPS 够不够。
没有一列是多余的，也没有缺一列。

### 探针的一个错误（不是产品问题）

第一版走查用 `s.value = '安全设置'`（**名称**），而 `<option value>` 是 **id**（`safety`）。
于是 `presetById('安全设置')` 返回 undefined，`applyPreset` 直接 return——
界面停在原预设，截图拍到的还是飞行布局。

> 这就是"切换看起来成功（change 事件确实触发了）但布局没变"。
> 只有把 `layoutName` 也一起断言才不会漏——**验证要断言结果，不能只断言动作**。
### 七套预设全量走查（补充）

| 预设 | item 数 | 分组 | 说明 |
|---|---|---|---|
| 飞行 | 0 | 0 | **正常**：5 个都是原生面板（地图/HUD/状态/动作/曲线），没有 DSL 面板 |
| 调试分析 | 14 | 3 | |
| 传感器调校 | 36 | 8 | |
| 规划 | 14 | 5 | |
| 日志分析 | 14 | 2 | |
| 参数调校 | 39 | 12 | 项最多（PID + EKF + 调参 + 串口） |
| 安全设置 | 20 | 9 | |

全部：`name` 与切换的 id 一致 / `errs` 0 / `loading` 0。

> `flight` 的 0 项要特别说明——**没有 DSL 面板不等于空布局**。
> 这个数字来自 `.item`（DSL 渲染的行），原生面板不产生它。
> 第一眼看到 0 会以为布局掉了，实际要用截图或 `[data-panel-type]` 计数确认。
---

## 22. 阶段评估：对照目标逐条（2026-12-07）

目标是「把 rgcs 从 PLAN 五阶段推进到**功能完全体**，面板丰富度与可用性达到 MP 水平（不含固件刷写/bootloader）」。
这里按目标的五个工作分区逐条对照，**结论写在最后**。

### A. 飞行操作 —— ✅ 完成

| 要求 | 实现 | 证据 |
|---|---|---|
| 动作面板（Arm/模式/起降/返航） | `ActionsPanel` | **完整闭环实测**：UI 点击 → ACK 9/25/26 ms → 飞机离地 10.00 m → 降落 armed 归 0（§14） |
| 飞行模式配置 | `def-flight-modes` | FLTMODE1..6 + CH 读到真实值（§21） |
| 状态总览（电池/GPS/EKF 健康度） | `StatusPanel` | 七组；链路 0.75s/100%、GPS RTK fixed·10 颗·1.2m（§21） |

### B. 传感器与调校 —— ✅ 完成（部分需硬件）

| 要求 | 实现 | 证据 / 限制 |
|---|---|---|
| 振动/IMU 分析 | 曲线面板 + VIBE 字段 | 能画；**振动值 SITL 恒为 0**，未验真实振动 |
| 校准（状态+触发） | `CalibPanel` | 状态判定正确；**触发会改变 SITL 传感器状态，未执行** |
| 遥控通道 | `RcPanel` | 空状态提示正确；**SITL 无 RC，数据渲染未验** |
| 电机测试 | `ActuatorsPanel`（已与舵机测试合并） | 强制勾选「桨已拆除」；DO_MOTOR_TEST 曾实测被接受 834ms；**电机未真的转** |
| 空速计 | `CalibPanel` 的「空速计」项（内嵌 `defs/airspeed.json`） | 面板正常；**Copter 默认无 ARSPD_*** （已加 note 说明）。原 `def-airspeed` 面板已并入传感器校准 |

### C. 调试 —— ✅ 完成

| 要求 | 实现 | 证据 |
|---|---|---|
| MAVLink 检查器（频率表/丢包） | `RawPanel` 双视图 | ATTITUDE 31.9 / VFR_HUD 7.5 / GPS_RAW_INT 3.2 Hz（实测） |
| PID 调参可视化 | `PidPanel` | **拖动往返已验证**：0.2 → 0.305，飞控重启后仍在（§16） |
| 参数树视图 | `ParamsPanel` 两级树 | 156 组 → 展开 80 子模块 → 点 OSD_PARAM 精确到 180 行（§C3） |
| 故障保护 | `def-failsafe` | FS_THR/FS_GCS/FS_OPTIONS 读到真实值（§21） |
| 日志统计 | `LogPanel` | 45 MB / 119 万条：解析 463 ms |

### D. 规划与载荷 —— 🟡 **部分完成**

| 要求 | 实现 | 状态 |
|---|---|---|
| 围栏·**圆** | `FencePanel` + 地图红圈 + 按位 requires | ✅ 参数生效、地图可画（§18、§19） |
| 围栏·**多边形** | 状态机 + 探针已完成 | 🔴 **SITL 拒绝 `Invalid FENCE_TOTAL`**，判据未知（需 ArduPilot 源码） |
| 相机/云台 | `CameraPanel` + 两条命令白名单 | 🟡 校验生效；**命令不回执**（SITL 无硬件） |
| 航点管理增强 | `MapPanel` 列表 + 参数卡片 + 拖拽 | ✅ 动作-坐标规则、纬度/经度/高度/动作/坐标系/p1-p4 |

### E. 系统 —— ✅ 完成

| 要求 | 实现 | 证据 |
|---|---|---|
| 预设覆盖新面板 | **7 套** | **全量走查通过**（§21 补充） |
| 面板 DSL 扩充 | **17 份定义** | 4691 个参数元数据，枚举/位掩码齐全 |
| 面板栏分组 | 6 个功能区分组 | optgroup 渲染 |

### 数量对比（对标 MP）

| 维度 | rgcs | Mission Planner | 评价 |
|---|---|---|---|
| 面板数 | **32** | 20+ 页 | 相当 |
| 参数元数据 | **4691**（Copter 段） | 同源 | 相同 |
| 预设/布局 | **7 套** | 无（MP 固定布局） | 超出 |
| 参数分级 | Ctrl+F 五态提示 | Ctrl+F | 相当，提示更清晰 |
| 校验 | 按位 `requires` + 服务端白名单 | 无统一校验 | **超出** |

### 结论

**A / B / C / E 四个分区完成并验证；D 分区的圆围栏完成，多边形围栏被 SITL 拒绝。**

目标里的「功能完全体」与「MP 水平」在 **A/B/C/E 达标**，D 有一项明确未完成。

按纪律，**不标记为完成**。剩余缺口：

1. **多边形围栏** —— 需要 ArduPilot 源码定位 `GCS_MAVLINK::handle_fence_point` 的判据
2. **四类硬件相关验证** —— 遥控数据渲染、校准回路、电机转动、相机云台动作
3. **位标签准确性** —— 用面板 `bits` 覆盖了，但没有匹配 4.x 的 pdef 做交叉验证

> 这三项都**不是靠写代码能解决的**（需要源码/硬件/外部数据）。
> 把它们留在桌面上的价值大于假装做完——这也是这个项目从第一天起的纪律。
---

## 23. 长时间稳定性：24 轮预设切换（2026-12-07）

**为什么测这个**：面板块的 `onMount` / `onDestroy` 里各有定时器与订阅，
切换预设会反复挂载卸载。如果哪一处忘了清理，跑一会儿就会累积。

### 方法

循环切换 8 套预设 × 3 轮（每套停留 4 秒），同时采样：
- `gcsd` 进程的 WorkingSet 与 HandleCount
- 浏览器的 `performance.memory.usedJSHeapSize` 与 DOM 节点数

### 两轮的进程指标

| 阶段 | gcsd 内存 | 句柄 |
|---|---|---|
| 第一轮开始前 | 16.8 MB | 102 |
| 第一轮结束后 | 19.0 MB | 105 |
| 第二轮开始前 | 19.0 MB | 105 |
| **第二轮结束后** | **18.9 MB** | **105** |

**第二轮句柄零增长、内存还降了 0.1 MB。**
第一轮那 +3 是首次连接的一次性开销（WebSocket + 日志文件句柄），不是每轮泄漏。

### DOM 节点数（切换回同一预设时应当一致）

| 预设 | 第一次 | 第二次 |
|---|---|---|
| flight | 333 | 333 |
| debug | 1465 | 1465 |
| sensors | 717 | 717 |
| tuning | 1664 | — |

**完全一致**，说明面板卸载时 DOM 清干净了。

### JS heap 波动范围

7 – 27 MB，**没有单调增长**。最大的是 `debug`（1465 个 DOM 节点）与 `tuning`（1664 个）。

### 结论

24 轮切换无泄漏：句柄稳定、内存稳定、DOM 数可复现。

> 没测的部分：这是 96 秒的测试，不是 8 小时。长时间（日志写满、参数反复写）的
> 累积效应**没有覆盖**。真要说"不会泄漏"需要几小时的观察。
---

## 24. 收尾验收走查（2026-12-07，第 50 轮）

把仓库里所有的自检脚本跑了一遍，确认它们仍然全部通过。

### 静态检查（不连飞控）

| 脚本 | 结果 |
|---|---|
| `check-raw-contract.mjs` | **PASS 4/4**（raw.dropped.window_s === 1、GLOBAL_POSITION_INT.alt 是毫米） |
| `check-tiles.mjs` | **ALL PASS 15/15**（含必应 quadkey 官方示例表） |
| `check-dsl-types.mjs` | **OK**（+1 连续量提示 +4 机型不适用提示） |
| `probe-check.mjs` | **ALL PASS 5/5**（探针自检，含 foxglove-probe） |

### 浸泡测试（`soak.mjs 120 3`）

3 个客户端同时连接 120 秒：

```
#0  20.0 fps  1.1 KB/s  帧号 4494..6895  缺口 2
#1  20.0 fps  1.1 KB/s  帧号 4496..6895  缺口 0
#2  20.0 fps  1.1 KB/s  帧号 4495..6895  缺口 1
RESULT: PASS
```

| 指标 | 开始 | 结束 | 增量 |
|---|---|---|---|
| gcsd 内存 | 18.9 MB | 19.1 MB | **+0.2 MB** |
| 句柄 | 105 | 106 | **+1** |

**三个客户端都是 20.0 fps，两分钟里没有下降。** 缺口 0–2 帧是正常的握手期。

### 加上前一轮的 24 次预设切换

两项合计：
- 24 次面板挂载/卸载 → 句柄零增长、DOM 数可复现
- 120 秒 × 3 客户端并发推送 → 帧率稳定、内存 +0.2 MB

### 仍然没覆盖的

- **几小时**级别的累积（日志写满、参数反复写、日志文件轮转）
- 真实网络的丢包重连（本机 TCP 不会丢包）
- 真机的串口抖动

> 这三项都需要外部条件，不写"已验证"。
### 600 秒浸泡（补充，同日）

上一条测的是 120 秒。把时间拉到 **10 分钟**再测一次，并在过程中每分钟采样。

```
time_s,memMB,handles
60,19.7,109
120,19.7,109
180,19.7,109
240,19.7,109
300,19.7,109
360,19.7,109
420,19.7,109
480,19.7,109
540,19.7,109
```

**九次采样完全一致**：内存 19.7 MB 一分不差，句柄 109 一个不加。

结果：

```
时长 600.0 s，客户端 3 个
#0  20.0 fps  1.1 KB/s  帧号 9399..21401  缺口 2
#1  20.0 fps  1.1 KB/s  帧号 9401..21401  缺口 0
#2  20.0 fps  1.1 KB/s  帧号 9400..21401  缺口 1
RESULT: PASS
```

600 秒里推了 **12002 帧**，三个客户端都是 **20.0 fps**，缺口 0–2（握手期的一次性丢帧）。

### 这条证据的强度

不是"跑完没崩"，而是**九次采样的数字完全相同**。
任何持续增长的泄漏——哪怕每秒 1 KB——在 600 秒里都会显形（600 KB ≈ 0.6 MB，能看出来）。

> 仍然不是"几小时"。但 10 分钟恒定比 2 分钟"看着没涨"强得多：
> 采样的分辨率从"两次读数"变成"十次读数的一条水平线"。
---

## 25. 参数连续写入：500 条串行 + 并发约束（2026-12-07）

### 串行写入

```
发起 500 条，收到 500 条终态
done=500  failed=0  busy/拒绝=0
总耗时 9444 ms（19 ms/条）
```

**500 条全部成功，19 ms/条，线性、无累积延迟。**
这个数字直接对应「恢复 1300 条备份约 30 秒」的实际体验。

### 并发为什么不行（这轮查清的）

我原本以为后端有个**容量 4 的队列**。查代码发现更严格：

```rust
// crates/gcsd/src/param_write.rs
let busy_with = g.as_ref().map(|p| p.name.clone());
if let Some(prev) = busy_with {
    // 拒绝："上一条写入（{prev}）还没回执"
}
```

`inner` 是 `Option<Pending>` —— **同时只允许一条在途**。不是容量 4，是 1。

原因（PITFALLS A9 / proto/params.md §6）：`PARAM_VALUE` **没有请求序号**，
飞控回的确认分不清是哪一条的。所以**任何并发都会串号**——不只是同名参数。

### 实测（窗口 3）

```
发起 300 条，收到 300 条终态
done=3  failed=297
RESULT: PASS（正确拒绝，符合设计约束）
```

`done=3` 正好等于窗口大小——第一批 3 条里的第 1 条进去了，其余被拒。

### 顺带修了两个测试脚本的问题

1. `bulk-write-test.mjs` 用同一个参数名测窗口 3，报 `RESULT: FAIL`。
   但那实际上是**正确拒绝**，不是失败。已在脚本里说明并在窗口 >1 时改判。
2. 我一开始想"用不同参数名就能测流水线"——**这个想法是错的**，
   因为串号与参数名无关，是协议层的限制。

> 这条值得单独记：**"队列容量"这个词让我以为可以排队，
> 实际是"一次一个"**。差一个字，结论完全相反。
---

## 26. 契约文档里的「数字声称」逐条核对（2026-12-07）

起因：上一轮发现 `bulk-write-test.mjs` 的注释写着「后端队列容量只有 4」，
而实现是 `Option<Pending>`（**一次一条**）。一个写错的注释让我多绕了一整轮。

于是把所有契约文档里带**具体数字**的声称逐条对着代码核了一遍。

| 声称 | 位置 | 实现 | 结论 |
|---|---|---|---|
| 「写入是串行的，上一条没回执时新请求立刻被拒」 | `proto/params.md:28` | `Option<Pending>`，`Some` 时直接 ack_failed | ✅ 准确 |
| 「`max_hz` 默认 10，上限 50」 | `proto/raw.md:24` | `.unwrap_or(10).clamp(1, 50)` | ✅ 准确 |
| 「3 秒无应答重发，最多 3 次」 | `proto/mission.md:61` | `MAX_RETRIES = 3` + `mission_idle.elapsed() > Duration::from_secs(3)` | ✅ 准确 |

**三处都对。** 错的只有那个脚本注释。

### 顺带补充了 PITFALLS A9

A9 原本只描述「3 条**同名**参数并发会串号」，读起来像是「不同名就可以并发」。
补充了实现层的实际约束：

```rust
let busy_with = g.as_ref().map(|p| p.name.clone());
if let Some(prev) = busy_with { /* 拒绝 */ }   // inner: Option<Pending>
```

并记下我为此绕的一轮（"用不同参数名测流水线" → 实测 `done=3 failed=297` 证伪）。

### 一条方法论

**文档里没有对着代码核过的数字，都只是待验证的声称。**

这条不只适用于这里：`ACCEPTANCE.md` 里每条结论都配了复现命令，
正是因为「读起来对」和「跑起来对」是两件事。
---

## 27. 帧类型与错误码：文档 vs 代码（2026-12-07）

`scripts/check-proto-types.mjs` 双向比对 `proto/*.md` 与 `crates/`：

### 第一轮：帧类型

| 方向 | 数量 | 具体 |
|---|---|---|
| 文档有、代码没有 | 1 | **`raw.error`**（幽灵帧，见下） |
| 代码有、文档没有 | 4 | `link.connect` / `link.switching` / `command.queued` / `raw.unsubscribed` / `log.closed` |

### 第二轮：错误码

| 方向 | 数量 | 具体 |
|---|---|---|
| 文档有、代码没有 | 1 | **`bad_frame`**（实际是 `auth_failed`） |

### 两个真问题

**① `raw.error` 是不存在的帧**

`raw.md` 写着 `{ "type": "raw.error", "code": "bad_request", "message": "max_hz 超过 50" }`，
但 `crates/` 里 grep 零匹配。而且 `max_hz` 越界的实际行为是 `unwrap_or(10).clamp(1, 50)` ——
**静默 clamp，根本不报错**。文档同时描述了一个不存在的帧和一个不存在的错误行为。

**② `error` 帧的 code 写错了**

`frames.md` 写的是 `code: "bad_frame"`，但代码里只用 `auth_failed`。
`bad_frame` 是早期设计稿的名字，实现时改了没同步。

### 脚本自己错了三次（同上一轮同一个毛病）

1. 正则要求 `xxx.yyy` 带点号 → `hello`/`status`/`ping`/`pong` 全判成缺失（8 处假错误）
2. 只认代码块里的 `{ "type": "x" }` → 表格里反引号包裹的帧名不算（4 处假错误）
3. 把 `number`（JSON Schema 类型）/ `frames.md`（文件名）/ `mavlink_version`（字段名）当成帧

### 现状

```
文档里声称的帧类型：51 种      文档里引用的错误码：5 个
OK: 每个都有对应字符串          OK: 每个都有对应字符串
```

已接进门禁第 9 项（`check-proto-types`）。

> 2026-12-08 复核：这一项当时是**红的**（`bad_endpoint` 文档有、代码没有），
> 而没人跑它。修法不是改文档，是补实现——端点语法错误原来只写进 `link.status.error`，
> 用户点「连接」当场没有任何反馈。见 `docs/PROGRESS.md` 的「门禁复核」一节。

> 这两轮（数字 + 帧名 + 错误码）**没有写一行功能代码**，修的是"文档说了但代码没有"的地方。
> 这类问题的危害不是报错，而是**让后面按文档写代码的人做错决策**——
> 比如前端按 `raw.error` 写了个错误处理分支，那个分支永远不会触发，
> 真正的失败（clamp 到 50）反而没人处理。
---

## 28. 第 57 轮全量回归（2026-12-07）

**动机**：这几十轮改了很多东西（pdef 换源、16 份 DSL 定义、8 套预设、
若干面板级修复、两个新增检查脚本）。跑一遍确认没有退化。

### 端到端回归 `regression.mjs` —— **12/12 PASS**

```
telemetry          PASS   3078 ms  遥测帧格式与频率
raw                PASS   4085 ms  Raw 通道限流与原始单位
raw-contract       PASS   5294 ms  Raw 前后端契约 4 条
params             PASS    116 ms  日志通道（顺带验 WS 可用）
param-write        PASS   6085 ms  参数写入 + 飞控回帧
dsl-write          PASS   1354 ms  DSL 四类参数真实写入
mission-download   PASS   6087 ms  任务下载
mission-roundtrip  PASS    456 ms  任务上传 -> 下载 int32 相等
command            PASS   9081 ms  命令白名单 + ACK
security           PASS    120 ms  安全边界（路径穿越/坐标越界/危险命令）
ui                 PASS  17240 ms  10 种面板类型全部能渲染
replay             PASS    493 ms  回放时间轴
```

---

## 29. 第二次 600 秒浸泡（回归之后，2026-12-07）

§24 那次是在功能开发期间测的。这一轮跑完全量回归之后**再测一次**，
确认这几十轮的改动没有引入累积。

### 采样

```
time_s,memMB,handles
60,25.8,109
120,25.8,109
180,25.8,109
240,25.8,109
300,25.8,109
360,25.8,109
420,25.8,109
480,25.8,109
540,25.8,109
600,25.4,106    <- 测试结束时客户端断开，资源释放
```

**前九次完全恒定**（25.8 MB / 109 句柄）。第十次下降是正常的收尾释放，不是泄漏。

### 结果

```
时长 600.0 s，客户端 3 个
#0  20.0 fps  帧号 39263..51265  缺口 2
#1  20.0 fps  帧号 39264..51265  缺口 1
#2  20.0 fps  帧号 39265..51265  缺口 0
RESULT: PASS
```

### 与上一次的对比

| 项 | §24（开发期间） | 本次（回归之后） |
|---|---|---|
| 稳态内存 | 19.7 MB | **25.8 MB** |
| 句柄 | 109 | 109 |
| 帧率 | 20.0 fps | 20.0 fps |
| 采样一致性 | 九次相同 | 九次相同 |

内存基数从 19.7 涨到 25.8 MB —— 因为这次 gcsd 已经跑过一整套回归（含 mission/command/param 等大量操作），
**但两次都在各自启动后立刻进入恒定状态**。
`+6.1 MB` 是回归期间分配的不释放池，不是每次操作都涨。

> 仍然不是几小时。但**两次独立测试、两种起始状态、都是九次采样恒定**，
> 这个模式的重复性比单次结果更有说服力。

---

## 30. 与 Mission Planner / QGroundControl 的资源占用对比（2026-12-08）

同一台机器（i5-12500H / 16 线程 / 31.6 GB）、同一套采样脚本、**逐个启动**（三个同时开
会互相抢 CPU/GPU，数字谁都不准）。空载：不连飞控、不载入日志、不下载瓦片。

采样方法统一：`scripts/bench-groundstations.ps1` —— 冷启动稳定 25–50 s，然后按 2 s 间隔
采样**进程树**（含 WebView 的 renderer/gpu 子进程），取工作集 / 私有字节 / 线程数 /
CPU 时间增量。CPU% 口径与任务管理器一致：`ΔCPU时间 ÷ 采样时长 ÷ 逻辑核数`。

| 场景 | 进程 | 线程 | 工作集 MB | 私有 MB | 整机 CPU% |
|---|---|---|---|---|---|
| **rgcs 端到端**（gcsd `--synth` 50 Hz + Edge 应用窗口） | 9 | 250 | **607.4** | 422.6 | **4.24** |
| rgcs 端到端（后端 `--synth` 去掉，页面无数据） | 9 | 233 | 598.1 | 403.8 | 4.21 |
| rgcs **原生壳**（Tauri 2 + WebView2，`rgcs-desktop.exe`） | 9 | 230 | 521.1 | 394.9 | 4.41 |
| **rgcs 后端本体**（只有 `gcsd`，无 UI） | 2 | 22 | **27.7** | **12.3** | **0.27** |
| Mission Planner 1.3.82（空载） | 2 | 47 | 300.8 | 248.4 | 0.35 |
| QGroundControl 5.1.5（空载） | 1 | 59 | 390.1 | 317.2 | 2.81 |
| 基线：Edge 打开空白页（同 `--app` 模式） | 8 | 228 | 760.4 | 556.6 | 0.50 |

复现：

```powershell
powershell -File scripts/bench-groundstations.ps1 -App gcs            # 端到端
powershell -File scripts/bench-groundstations.ps1 -App gcs -BackendOnly -Tag gcs-backend
powershell -File scripts/bench-groundstations.ps1 -App gcs -ExePath desktop\target\release\rgcs-desktop.exe -Tag gcs-tauri
powershell -File scripts/bench-groundstations.ps1 -App mp
powershell -File scripts/bench-groundstations.ps1 -App qgc
powershell -File scripts/bench-groundstations.ps1 -App edge           # 空白页基线
```

原始数据：`data/bench/bench-*.json`。

### 结论

1. **后端本体是三者里最省的**：27.7 MB / 0.27%，是 Mission Planner 整程序的 1/11、
   QGroundControl 的 1/14。这一栏才是 Rust 的部分，也是「把 UI 拆出去」换来的收益。
2. **端到端反而最贵**：607 MB / 4.24%。但内存大头**不是我们的代码**——Edge 空白页同样是
   760 MB，说明 600 MB 量级是 WebView 多进程模型的固定成本（browser + GPU + renderer +
   utility + crashpad）。
3. **我们自己那部分体现在 CPU**：空白页基线 0.50%，我方页面 4.21% ⇒ 页面自身约 **3.7 个
   百分点**（≈ 0.6 个核）；而且「有数据 4.24% / 无数据 4.21%」几乎相同 ⇒ 这 3.7% 不是
   数据渲染量，是**页面空闲时仍在重绘**（rAF 常驻，地图 / HUD / 曲线各自刷）。
   对比 QGroundControl 2.81%、Mission Planner 0.35%——这一项我们更贵，是明确的待优化项。
4. **换 Tauri 壳解决不了**：521 MB / 4.41%，因为 WebView2 就是 Edge 内核，进程结构与
   浏览器版一致。要在这两项上赢，只能降 idle 重绘（CPU）或换渲染栈（内存）。

### 明确没有验证的

* MP / QGC 都是**空载**数字（MP 无法在没有 UI 操作的情况下自动连飞控；本机 SITL 二进制
  缺依赖，启动即 `0xC0000135`）。**带飞控数据的三方对比没做**，不要把上表当成「开飞机时
  的占用」。
* 我方 `--synth` 是 50 Hz 合成流（ATTITUDE 50 Hz + 位置 20 Hz），比真机消息种类少
  （真机 60+ 种）。后端 0.27% 是这个负载下的数字。
* 未在 4K / 高分屏测；未区分独显与核显；地图瓦片未下载（离线状态）。

---

## 31. 日志：下载 / 打开 / 分析（三种格式，2026-12-08）

### 前置

```bash
# 日志目录里放三份真机日志（data/logs 已被 .gitignore 排除，只在本机）
#   sample.bin       ArduPlane V4.7.0-dev   3.7 MB
#   apm-copter.bin   ArduCopter V4.6.2      3.5 MB
#   apm-fw.tlog      ArduPlane V4.7.0-dev   1.2 MB
#   sample.ulg       PX4 (pyulog 上游样本)  4.0 MB
#   px4-log40.ulg    PX4 1.14 (QGC 下载)     4.5 MB
cd rgcs
cargo build --release -p gcsd
cargo run -q --release -p logparse --example analyze -- data/logs/<file>   # 单文件体检
```

### 31.1 三种格式解析（真机日志）

| 文件 | 格式 | 大小 | 解析 | 记录 | 消息种类 | 参数 | 时长 |
|---|---|---|---|---|---|---|---|
| `sample.bin` | DataFlash | 3.71 MB | 54 ms | 93,585 | 65 | 1,064 | 131.0 s |
| `apm-copter.bin` | DataFlash | 3.46 MB | 10 ms | 85,330 | 81 | 1,081 | 392.9 s |
| 82.6 MB ArduCopter | DataFlash | 82.6 MB | **274 ms** | 2,555,515 | 78 | 1,056 | 517.6 s |
| `sample.ulg` | ULog | 3.87 MB | 11 ms | 64,542 | 15 | 493 | 179.4 s |
| `px4-log40.ulg` | ULog | 4.45 MB | 16 ms | 78,146 | 101 | 1,122 | 726.0 s |
| `apm-fw.tlog` | tlog | 1.24 MB | 81 ms | 33,911 | 33 | 0（链路没传过参数） | 302.3 s |
| 34.7 MB tlog | tlog | 34.7 MB | **737 ms**（峰值 62 MB） | 478,031 | 38 | 0 | 4,314.6 s |

**ULog 与 pyulog 交叉核对**（\`cargo test -p logparse -- --nocapture\`）：
`sample.ulg` 的 `sensor_combined` 17,070 条、`vehicle_attitude` 6,461 条、参数 493 个、
第一条 `vehicle_attitude.q[0] = 0.9545906` 与 pyulog 完全一致；三个真机 .ulg 的
`resync / unknown_type / truncated` 全为 0（记录宽度含 `_padding` 算对了）。

### 31.2 机载日志下载（假飞控，可重复）

```bash
# 终端 1：假飞控（只实现 LOG_* 那几条消息，服务两份文件）
node scripts/fake-log-vehicle.mjs 5770 data/logs/sample.ulg data/logs/sample.bin
# 终端 2：地面站连上去
./target/release/gcsd --source tcp:127.0.0.1:5770 --listen 127.0.0.1:8098 --log-dir data/logs
# 终端 3：验收
node scripts/log-download-probe.mjs ws://127.0.0.1:8098/ws 0   # ULog  9/9 PASS
node scripts/log-download-probe.mjs ws://127.0.0.1:8098/ws 1   # .bin  9/9 PASS
```

实测输出（节选）：

```
[ok]   收到机载日志列表  — 2 条，complete=true
[ok]   下载完成  — remote-20261208-101102-0.ulg（9000/9000 字节，2 帧进度）
[ok]   落盘字节数与飞控报的一致  — 9000 vs 9000
[ok]   扩展名按首包魔数决定  — remote-20261208-101102-0.ulg
[ok]   下载产物出现在日志目录  — remote-20261208-101102-0.ulg（9000 字节）
[ok]   下载产物能被打开  — kind=ulog autopilot=PX4 记录=45
```

> **这条验收的边界**：验的是**协议状态机**（分片、偏移连续、重传去重、落盘命名、
> 进度帧、下完能被打开），不是真机 USB / 数传的吞吐。真机下载仍缺一次
> 「插上一架飞机点下载」的验证。

### 31.3 打开 + 分析（WS 契约，37/37 PASS）

```bash
./target/release/gcsd --synth --listen 127.0.0.1:8099 --log-dir data/logs
node scripts/log-probe.mjs ws://127.0.0.1:8099/ws   # 默认跑 5 个文件
```

每个文件都走 `log.list → log.open → log.series → log.analysis`，并断言：
格式（按魔数）、记录数、时长、参数表、曲线非空、分析有检查项、固件版本可读。

```
--- apm-fw.tlog ---
[ok]   log.open 识别格式为 tlog  — kind=tlog autopilot=ArduPilot
[note] tlog 是链路视角，参数表 0 个（取决于当时是否传过参数）
RESULT: PASS（37 条）
```

分析结果举例（`sample.bin`，ArduPlane）：

```
时长 131.04 s / 解锁 106.5 s / 最大高度 511.8 m / 最大地速 17.75 m/s / 里程 1060.89 m
模式: 0.9s FBWA -> 8.7s AUTO -> 76.9s MANUAL -> 77.8s FBWA
检查: [warn] 解析完整性（失步 12 字节 / 1 条不完整记录）、[info] 末尾截断
```

### 31.4 HTTP 导入（把任意目录的文件传进日志目录）

```bash
curl -X POST --data-binary @/tmp/flight.ulg 'http://127.0.0.1:8099/logs/import?name=flight.ulg'
# {"ok":true,"name":"flight.ulg","size":4321987}
curl -X POST --data-binary @/tmp/evil.exe 'http://127.0.0.1:8099/logs/import?name=evil.exe'
# HTTP 400（扩展名白名单 .bin/.ulg/.tlog/.mcap）
```

规则：只接受回环来源，或带对 `token` 的请求；上限 512 MB；先写 `.part` 再改名。

### 31.5 门禁

| 检查 | 结果 |
|---|---|
| `cargo test -p logparse` | 6（单元）+ 10（DataFlash）+ 16（ULog）+ 1（doc）= 33 全绿 |
| `cargo test -p gcsd` | 31 全绿（含 4 条下载状态机：未列表拒绝 / 空取消 / 分片推进+去重 / 偏移跳变对齐）|
| `cargo clippy --workspace --all-targets -- -D warnings` | 0 告警 |
| `pnpm test`（前端） | 49 全绿（新增 18 条日志解码用例）|
| `node scripts/check-proto-types.mjs` | OK：文档声称的 76 种帧，代码里都有 |
| `node scripts/check-frame-fields.mjs` | OK：含新增的 `log.analysis.data`（11 字段）/`log.remote.entries`/`log.download.progress` |

### 31.6 明确**没有**验证的

| 项 | 为什么 |
|---|---|
| 真机 USB/数传下载吞吐 | 手上没有可连的飞控；只用假飞控验了协议 |
| 与 Mission Planner 的解析结果逐字段对比 | 仍缺 **MP 的日志解析输出**（外部条件，同 §0 的其余四项）|
| `.mcap` 打开 | 列表/导入/删除都允许 `.mcap`，但 `log.open` 会明确回 `bad_format` 并说「这是回放文件，不是飞控日志」——回放走 `--source mcap:` |
| 地图上的航迹回放 | T4-004 仍是 🟡：日志驱动的航迹回放没做 |


### 31.7 曲线按视口取数（2026-12-08 追加）

| 场景 | 点数 | downsampled |
|---|---|---|
| 全览（377 s） | ≤ 1800（= 2 × 绘图区像素宽） | true |
| 框选到 18 s | **4107（原始采样）** | **false** |

回归：`node scripts/log-panel-probe.mjs` 24/24 PASS，其中两条专门钉这件事：
「放大后按视口重新取数（原始采样）」「放大后窗口里有点」。


### 31.8 左右轴与日志航迹（2026-12-08 追加）

**分轴规则**（改过一次，原实现是反的）：

| | 旧 | 现 |
|---|---|---|
| 基准 | `series[0]` 的跨度 | 所有曲线里**最大**的跨度 |
| 判定 | 比基准**大** 100 倍才进右轴 | 比基准**小** 50 倍就进右轴 |
| 无右轴数据 | 仍画 0~1 的假刻度 | 不画右轴 |
| 轴范围 | 绝对 min/max（一个 0 值就把曲线压平） | 0.5%~99.5% 分位裁剪，超范围点数在图例旁注明 |

失败案例（用户报障）：BARO 的 `Press≈96000 Pa` 与 `Alt≈400 m`，旧规则把 Alt 留在左轴，
被 96000 的刻度压成一条线 → 看起来「分了轴但什么都没画」。

**图例可点击切换左右轴**：自动分轴只有两根轴，而真机数据常有三组量级
（Press / AltAMSL / Alt）。点图例把某条曲线拎到另一根轴，标签实时显示 `(左)` / `(右)`。

**日志航迹上地图**：打开日志后自动请求 `log.track`（抽稀到 2000 点），
地图面板画橙色虚线 + 绿色起点 / 红色终点，并**自动把视野调到这条航迹**。
实测 `apm-copter.bin`：605 个有效点，抽稀 303 点，地图落到 z18。


### 31.9 日志 ↔ 地图 时间联动（2026-12-08 追加）

框选曲线 → 地图只显示那一段航迹（`log.track` 支持 `t0`/`t1`，与 `log.series` 同一套窗口语义）。

| 动作 | 结果（`apm-copter.bin`，CDP 实测） |
|---|---|
| 打开日志 | 航迹 **605 点**，`window = null`（整段） |
| 框选 7.6–34.2 s | 航迹 **133 点**，`window = {t0:494529977, t1:521147589}` |
| 鼠标停在曲线上 | `cursorUs = 503111978`，地图在该时刻的定位点画一个白圈 |

三条规则：
1. **只在看不到航迹时才挪视野**（`fit: 'auto'`）：两者模式下框选不会把你正在看的地方拽走，
   但如果当前视野里根本没有这条航迹（比如刚打开日志），会自动 fit 过去；
2. **`地图联动` 开关**在日志面板工具条，关掉后框选只影响曲线，地图保持整段；
3. 游标用**二分找最近的定位点**（不插值）："那一刻最近的定位点"比伪造位置诚实。


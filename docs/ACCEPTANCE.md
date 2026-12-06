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
| 参数搜索（5855 条） | 1.64 ms（debug）/ <1 ms（release） | 同上 |
| **前端 CPU** | 🟡 **headless 测不准**，见下 | `scripts/panel-cpu.ps1` |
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
| 本地门禁与 CI 完全对齐 | 6 项全过 | `powershell -File scripts/pre-commit.ps1` |

6 项 = cargo fmt --check / clippy -D warnings / cargo test / pnpm format:check / pnpm lint / pnpm check+build。

> 这条存在的原因：我在同一个坑里踩了三次（clippy 没带 -D warnings、clippy 失败但 commit 照执行、
> fmt 完全没跑），三次都是「本地门禁比 CI 少做一步」。能自动化的就不该靠记性。

---

## 6.7 验证体系本身

| 结论 | 数字 | 复现 |
|---|---|---|
| 提交前门禁 = CI 的 6 项 | 6/6 | `powershell -File scripts/pre-commit.ps1` |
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
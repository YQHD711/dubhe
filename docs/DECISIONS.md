# 架构决策记录（ADR）

> 每条决策只写：**背景 → 决定 → 代价**。
> 与 PLAN 原文冲突的地方，这里的决定优先，并在 REVIEW.md 有对应条目。

---

## D-001 数据面用定长二进制，控制面用 JSON

**背景**：PLAN §3.2 定 `@msgpack/msgpack`，T0-006 要求"msgpack 编码、只推变化字段"。

**决定**

* 数据帧（20–50 Hz）：定长二进制 `[magic][kind][count][seq][t] + (u16 id, f32 value)*`
* 控制帧（< 1 Hz）：JSON 文本

**理由**

1. msgpack 的 map 每帧要建 key 表，前端还要 `Map.get()` 分配对象；30 Hz × N 客户端下这是纯浪费，而且与 PITFALLS F2（不要用响应式跑高频数据）自相矛盾。
2. 定长 layout 可以让前端**只做一次 DataView 读**写进预分配 `Float32Array`，零对象分配。
3. 控制帧频率极低，JSON 的可调试性（`websocat` 直接看）价值高于 msgpack 的体积收益。

**代价**：字段 id 成为永久契约，不能像 JSON 字段那样随意重命名。已写入 `proto/frames.md` §5 的规则。

---

## D-002 逐帧版本识别，而不是会话级版本

**背景**：PITFALLS A1 要求 v1/v2 双栈。最初实现用 `read_any_message`，它只返回消息，不告诉你这帧是 v1 还是 v2。

**决定**：读侧用 `read_any_raw_message`，从 `MAVLinkMessageRaw::version()` 逐帧取版本，再 `MavMessage::parse`。发送版本跟随最近一次收到的帧版本。

**理由**：混合版本链路（例如一个 v1 数传电台 + 一个 v2 飞控）在真实队伍里存在；会话级缓存会在切换时丢包且无日志。

**代价**：每帧多一次 `parse`（原本内部也做），可忽略。

---

## D-003 目标平台只有 Windows x64 + Linux（x64 / aarch64），不做 macOS

**背景**：PLAN §2.1 列了 `aarch64-apple-darwin` / `x86_64-apple-darwin`，而 §9 又要求从 Windows 一键出全部产物、同时禁止 Docker。macOS SDK 受 Apple 许可限制，从 Windows 交叉编译不可行——这是原计划里唯一的硬矛盾。

**决定**：需求方确认 macOS 不在范围内。目标平台收敛为：

| 目标 | 构建方式 |
|---|---|
| `x86_64-pc-windows-msvc` | 本机 MSVC |
| `x86_64-unknown-linux-gnu` | `cargo-zigbuild`（不需要 Docker） |
| `aarch64-unknown-linux-gnu` | `cargo-zigbuild`，或直接在 Orin 上原生编译 |

CI 矩阵：`windows-latest` + `ubuntu-latest`，另加 `linux-arm64` 交叉编译 job。无 macOS。

**代价**：用 Mac 的同事只能用浏览器访问别人的 `gcsd`（这正是 PLAN §2.3 的架构好处，成本为零）。若以后真要 macOS，再加 CI job 即可，Rust 代码本身无需改动（`tokio`/`tokio-serial`/`axum` 都支持）。

---

## D-004 安全默认：回环 + token

**背景**：PLAN §2.3 的杀手级特性是"iPad 连 WiFi 就能用"，但阶段 2 之后前端可以写参数。

**决定**

* 默认 `--listen 127.0.0.1:8080`
* 绑定非回环地址但没给 `--token` → **进程直接退出（exit 2）**
* 有 token 时，未认证连接只收到 `auth_required`，拿不到任何数据帧

**代价**：局域网演示多一步（生成 token）。换来的是"同网段的人打不开浏览器就能改飞控"这件事不会发生。

---

## D-005 建 8 个 crate，不是 7 个

TASKS T0-001 写 7 个（漏了 `logparse`），PLAN §4 目录结构有 8 个。空 crate 编译成本近乎零，留着占位比以后插队改 workspace 便宜。

---

## D-006 合成源是测试夹具，不是 SITL

新增 `gcsd --synth`，只生成 ATTITUDE / GLOBAL_POSITION_INT / VFR_HUD / SYS_STATUS / GPS_RAW_INT / HEARTBEAT 六条消息。

**边界**：它不响应参数、不做失效保护、不接受任何命令、不模拟 bootloader。因此它**不能**用于验证任何飞控逻辑，只能验证"链路 → 聚合 → 帧 → 渲染"。这样它不违反 PLAN §1.2 的"SITL 启动管理 不做"。

**理由**：没有 SITL 的机器上，前端 Agent 否则完全无法自测（REVIEW 1.4）。同时它让 CI 里能做真正的端到端冒烟。

---

## D-007 参数表 / 任务 / 日志 crate 先空着

`params` / `mission` / `logparse` 本轮不实现（阶段 1/3/4）。它们存在只是为了 workspace 结构与 PLAN §4 一致，且以后加代码不用动 workspace。

---

## D-008 每个 crate 必须有测试进 CI

对应 PITFALLS H 里 MP 的 1:2000 测试比。当前基线：mav-core 6 个、telemetry 7 个、server 2 个、transport 4 个，另有一个跨进程端到端冒烟脚本。

---

## D-009 Foxglove 用官方 SDK，不手写协议

**背景**：`ws-spec.md` 自己开头就写 "This specification is outdated... Please migrate to the Foxglove SDK"。

**决定**：`crates/recorder` 用 `foxglove` crate 0.32.1 做底座，同时产出 MCAP 归档与 WebSocket 实时端点。
**不实现** `foxglove.websocket.v1`。

**实测代价与收益**
- 收益：一个依赖覆盖两条路线；schema/finalize/协议细节由 SDK 管
- 代价：SDK 用自家子协议 `foxglove.sdk.v1` / `foxglove.sdk.v1.1`（不是 spec 里的 `foxglove.websocket.v1`），
  且 WS 的 advertise 里 schema 为空（MCAP 里却有）——已记入 `docs/FOXGLOVE.md` 的实测修正块

## D-010 面板必须走声明式 DSL（阶段 2 前置）

**背景**：MP 的 61 个配置面板全部手写 WinForms，是它体积失控的根因（PITFALLS H）。

**决定**：见 `docs/PANEL_DSL.md`。一个面板 = 一份 JSON；前端一个渲染器、后端一个校验器。
**字段类型最初 6 种**（number/enum/bitmask/bool/string/readonly），阶段 3 因为有命令通道补了第 7 种 `action`（见 PANEL_DSL §3.1）。
**联动只支持 5 个操作符**（eq/neq/in/gt/lt），**不做表达式引擎**。

**边界**：pdef.xml 能给的（范围/步进/枚举/位掩码）自动生成；不能给的（分组、联动、动作、危险提示）
必须显式写，**不许猜**。
---

## D-011 工作台：自己做，不接 Foxglove Studio

**背景**：最初把"用上 Foxglove"理解成"把数据推给 Foxglove Studio"。**需求其实是反向的**：
地面站自身要具备 Foxglove Studio 的能力（布局化多面板 + 数据源切换 + 时间轴回放）。

**决定**
- **主线改为 `docs/STUDIO.md`**：把固定页面改造成可组合的面板工作台
- **不引入 Electron**：浏览器 + iPad 直连已是更强的形态（PLAN §2.3）
- `docs/FOXGLOVE.md` 降级为"MCAP 归档格式与对外互通"的参考，**不再是主线**
- 已实现的 `crates/recorder`（MCAP 写）保留——它是回放闭环的一半

**关键架构选择：回放放在后端**
`gcsd --source mcap:x.mcap` 让后端按 `log_time` 回放，**前端一行不改**，因为帧格式与 live 完全相同。
这样 `--record` 与 `--source mcap:` 形成"录 → 回放"闭环，正是 Foxglove 的核心工作流。

---

## D-012 依赖漏洞审计结果（2026-12-06）

**前端**（`pnpm audit --registry=https://registry.npmjs.org`）：

```
4 vulnerabilities found
Severity: 4 moderate
Package: glob <=14.0.5
Advisory: GHSA-c6wh-w8c3-cv3g（路径含花括号时 ignore 模式被静默绕过）
Paths: eslint > file-entry-cache > flat-cache > rimraf > glob
```

**判断：暂不处理，理由如下**（不是"没看见"）：

1. **只在开发期**：这条链全在 `devDependencies`，`web/dist` 产物里不含 glob。
2. **触发条件不成立**：要利用它需要把带 `{}` 的路径作为 `ignore` 的 `root`/`cwd`；
   我们的 eslint 配置和 scripts 里没有这种用法。
3. **修法受上游限制**：glob 由 `rimraf@5.0.5` 间接引入，直接 override 到 14.x 有 API 断裂风险
   （rimraf 5 用 glob 10 的 API）。实测在本项目里给 `package.json` 加
   `pnpm.overrides.glob = ">=14.0.6"` **没有生效**（`pnpm install --force` 后 `pnpm why glob`
   仍是 10.5.0）——为了一个不成立的触发条件去动锁文件不划算。

**后端**：`cargo audit` 未安装，本轮未跑。下次有余力时应补上并记录结果。

> 记这条的目的是：审计做过、结论是什么、为什么不做修复。
> "扫出漏洞但不看" 和 "扫出漏洞后判断不影响" 是两件事，后者需要写清楚。

---

## D-013 原生 App：Tauri 2 外壳 + 复用同一套前后端（2026-12-06）

**需求**：原生 app 也要有，不止网页端。

### 选型对比

| 方案 | 复用现有资产 | 体积 | 移动端 | 风险 |
|---|---|---|---|---|
| **Tauri 2** | **后端(Rust) 100% + 前端(web) 100%** | 3–10 MB | Win/Linux/macOS/Android/iOS | WebView 差异 |
| Electron | 前端 100%，后端要另起进程 | 80–150 MB | 桌面为主 | 体积、内存 |
| Flutter / Qt 重写 | **0%** | 小 | 全平台 | 重写全部 UI 与渲染 |

**选 Tauri 2**，理由不是"体积小"，而是**它让"网页端"和"原生 app"共享同一份后端与同一份 UI 代码**：
我们已经有 7 个渲染器（HUD/地图/曲线/3D/Raw/参数/面板 DSL），重写一遍等于把 26 轮的工作丢弃。

### 关键设计

1. **单进程两种形态**：
   - 网页形态：`gcsd` 独立进程 + 浏览器访问
   - 原生形态：Tauri 壳内 **spawn 一个 gcsd 子进程**，绑定 `127.0.0.1:0`（随机端口），
     然后把 WebView 指向它。
   - 为什么 spawn 而不是把 gcsd 编成库：gcsd 的生命周期本来就该独立于 UI
     （窗口关掉、重开、崩溃都不该中断链路录制）。子进程还自带隔离。
2. **端口由子进程上报**：启动时 stdout 打印 `listening on 127.0.0.1:PORT`，壳解析后导航。
   避免端口冲突，也避免"写死 8080 打不开"。
3. **退出即收尾**：窗口关闭时给子进程发 CTRL_BREAK / 等待优雅退出，保证 MCAP/tlog 落盘
   （已有 CTRL_BREAK-safe 的录制关闭逻辑）。
4. **安全**：壳永远只连 `127.0.0.1`，不开放局域网——与网页形态的默认一致（`D-004`）。

### 分期

- **N1**：Tauri 骨架 + spawn gcsd + 加载 web/dist（能跑起来，Windows 出 exe）
- **N2**：打包（Windows msi / Linux AppImage）、图标、窗口状态记忆
- **N3**：移动端（Android 优先，iPad 场景）
- **N4**：桌面特有的东西（原生文件对话框打开日志、托盘、开机自启）

本轮做 **N1**，验收标准是：`cargo tauri build` 出可执行文件，启动后能看到界面并连上 gcsd。
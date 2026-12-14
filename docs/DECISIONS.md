# 架构决策记录（ADR）

> 每条决策只写：**背景 → 决定 → 代价**。
> 与 PLAN 原文冲突的地方，这里的决定优先，并在 REVIEW.md 有对应条目。

---

## D-001 数据面用定长二进制，控制面用 JSON

**背景**：PLAN §3.2 定 `@msgpack/msgpack`，T0-006 要求"msgpack 编码、只推变化字段"。

**决定**

- 数据帧（20–50 Hz）：定长二进制 `[magic][kind][count][seq][t] + (u16 id, f32 value)*`
- 控制帧（< 1 Hz）：JSON 文本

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

| 目标                        | 构建方式                                   |
| --------------------------- | ------------------------------------------ |
| `x86_64-pc-windows-msvc`    | 本机 MSVC                                  |
| `x86_64-unknown-linux-gnu`  | `cargo-zigbuild`（不需要 Docker）          |
| `aarch64-unknown-linux-gnu` | `cargo-zigbuild`，或直接在 Orin 上原生编译 |

CI 矩阵：`windows-latest` + `ubuntu-latest`，另加 `linux-arm64` 交叉编译 job。无 macOS。

**代价**：用 Mac 的同事只能用浏览器访问别人的 `gcsd`（这正是 PLAN §2.3 的架构好处，成本为零）。若以后真要 macOS，再加 CI job 即可，Rust 代码本身无需改动（`tokio`/`tokio-serial`/`axum` 都支持）。

---

## D-004 安全默认：回环 + token

**背景**：PLAN §2.3 的杀手级特性是"iPad 连 WiFi 就能用"，但阶段 2 之后前端可以写参数。

**决定**

- 默认 `--listen 127.0.0.1:8080`
- 绑定非回环地址但没给 `--token` → **进程直接退出（exit 2）**
- 有 token 时，未认证连接只收到 `auth_required`，拿不到任何数据帧

**代价**：局域网演示多一步（生成 token）。换来的是"同网段的人打不开浏览器就能改飞控"这件事不会发生。

---

## D-005 建 8 个 crate，不是 7 个

TASKS T0-001 写 7 个（漏了 `logparse`），PLAN §4 目录结构有 8 个。空 crate 编译成本近乎零，留着占位比以后插队改 workspace 便宜。

---

## D-006 合成源是测试夹具，不是 SITL（已于 2026-12-14 撤销）

> **本决定已被 D-016 取代**：`gcsd --synth` 与前端 `?mock=1` 已删除。
> 保留原文是为了留住「当时为什么这么定」的上下文，不要再照它去做。

新增 `gcsd --synth`，只生成 ATTITUDE / GLOBAL_POSITION_INT / VFR_HUD / SYS_STATUS / GPS_RAW_INT / HEARTBEAT 六条消息。

**边界**：它不响应参数、不做失效保护、不接受任何命令、不模拟 bootloader。因此它**不能**用于验证任何飞控逻辑，只能验证"链路 → 聚合 → 帧 → 渲染"。这样它不违反 PLAN §1.2 的"SITL 启动管理 不做"。

**理由**：没有 SITL 的机器上，前端 Agent 否则完全无法自测（REVIEW 1.4）。同时它让 CI 里能做真正的端到端冒烟。

**撤销理由（2026-12-14）**：假数据跑通的探针只能证明「界面在假数据下不崩」，证明不了
「在真飞控语义下是对的」——而后者才是探针存在的意义。更糟的是它让「不需要 SITL」
成了默认路径，真实链路上的问题长期没被发现。改为：需要遥测的探针由脚本自己拉 SITL
（`scripts/lib/sitl.mjs`），找不到 SITL 时**显式 SKIP**（退出码 3），不假绿也不假红。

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

| 方案              | 复用现有资产                         | 体积      | 移动端                      | 风险               |
| ----------------- | ------------------------------------ | --------- | --------------------------- | ------------------ |
| **Tauri 2**       | **后端(Rust) 100% + 前端(web) 100%** | 3–10 MB   | Win/Linux/macOS/Android/iOS | WebView 差异       |
| Electron          | 前端 100%，后端要另起进程            | 80–150 MB | 桌面为主                    | 体积、内存         |
| Flutter / Qt 重写 | **0%**                               | 小        | 全平台                      | 重写全部 UI 与渲染 |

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
---

## D-014 固件刷写：从「硬边界」变成能力（2026-12）

**背景**：README 与 HANDOFF 都把「固件刷写 / bootloader」写成**明确不做**，
理由是「明确不做比半做更好」。这条判断在开发机上成立，在现场不成立：
装机/换固件的时候，手边通常只有这台连着飞控的地面站。

**决定**：做，但把边界写进代码（`crates/firmware/src/lib.rs` 的头注释）：

| 做                                                               | 不做                             |
| ---------------------------------------------------------------- | -------------------------------- |
| `.apj` / `.px4` / 裸 `.bin`                                      | 厂家私有 DFU 工具链              |
| 经典 bootloader 协议（`AP_Bootloader` 与 `PX4-Bootloader` 共用） | SWD / JTAG                       |
| 直连串口（USB CDC / UART）                                       | libusb 的 STM32 DFU              |
| 型号校验 → 擦 → 写 → CRC → 重启，可取消                          | 「恢复出厂」这类无回滚路径的操作 |

**协议来源**（不是猜的，逐条对过上游）：

- `ArduPilot/Tools/AP_Bootloader/bl_protocol.cpp` —— 帧格式、状态码、`PROG_MULTI_MAX=64`
- `ArduPilot/Tools/scripts/uploader.py` —— 主机侧顺序、APJ 解析、CRC 补 `0xFF` 语义
- `PX4/PX4-Autopilot/platforms/nuttx/src/bootloader/common/bl.c` —— 同一套协议

**关键取舍**

1. **擦除前必须校验 board_id**。`CHIP_ERASE` 是整片擦：先擦后校验 = 送用户一块砖。
   所以顺序被写死在 `service.rs` 的 `flash_inner`，并有单测钉住（`board_mismatch_rejected_without_force`）。
2. **刷写必须独占串口**。链路是 `serial:` 时先 `disconnect_link()` 并轮询到 `idle`，
   否则 Windows 给 `Access denied`、Linux 给 `EBUSY`。这是 server 层的编排，不是 firmware crate 的事。
3. **下载器自己写，而且默认不分片**。实测（国内家宽，同一 1.36 MB `.apj`）：
   单连接 10.5–11.4 s（117–127 KB/s）；8×256 KB 分片 9.9 s–38.0 s（波动极大，最差慢 3.3×）。
   原因是 8 个分片 = 8 次 TCP+TLS 握手，在慢链路上每次 3–8 s，
   而固件基本 ≤ 2 MB，省下的带宽盖不过握手。所以默认 `chunk=4 MB`（小文件天然单连接），
   分片留给 manifest 这类大件；镜像竞速只在用户配了镜像时才做。
   这条结论可复现：`cargo run -p firmware --example fetch_probe -- <url> --conc 8 --chunk-kb 256`。
4. **索引流式解析**。官方 `manifest.json.gz` 压缩 2.14 MB、**解压 92.2 MB / 37919 条**。
   先建 `serde_json::Value` 再挑字段的峰值内存是流式的 4–6 倍（Orin / 手机上会 OOM），
   所以 `Manifest` 用自定义 `Deserialize` 直接流式读需要的 15 列。

**代价**

- 多了一个 crate（`firmware`）与一个前端面板，`server` 多 6 个 REST 端点。
- 「没有验证」的部分必须留在文档里：真机刷写、擦写耗时、PX4 bl_rev≥5、
  重启后 COM 号变化 —— 见 `proto/firmware.md` §6。
- `gcsd` 在刷写期间会**主动断开链路**（这是功能要求，不是 bug）。

---

## D-016 删除合成数据源，探针改走 SITL（2026-12-14）

**决定**：删除后端 `--synth`（`crates/gcsd/src/synth.rs`）与前端 `?mock=1`
（`lib/mock.ts` / `studio/mockRaw.ts` / `studio/paramsMock.ts` 及 `App.svelte` 接线）。
不留任何离线数据入口。

**理由**

1. 合成遥测不是飞控真值。在它上面跑通的探针只能证明「界面在假数据下不崩」，
   证明不了「在真飞控语义下是对的」—— 而后者才是探针存在的意义。
2. 「不需要 SITL」一旦成为默认路径，真实链路上的问题就会长期不被发现。
   执行器面板此前「四个电机画成同一个旋向」这类错误，在假数据下永远暴露不出来。

**替代方案**

- **不需要遥测**的探针（鉴权 / 坏日志 / 固件刷写）：后端照常起，链路指向一个
  必然连不上的端点（`tcp:127.0.0.1:1`）。它们验的是 HTTP/WS 契约，与飞控无关。
- **需要遥测**的探针（UI 全景 / Foxglove）：由 `scripts/lib/sitl.mjs` 自动拉一个
  专用 SITL 实例（`--instance N` 抬高端口，不撞开发者手边的实例）。
- **找不到 SITL 时显式 SKIP**，整轮退出码 **3** —— 既不是 0（通过）也不是 1（失败）。
  不假绿，也不假红。

**踩过的坑（写在这里免得再踩）**

- 判断 SITL 是否就绪**不能靠「连一下端口」**：对 SERIAL0 连接再断开，SITL 会打
  `New connection on SERIAL0` / `Closed connection on SERIAL0` 然后**整个进程退出**。
  判据改为读它的标准输出里的 `SERIAL0 on TCP port <N>`。
- SITL 的每个 TCP 端口**只接受一个客户端**，所以专用实例必须错开端口。
- `panel-cpu.ps1` 这类测 CPU 的脚本必须先确认链路在收数据：没有遥测时面板全是空态，
  测出来的数字不代表渲染成本。

## D-017 面板适配以「数据先于控件」为准，元数据缺失要能自证（2026-12-14）

**背景**：用户要求「所有面板都要检查并支持 PX4」。逐面板过一遍之后发现，
真正没适配的只剩三个 DSL 面板和相机面板；而它们的病根是同一个 ——
**把「元数据里查得到」当成「飞控上有」**：

- PX4 元数据是「该固件所有机型/板子可能有的参数」的全集（3092 条），
  真机只报自己编译进去的那份（COM14 上 1199 条）。二者相差 1893 条。
- 面板按名字查得到说明，就渲染控件；一旦没有值，用户看到的是空输入框或空下拉，
  而那句「该参数没有枚举定义」既不说明「没这个参数」，也不让他改。

**决定**：

1. **存在性判据用值，不用元数据**。参数拉取结束后（`stage === 'done'`）仍无值，
   就是这个固件没有它 —— 面板只说明、不给控件（写过去只会收到失败，或者更糟：
   看起来像「当前值是 0/关/未设置」）。
2. **枚举缺失退回数字输入**。PX4 有 740 个参数只有一句 `Values:` 后面什么都没有；
   拿不到枚举名不等于不能改，写入的本来就是编号，所以给「按编号填」的输入框。
3. **两份元数据各自容错**。ArduPilot 的 `apm.pdef.xml` 与 PX4 的
   `px4-parameters.xml` 是两套互不相干的文件，缺一份只少一份的显示；
   以前缺 pdef 会把**整个**参数通道关掉，纯 PX4 用户因此一条参数都读不到。
4. **自检代替口头约定**：启动时统计 PX4 元数据的枚举覆盖，为 0 打 WARN；
   `scripts/merge-px4-meta.mjs --check` 可随时复核。

**代价 / 边界**：

- 俯就「按编号填」意味着用户得知道编号。面板定义里的 `help` 与 `px4Note` 负责这件事，
  **不再**在代码里写死一份枚举（PX4 的 nav_state 会随固件增加，写死反而挡新值）。
- 嫁接来的枚举标签可能落后于固件（1.15 → 1.18）。所以下拉里**始终同时显示编号**
  （`4 · 悬停`），而不是只显示标签 —— 数字才是飞控认的那个东西。

## D-018 数值显示分两套口径：真值用最短往返，滑块按步进取整（2026-12-14）

**背景**：`paramsFeed.shortestF32()` 的注释里写着"一律用它"，PID 面板照做，
于是调参滑块旁边出现 `0.21426807`（用户报障）。反过来把参数列表也改成按
`increment` 取整，又会把 `ATC_RAT_PIT_D = 0.0036` 抹成 `0.004` —— 那是**另一种**错误，
注释里已经记过一次。

**决定**：两处口径**有意不同**，并在代码里互相指认：

| 场景              | 函数                  | 依据                                            |
| ----------------- | --------------------- | ----------------------------------------------- |
| 参数列表 / 编辑框 | `shortestF32`         | 值就是值，要能无损回写；四舍五入会造出假精度    |
| 带滑块的面板      | `formatStep(v, step)` | 显示精度 = 能拖出来的精度；不取整会造出假分辨率 |

`formatStep` 的小数位 = `ceil(-log10(step)) + 1`（0.01 → 3 位，0.0005 → 5 位，
步进 ≥1 或数值 ≥1000 → 整数），剥掉补出来的尾零；精确值放 `title`。

**边界**：

- 元数据没写 `increment` 时用 `(max-min)/200` 当步进 —— 足够细又不至于"抖一下改太多"。
- 区间缺失的参数（PX4 的 `MC_ROLLRATE_I` / `MC_ROLLRATE_FF` 就没写 `<range>`）
  走兜底区间，刻度前标 `≈`，tooltip 说明来源。**不许**把兜底值画得跟真区间一样。

## D-019 「未上报」与「无数据」分开，且同一物理量只认一个主源（2026-12-14）

**背景**：状态总览在无 GPS、未配电池监测的 PX4 机上显示 14 格「—」，
右上角「14 项无数据」。用户的判断是「面板没做好」，而其中正好一半是**该机没有这个通道**
（GPS、电池监测、空速计、RSSI）——把它们和「链路断了导致本应有值却没有」混成一个数，
既误导用户，也让真正的问题淹没在 14 里。

**决定**：

1. **两个等级**：`unknown`（该有却没有，可能是故障）与 `na`（本机不提供，附原因）。
   顶部徽标只数 `unknown`；`na` 单独报成「N 项本机未提供」，且不计入异常。
   `na` 必须是**一句原因**（「未配置电池监测」「一条 GPS_RAW_INT 都没收到」），不是一个「—」。
2. **整组缺失就折叠**：一组里一项都没有时，不再列七个「—」，只留一行说明为什么。
3. **同一物理量只认一个主源**：高度/速度优先 `GLOBAL_POSITION_INT`；
   从未见过它（无 GPS）才用 `ALTITUDE` / `LOCAL_POSITION_NED`。
   `local_dist` / `local_up` 例外 —— 「相对 EKF 原点多远」只有 `LOCAL_POSITION_NED` 给得出来。
4. **可用性优先于数值**：一路估计量不可用时，它的检验比显示「—」而不是 PX4 发来的 0。
5. **非有限值不进快照**（NaN/Inf 一律丢弃，字段保持「未收到」）。

**代价**：面板从 8 组 30 格涨到 10 组 46 格，需要滚动；折叠让「未知」更显眼但
也意味着「未配置」这类信息少了一次自我重复。可以接受：一屏看完的前提是**每格都可信**。

## D-020 曲线可以画任意消息字段，但字段名与时间轴只有一套（2026-12-14）

**背景**：曲线原来只能画快照里的 78 个字段。用户对比 QGC 的 Analyze Tools 后指出
「曲线的支持字段丰富程度」不够——QGC 的图里能画**任意消息的任意字段**
（`SERVO_OUTPUT_RAW.servo1_raw`、`RC_CHANNELS.chan3_raw`、ESC 转速、单体电压…），
而那些恰好是排查问题时最想看的：它们大多不在我们聚合的 78 个里。

**决定**：

1. **序列键分两类**，字符串键 `s:<field_id>` / `r:<MSG>:<field>`：
   快照字段走二进制遥测帧（已归一单位、50 Hz、零订阅成本），
   消息字段走 raw JSON 通道（原始单位、按需订阅）。两者可混在同一张图上。
2. **不扩快照**。把 78 个字段扩到"任意消息"意味着定长帧带上千个字段、
   每条消息都要聚合、每帧都在推——这是把调试需求压到飞行主链路上。
   raw 通道本来就是为这件事存在的（`proto/raw.md`）。
3. **可画字段清单来自真实收到过的字段**（`seenNames` / `lastFieldsOf`），
   不是方言定义全集：不同固件版本的同一条消息字段就不一样，按全集列会有一半选项永远没值。
4. **raw 字段不标单位、不换算**。同一个 `alt` 在毫米/厘米/米之间，
   猜一个单位标在轴上，用户会拿它做换算。`seriesUnit()` 对 raw 键返回空串。
5. **时间轴统一成本地到达时钟**（见 PITFALLS F21）。两种通道的服务器时基差 20 亿秒。
6. **显示名分两层**：快照字段有中文名（`fieldLabels.ts`，随顶栏中/EN 切换）；
   raw 字段是「消息中文名 · 字段原名」，字段名保留英文——它是方言标识符，
   译了就搜不到源码。**配置里只存键，不存名字**，否则切一次语言就把旧名字写进布局文件。

**代价**：raw 通道的流量从"只订 ATTITUDE"涨到"订用户选的几条消息"，仍在本机回环 40 KB/s 量级；
混画时 raw 曲线比快照曲线晚到 20–60 ms（串口延迟），肉眼不可辨，但**不是零**。

# 架构边界与发布验证

本文记录当前有效的模块责任、共享状态所有权和发布验证口径。它是增量开发约定，不要求为满足目录结构而拆分 crate。

## 1. 依赖方向与责任

```text
desktop / web
      │ HTTP + WebSocket（proto/*.md）
      ▼
server ─────► domain crates（mission / params / logparse / firmware / agent …）
      ▲
      │ Hub 与设备能力接口
gcsd ───────► transport / mav-core / telemetry
```

| 层 | 唯一责任 | 不应承担 |
|---|---|---|
| `mav-core`、`transport`、`telemetry` | MAVLink 帧/会话、链路 I/O、遥测聚合 | HTTP、前端布局、磁盘路径策略 |
| 领域 crate | 纯业务模型、解析、算法及设备协议 | Axum 路由、Svelte 状态、应用级目录发现 |
| `gcsd` | 组装设备链路与领域服务，持有进程生命周期，向 server 注入能力 | 解析 HTTP/WS 请求、前端协议适配 |
| `server` | HTTP/WS 接入、鉴权、协议编解码、把请求分发到注入能力 | 自行创建飞控会话、复制领域规则、拥有未受控的常驻任务 |
| `web/src/studio/*Feed*` | 前端协议解码、状态及请求生命周期 | DOM/面板布局和其他面板内部状态 |
| `studio/panels` | 显示状态、收集用户输入、调用 feed 接口 | 直接操作 WebSocket、导入其他面板内部实现 |

新增后端功能先放领域 crate；只有 HTTP/WS 接入适配放 `server`。跨域组装放 `gcsd`。若现有 crate 违反方向，优先抽出窄接口并逐步迁移，不做无目标的大规模文件搬动。

## 2. 共享状态与后台任务

| 状态/资源 | 创建者与唯一写入者 | 读取者 | 关闭/失败约定 |
|---|---|---|---|
| `Hub` 及实时 armed 镜像 | `gcsd::run` 创建；MAVLink 摄入路径更新 | server、agent bridge、设备命令适配器 | `run` 退出时停止摄入；危险动作读取实时镜像，不使用轮询 UI 快照 |
| 参数句柄 | `gcsd` 建立链路后创建；参数同步任务更新 | params WS/feed、MCP 后端 | 链路关闭或同步超时必须报告阶段/错误；缓存值标记 live/stale/meta-only |
| `LogState` | server 启动时按日志根创建；log WS handler 更新缓存 | 日志 WS handler、文件操作保护 | 解析放 `spawn_blocking`；打开日志期间禁止删除、清理、重命名 |
| 应用设置 | server 启动时加载；settings handler 更新并持久化 | video、签名、其他 server 子系统 | 锁内只做短临界区；I/O 不持有同步 mutex；失败返回错误且不报告保存成功 |
| 常驻后台任务 | 启动该领域服务的 owner | 通过 channel/API 控制 | owner 保存并监控 `JoinHandle`；关机发取消并 await；任务异常记录并更新可观察状态 |

新增 `tokio::spawn` 时必须回答：谁拥有句柄、如何取消、panic/错误如何变成可观察状态。一次性、由请求生命周期约束的任务可局部 spawn，但必须有超时或断连取消路径。禁止用 detached task 持有状态副本充当危险操作的最终判断。

## 3. 危险操作契约

`command.send`、`guided.goto`、`actuator.test` 的服务端/MCP 后端是安全边界，前端禁用按钮仅改善交互，不构成授权。

1. 请求必须经服务端鉴权与参数校验；危险调用先返回确认要求，不产生设备帧。
2. 确认 token 绑定工具与规范化参数、一次性消费且有过期时间；任何自主级别都不能跳过。
3. 对要求未解锁的操作，在签发 token 前、消费后/发帧前都读取实时 armed 状态；任一阶段已解锁都拒绝且不发帧。
4. 超时、断链、重复 token、参数变化和取消均返回明确结果；不得将“已排队/已发出”表述为飞控已执行。
5. 测试从 `crates/agent` 工具层覆盖 token 与 armed 竞态；`scripts/mcp-probe.mjs` 覆盖本地 HTTP/MCP 确认往返。涉及设备帧 ACK、断链和恢复的改动还须增加 SITL/假飞控契约探针；现有 fake backend 单测不能替代该层验证。

变更危险操作时至少检查：缺 token、错误/过期/重放 token、参数不匹配、armed 在确认期间翻转、发送超时、链路断开、相同请求重试，以及失败后状态/审计是否一致。

## 4. 前端单向边界

- 面板只 import 自己的 feed、共享类型和通用 UI；不得 import 另一个面板组件或读取另一个面板的内部变量。
- 跨面板共享行为提升到 `studio` 级 feed/store，并通过具名函数或类型化状态暴露；组件互相通知使用应用级事件/状态，不建立反向依赖。
- feed 负责 WebSocket 请求、响应解码、超时/断连和订阅释放；面板卸载时必须释放自己的订阅/监听器。
- 修改 WS 消息字段时同步更新 `proto/*.md`、Rust 协议、`web/src/lib/decode.ts`/feed 与契约检查。

## 5. 发布验证矩阵

每个发布候选在 `docs/ACCEPTANCE.md` 记录日期、提交、平台/edition、固件或模拟器版本、命令与结果。没有执行的组合标记“未测”，不能沿用旧记录声称通过。

| 检查层 | Core | Standard | Extended | Windows 桌面 | Linux x64/ARM64 | Android | SITL/假服务 | 真机 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Rust fmt / clippy / workspace tests | 必跑 | 必跑 | 必跑 | CI 主机 | CI 目标构建 | Android 构建 | — | — |
| 前端 check / lint / test / build | 必跑 | 必跑 | 必跑 | CI 主机 | CI 主机 | WebView 包装构建 | 假服务协议测试 | — |
| editions/协议契约检查 | 必跑 | 必跑 | 必跑 | — | — | — | 必跑 | — |
| 启动、连接、日志与断链恢复 | — | — | — | 至少一个目标主机 | 至少一个目标主机 | 至少一个目标设备 | 必跑 | 覆盖涉及的设备协议 |
| 刷写、ESC、guided/命令安全流程 | — | — | — | 目标桌面 | 目标平台按硬件需求 | 支持该能力时 | 假飞控/SITL 必跑 | 发布前按设备/固件版本抽验 |
| ROS 2 / 视频 / BLE 等可选外设 | — | 按 feature | 按 feature | 按支持平台 | 按支持平台 | 按支持平台 | 记录 fake bridge 版本 | 未实测需显式标注 |

CI 通过只证明 CI 执行的构建与测试，不等价于 Android 设备、真实链路或真实飞控验证。当前平台矩阵的每次实际结果应写在验收记录中；本表定义要求，不宣称所有组合已经执行。

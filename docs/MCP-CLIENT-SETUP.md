# MCP 客户端接入指南（把 rgcs-agent 挂到 Claude Code / Codex / Cursor）

> 本文是**操作指南**，把 `crates/agent` 的 MCP server 接到外部 agent。
> 工具契约在 `proto/agent.md`，设计论证在 `docs/AGENT-MCP.md`，本文不复制它们。
> 示例路径对应本机 `G:/RGCS/nextgcs`，换机器按实际位置替换；反斜杠在 JSON 里要转义，
> 所以示例统一用正斜杠（Windows 的 `agentd.exe` 接受正斜杠路径）。

## 0. 先选形态：stdio 优先，HTTP 备选

`agentd` 有两种传输形态，**先用 stdio**：

| 形态 | 启动方式 | 鉴权 | 适用 | 兼容性 |
|---|---|---|---|---|
| **stdio** | 客户端直接拉起 `agentd --stdio`，一行一条 NDJSON | 不需要（进程管道） | 本机、单人、Claude Desktop/Codex/Cursor 全支持 | ✅ 最稳，推荐 |
| HTTP | 你手动常驻 `agentd --http …`，客户端连 `POST /mcp` | 回环免 token；非回环强制 `x-gcs-token` | 跨机、远程编排器、多人共享一份日志目录 | ⚠️ 见下面说明 |

**HTTP 是极简实现，不是标准 Streamable HTTP**：实测 `POST /mcp` 用一条 JSON-RPC 换一个
JSON 回包（带 `Accept: text/event-stream` 也只回 JSON），`GET /mcp` 回 404（无 SSE 通道），
无 `id` 的通知回 `{}` 而不是标准的空响应。协议版本固定 `2024-11-05`。

这意味着：标准 Streamable HTTP 客户端发 `GET` 建 SSE 流、或对通知期待 `202` 时，可能报连接警告
甚至初始化失败。**若 HTTP 接不上，不要调客户端参数，直接换 stdio 形态**——功能完全一致。

## 1. 前置

```bash
# 1) 构建（release 更快、体积更小；也可把下文所有 agentd.exe 换成 target/debug/agentd.exe）
cd G:/RGCS/nextgcs
cargo build --release -p agent --bin agentd
#   → G:/RGCS/nextgcs/target/release/agentd.exe

# 2) 确认日志目录存在（分析工具从这里按 path 读日志）
ls data/logs/*.bin | head -3
```

`agentd` 启动参数（`--stdio` 与其它参数可任意顺序）：

| 参数 | 含义 | 默认 |
|---|---|---|
| `--stdio` | 走 stdio 形态；客户端拉起，不要手动先起服务 | — |
| `--http ADDR` | 走 HTTP 形态，监听 `ADDR` | `127.0.0.1:8090` |
| `--log DIR` | 日志目录；`analysis.log_finder` 只扫这里，不接受客户端传路径 | `data/logs` |
| `--params-from PATH` | 启动时预载一份日志的参数，供 `param.search` / `tuning.analyze` 用 | 不预载（参数为空） |
| `--token TOK` | 非回环监听**必填**；也可设环境变量 `RGCS_AGENT_TOKEN`（优先读环境变量） | 无 |
| `--cors-origin ORIGIN` | 浏览器跨源访问才需要；默认不开放任何跨源 | 无 |

> `--params-from` 是可选的：只做日志分析时不必给。给了能让「按参数问答/调参建议」类工具
> 一上来就有参数；换日志时要重启 `agentd`。

**对外（跨机）额外约束**：绑 `0.0.0.0` / 非回环 IP 而没给 token，`agentd` 会直接拒绝启动并退出；
给了 token 就**所有**请求都要带 `x-gcs-token` 头（包括回环），且客户端连接数上限 32、读超时 10 秒。
不要把 token 写进会提交的配置或 URL query——用环境变量引用（下面各客户端写法不同）。

## 2. Claude Code

配置文件：项目共享 `<项目>/.mcp.json`（可入库，不含密钥）；CLI 加法默认写到本地用户态。

### 2.1 stdio（推荐）

`.mcp.json`：

```json
{
  "mcpServers": {
    "rgcs": {
      "type": "stdio",
      "command": "G:/RGCS/nextgcs/target/release/agentd.exe",
      "args": [
        "--stdio",
        "--log", "G:/RGCS/nextgcs/data/logs",
        "--params-from", "G:/RGCS/nextgcs/data/logs/apm-copter.bin"
      ]
    }
  }
}
```

CLI 等价写法：

```bash
claude mcp add --transport stdio rgcs -- \
  G:/RGCS/nextgcs/target/release/agentd.exe \
  --stdio --log G:/RGCS/nextgcs/data/logs \
  --params-from G:/RGCS/nextgcs/data/logs/apm-copter.bin
# 项目共享：在 add 后加 --scope project；或直接编辑 .mcp.json
```

### 2.2 HTTP（远程备选）

先手动常驻服务：

```bash
cd G:/RGCS/nextgcs
# 仅本机：无需 token
target/release/agentd.exe --http 127.0.0.1:8090 --log data/logs --params-from data/logs/apm-copter.bin
# 跨机：必须给 token，并按需放开跨源
# RGCS_AGENT_TOKEN=你的长随机串 target/release/agentd.exe --http 0.0.0.0:8090 --log data/logs --token ...
```

`.mcp.json`（token 走环境变量，避免入库）：

```json
{
  "mcpServers": {
    "rgcs": {
      "type": "http",
      "url": "http://127.0.0.1:8090/mcp",
      "headers": { "x-gcs-token": "${RGCS_AGENT_TOKEN}" }
    }
  }
}
```

CLI：`claude mcp add --transport http rgcs http://127.0.0.1:8090/mcp --header "x-gcs-token: ${RGCS_AGENT_TOKEN}"`

> Claude Code 对 `ANTHROPIC_API_KEY` 一类凭证变量在远程 url/headers 里会读成空，
> 所以这里用自定义名 `RGCS_AGENT_TOKEN`。仅回环时可省略 `headers`。

### 2.3 验证

```bash
claude mcp list          # 看到 rgcs 且状态 connected
claude mcp get rgcs      # 看解析后的配置
```
会话内输入 `/mcp`，应看到 `rgcs` 及其 29 个工具（`analysis.*` 有 14 个）。

## 3. Codex CLI（CLI 与 IDE 扩展共用同一份配置）

配置文件：`~/.codex/config.toml`（全局），或受信任项目的 `.codex/config.toml`（仅该项目）。

### 3.1 stdio（推荐）

```toml
[mcp_servers.rgcs]
command = "G:/RGCS/nextgcs/target/release/agentd.exe"
args = [
  "--stdio",
  "--log", "G:/RGCS/nextgcs/data/logs",
  "--params-from", "G:/RGCS/nextgcs/data/logs/apm-copter.bin"
]
# cwd = "G:/RGCS/nextgcs"   # 若上面都用绝对路径可省；用相对路径时必须给
startup_timeout_sec = 10
tool_timeout_sec = 60
```

CLI 等价：`codex mcp add rgcs -- G:/RGCS/nextgcs/target/release/agentd.exe --stdio --log G:/RGCS/nextgcs/data/logs`

### 3.2 HTTP（远程备选）

`x-gcs-token` 不是 `Authorization: Bearer`，所以**不能**用 `bearer_token_env_var`（那会发错头），
要用 `env_http_headers` 把头名映射到环境变量名：

```toml
[mcp_servers.rgcs]
url = "http://127.0.0.1:8090/mcp"

[mcp_servers.rgcs.env_http_headers]
"x-gcs-token" = "RGCS_AGENT_TOKEN"   # 值是环境变量名，不是 token 本身
```

CLI 等价：

```bash
export RGCS_AGENT_TOKEN="你的长随机串"
codex mcp add rgcs --url http://127.0.0.1:8090/mcp --bearer-token-env-var RGCS_AGENT_TOKEN
# 上面这条只适用于 bearer 形态；本服务要 x-gcs-token，请改用上面的 TOML 写法
```

### 3.3 验证

```bash
codex mcp list           # 或 codex mcp list --json
```
TUI 内 `/mcp` 查看活动服务器与工具；首次接入默认工具需审批，可用
`default_tools_approval_mode = "auto"` 调整（仅分析类建议自动，写类保持 prompt）。

## 4. Cursor

配置文件：项目 `.cursor/mcp.json`，或全局 `~/.cursor/mcp.json`（同名时项目覆盖全局）。

### 4.1 stdio（推荐）

```json
{
  "mcpServers": {
    "rgcs": {
      "type": "stdio",
      "command": "G:/RGCS/nextgcs/target/release/agentd.exe",
      "args": [
        "--stdio",
        "--log", "G:/RGCS/nextgcs/data/logs",
        "--params-from", "G:/RGCS/nextgcs/data/logs/apm-copter.bin"
      ]
    }
  }
}
```

### 4.2 HTTP（远程备选）

```json
{
  "mcpServers": {
    "rgcs": {
      "url": "http://127.0.0.1:8090/mcp",
      "headers": { "x-gcs-token": "${env:RGCS_AGENT_TOKEN}" }
    }
  }
}
```

Cursor 的插值语法是 `${env:NAME}`（与 Claude Code 的 `${NAME}` 不同）；也支持
`${userHome}` / `${workspaceFolder}`。仅回环时可不带 `headers`。
远程 HTTP/SSE 形态**不支持** `envFile`，token 请设到系统环境变量或 shell profile。

### 4.3 验证

改完保存后重启 Cursor；`Settings → Tools & MCP` 看服务器状态，
`Output` 面板选 `MCP Logs` 看握手与工具注册日志。

## 5. 接上后怎么用

29 个工具（15 基础 + 14 分析），权威清单在 `proto/agent.md`。分析工具统一形状：

```jsonc
{
  "name": "analysis.magfit",
  "arguments": {
    "path": "data/logs/apm-copter.bin",        // 需要日志的工具必传；纯参数工具可省
    "params": { "time_start_s": 490, "time_end_s": 540, "fits": ["offsets"] }
  }
}
```

几个要点（细节见 `proto/agent.md` §2）：

* **路径**：MCP 是独立进程，没有 WS 会话的「当前日志」，需要日志的工具必须显式传 `path`
  （相对 `agentd` 的工作目录或绝对路径）。`analysis.log_finder` 相反——不接受 `path`，只扫 `--log` 目录。
* **时间窗**：`time_start_s` / `time_end_s` 只在 `proto/agent.md` §2.2 列出的 6 个工具上生效，
  工具页框选出的区间可直接填进 `params`。
* **结果边界**：分析工具全是 `read`，只产文本/图表数据，**不写飞控、不上传围栏、不下发参数**。
  参数导出、围栏定义都是文本，需要你确认后再走 RGCS 的正常流程。
* **独立进程限制**：此刻 `agentd` 用 `FileBackend`，没有实时链路——`state.snapshot` 会返回
  `link.phase: offline`，写类工具（`param.set` / `link.*` / `command.send` 等）会回「本后端不支持」。
  要读实时遥测或控真机，需等 gcsd 内嵌 Backend 后改用内嵌端点。

## 6. 排障

| 现象 | 原因 | 处理 |
|---|---|---|
| 客户端连不上 HTTP、报 SSE/GET 失败 | 极简 HTTP 没有 SSE 通道，`GET /mcp` 回 404 | 换 stdio 形态（§2.1 / §3.1 / §4.1） |
| HTTP 返回 401「缺少或错误的 x-gcs-token」 | 设了 token 但客户端没带对应头 | 核对头名必须是 `x-gcs-token`；Claude 用 `headers`，Codex 用 `env_http_headers`，Cursor 用 `headers` |
| `agentd` 启动即退出，提示非回环必须给 token | 绑了 `0.0.0.0` 却没设 token | 设 `RGCS_AGENT_TOKEN` 或给 `--token`，并让客户端带上头 |
| 工具列表里没有 `analysis.*` | 连到了 gcsd 内嵌的旧 `/mcp`，或二进制不是本次构建 | 确认连的是 `agentd`；重跑 `cargo build --release -p agent --bin agentd` |
| `analysis.*` 报 `no_log` / `parse_error` | 没传 `path` 或路径不对 | 用绝对路径；确认是 DataFlash `.bin` |
| `analysis.magfit` 报 `bad_params`（时间窗无重叠） | `time_start_s/time_end_s` 不在这份日志范围内 | 先用 `analysis.stream_stats` 或工具页时间轴确认日志起止秒 |
| 工具能列出但调用报「本后端不支持」 | `FileBackend` 不接飞控 | 预期行为；分析工具不受影响 |
| Windows 上 JSON 里的路径报错 | 反斜杠被当转义符 | 用正斜杠 `G:/RGCS/...`，或把 `\` 写成 `\\` |

## 7. 相关文件

* `proto/agent.md` —— 工具契约（参数表、错误码、审计、安全边界）
* `docs/AGENT-MCP.md` —— 方案、分级、验收状态
* `docs/mcp-client-examples/` —— 三套可直接复制的配置文件模板
* `scripts/mcp-probe.mjs` —— 逐个调用全部 29 个工具的端到端探针

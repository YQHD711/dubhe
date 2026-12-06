# 命令通道 v1（控制面）

> 阶段 3 的「控制动作」：把 `COMMAND_LONG` 包成通用能力，而不是给每个动作写一遍。
>
> 只有 Lead 能改这个文件。

---

## 1. 为什么是通用的

ArduPilot 有几百个 `MAV_CMD`，我们只关心其中一小部分（电机测试、校准、起飞/降落、
设置家、模式切换）。但**给每个动作写一条 WS 帧是把 DSL 的错再犯一次**——
所以只做一个 `command.send`，参数由前端填。

代价是：**服务端必须做白名单**。不能让人从浏览器发任意 `MAV_CMD`——
有些命令会立刻让飞机掉下来。

## 2. 客户端 → 服务端

### `command.send`
```jsonc
{ "type": "command.send", "command": 209, "param1": 1, "param2": 0, "param3": 0,
  "param4": 0, "param5": 0, "param6": 0, "param7": 0.05 }
```
- 缺省的 param 一律按 0
- 服务端**必须**在下面的白名单里查到 `command`，否则 `forbidden`

### 允许的命令（白名单）

| MAV_CMD | 名称 | 用途 |
|---|---|---|
| 209 | `DO_MOTOR_TEST` | 电机测试（拆桨后） |
| 241 | `PREFLIGHT_CALIBRATION` | 校准（罗盘/加速度计） |
| 42424 | `DO_START_MAG_CAL` | 罗盘校准（ArduPilot 扩展） |
| 246 | `PREFLIGHT_REBOOT_SHUTDOWN` | **仅允许参数 1/2/3 = 0 或 1**（关机/重启） |
| 400 | `COMPONENT_ARM_DISARM` | 解锁/上锁 |
| 179 | `DO_SET_HOME` | 设置 home |
| 176 | `DO_SET_MODE` | 切模式 |
| 300 | `MISSION_START` | 开始任务 |
| 21 | `NAV_LAND` | 降落 |
| 22 | `NAV_TAKEOFF` | 起飞 |

**不在表里的一律拒绝**，包括看起来无害的。

## 3. 服务端 → 客户端

### `command.ack"
```json
{ "type": "command.ack", "id": 3, "command": 209, "result": 0 }
```
`result` 是 `MAV_RESULT`（0 = ACCEPTED，1 = TEMPORARILY_REJECTED，2 = DENIED，
3 = UNSUPPORTED，4 = FAILED，5 = IN_PROGRESS，6 = CANCELLED）。

**`IN_PROGRESS` 是正常的**：校准类命令会先回 5，完成后再回 0。UI 必须能显示「进行中」。

### `command.error`
```json
{ "type": "command.error", "code": "forbidden|busy|timeout|not_supported", "message": "..." }
```

## 4. 规则

1. **白名单在服务端**，不在前端。前端隐藏按钮不算安全措施。
2. **必须等 `COMMAND_ACK`**：发出去不等于执行了。超时 5 秒判失败。
3. **`IN_PROGRESS` 不结束等待**：校准可能要几十秒，收到 5 继续等，收到 0/其它才收尾。
4. **一次只允许一条命令在途**（与参数写入同理），`busy` 是正常返回。
5. 回放/合成源模式下 `not_supported`。

# 面板声明式 DSL 设计（阶段 2 的硬前置，T2-P）

> 状态：**已实现**（2026-12-06）。渲染器 = `web/src/studio/panels/dsl/PanelEditor.svelte`，
> 现有 17 个面板定义在 `web/src/studio/panels/defs/*.json`（其中 12 个注册成独立面板类型），
> 7 种字段类型全部有实例覆盖。
> 渲染链路由 `scripts/check-dsl-types.mjs`（类型与字段校验）与 `scripts/dsl-write-e2e.mjs`
> （真机写入闭环）把关；`scripts/ui-smoke.mjs` 只覆盖 9 个面板类型，**不覆盖声明式面板**。
> 原因（PLAN §6 / PITFALLS H）：MP 的 61 个配置面板**全部手写 WinForms**，
> 这是它体积失控的真正根因。新项目如果也手写，两年后就是同一个结局。

---

## 1. 一句话

一个面板 = 一份 **JSON 描述**（哪些参数、怎么分组、什么类型、什么校验、有没有动作）；
前端只有**一个渲染器**，后端只有**一个校验器**。

## 2. 结构

```jsonc
{
  "id": "battery-monitoring",          // 稳定 ID，永不用显示名做逻辑（PITFALLS C3）
  "title": "电池监测",
  "vehicle": "ArduCopter",             // 适用机型；不匹配时面板置灰而不是隐藏
  "groups": [
    {
      "title": "主电池",
      "items": [
        { "param": "BATT_MONITOR", "type": "enum" },
        { "param": "BATT_CAPACITY", "type": "number", "unit": "mAh", "min": 0, "max": 100000 },
        { "param": "BATT_ARM_VOLT", "type": "number", "unit": "V", "min": 0, "max": 60, "step": 0.1 }
      ]
    },
    {
      "title": "多电池实例",
      "generator": { "kind": "multi_instance", "prefix": "BATT", "suffixes": ["VOLTAGE_MULT"], "instances": [1,2,3,4,5,6,7,8,9] }
    }
  ]
}
```

### 可选的两套替代分组

| 字段 | 什么时候用 | 渲染器怎么选 |
|---|---|---|
| `px4Groups` | 面板在 PX4 上有**另一套参数名** | `px4` 为真（固件身份是 PX4）时用它 |
| `altGroups` | **同一个固件换了参数名**（典型：ArduPilot 4.7 把 `SRx_` 改名 `MAVn_`）| 主 `groups` 一个值都读不到、而 `altGroups` 有值 → 用它 |

`altGroups` 的判据是「参数在不在飞控上」而不是固件版本号：版本号我们拿得到但不可靠
（次版本、厂商分支、beta 都不统一），而**参数是否存在是直接证据**。
取值时会**同时**把主组和替代组的参数都取一遍 —— 先定组再取值会形成循环依赖，
让 derived 永远停在初始答案上（踩过）。

## 3. 字段类型（只有 6 种，多一种都要论证）

| type | 必要时附带 | 编辑器 | 校验 |
|---|---|---|---|
| `number` | `min` / `max` / `step` / `unit` | 数字输入 + 单位 | 范围 + 步进对齐 |
| `enum` | 取自 pdef 的 `values` | 下拉 | 值必须在集合内 |
| `bitmask` | 取自 pdef 的 `bitmask` | **按位勾选 + 十进制快捷输入** | 组合值必须能被解析（PITFALLS D2） |
| `bool` | — | 开关 | 0/1 |
| `string` | `max_len` | 文本框 | 长度 + 字符集 |
| `readonly` | — | 只显示 | 不可写 |

> `bitmask` 除了按位勾选，还有一个**十进制输入框**（旁边标 `= N · 0xHH`）：
> pdef 的说明、别人的配置文件、论坛上的调参建议给的都是「31 = 全开」这种数，
> 让人一个个点复选框既慢又容易点错。输入时复选框实时跟随，点复选框时输入框跟随合成值。

**元数据优先来自 `data/apm.pdef.xml`**：`Range`/`Increment`/`Units`/`values`/`bitmask`
能自动填就自动填，DSL 里只写"pdef 里没有的东西"（分组、联动、动作、显示精度）。

## 4. 与 pdef 的边界（关键判断）

| pdef 能给 | pdef **不能**给（必须手写进 DSL 或代码） |
|---|---|
| 参数名、人类名、说明、单位、范围、步进 | **分组与顺序**（什么参数属于"电池监测"这个概念） |
| 枚举值、位掩码含义 | **联动条件**（如"BATT_MONITOR=0 时下面的项全部禁用"） |
| 用户等级（Standard/Advanced） | **动作**（如"重启飞控"、"校准"、"电机测试"） |
| 适用机型 | **危险提示**（如"改这项会导致解锁失败"） |

所以：**能生成的部分生成，不能生成的必须显式写**。绝不允许"猜一个分组"。

## 5. 联动条件（cond）

```jsonc
{ "param": "BATT_CAPACITY", "type": "number",
  "cond": { "param": "BATT_MONITOR", "neq": 0 } }      // 监听器关闭时禁用
```

支持的操作符：`eq` / `neq` / `in` / `gt` / `lt`。**只有这五个**，不做表达式引擎
（表达式引擎是又一个"手写面板"级别的深渊）。

### 3.1 `action` —— 第 7 种类型（阶段 3 加，因为有了命令通道）

前面的 6 种都是"读写参数"。但**电机测试、校准**这类面板没有参数可写：
它们是**发命令并等 ACK**。所以补一种类型，而不是给这些面板写一次性界面
（那正是 §1 要防的事）。

```jsonc
{ "type": "action",
  "label": "启动电机测试",
  "danger": "拆桨！确认无人靠近桨叶",
  "confirm": "真的启动电机测试吗？油门 5% 持续 3 秒",
  "command": 209,                         // MAV_CMD_DO_MOTOR_TEST
  "inputs": [                             // 参数表单，提交时按 key 拼进 paramN
    { "key": "param1", "label": "电机编号", "type": "number", "min": 1, "max": 8, "default": 1 },
    { "key": "param2", "label": "油门 %",   "type": "number", "min": 0, "max": 100, "default": 5 },
    { "key": "param7", "label": "时长 s",   "type": "number", "min": 0, "max": 10, "default": 3 }
  ] }
```

渲染器对它做三件事：
1. 渲染 inputs 表单（复用 number 的校验）
2. 点击按钮 → **弹 confirm 原文**（不允许省略）
3. 发 `command.send`（proto/command.md）→ 按 `command.ack` 显示结果

**`IN_PROGRESS` 要显示成"进行中"而不是完成**（校准类命令会先回 5）。

**白名单不在面板里**：面板只声明 command id，服务端 `command_cmd::ALLOWED` 才是权威。
面板写了一个不在白名单里的 id，服务端会回 `forbidden` —— 这是预期行为，不是 bug。

## 6. 写入路径（阶段 2 的核心风险）

```
前端（DSL 渲染器）
   → WS 控制帧 {"type":"params.set","name":"...","value":...}
   → 服务端 ParamWrite 队列（**串行**，一次一个，等 PARAM_VALUE 回执）
   → 超时 3 s 重传（最多 3 次）
   → 回 {"type":"params.ack","name":"...","ok":true}
```

**铁律**（PITFALLS A3）：参数协议是**逐条请求-应答**，写入也必须一条一条等回执。
不许"批量提交"，不许"发了就不管"。

写前校验（服务端做，前端做双重）：
1. 名字存在
2. 值在 pdef 的 Range 内（pdef 没有 Range 就不校验范围，只校验可解析）
3. 位掩码参数：拆位后可重组回原值
4. 枚举参数：值在 `values` 集合内

## 7. 统一验收（每个面板，不做批量验收）

1. 在 SITL 上写入一组值 → **Mission Planner 读到完全相同的值**（不是"看起来差不多"）
2. 非法值被拒绝且提示明确（例如超范围、非数字、枚举外的值）
3. 断线重连后界面状态与飞控一致（不显示过期值）
4. 面板定义是 JSON，**没有一次性硬编码界面代码**（代码评审时 grep 每个面板目录下有无 `<div class="...">` 之类）

## 8. 10 个面板的落点

| 面板 | 主要参数前缀 | 难点 |
|---|---|---|
| 飞行模式 | `FLTMODE*` | 枚举值随机型变（Copter/Plane 不同） |
| 失效保护 | `FS_*` | 联动多（一项关掉，多项失效） |
| 电池监测 | `BATT*` | **多实例**（PITFALLS D3） |
| 遥控输入 | `RC*`、`RCMAP_*` | 通道映射 |
| 罗盘 | `COMPASS_*` | 多实例 + 校准动作 |
| 空速计 | `ARSPD_*` | 仅固定翼/垂直起降 |
| 电机测试 | 无参数（动作） | 纯动作面板，需要"危险"提示 |
| 基本调参 | `ATC_*` / `PTCH2SRV_*` | 数值敏感，需显示默认值 |
| 参数备份/恢复 | 全量 | 导入导出 + 差异对比 |
| 全部参数 | 全量 | 虚拟滚动 + 搜索 |
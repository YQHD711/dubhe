# 工作台：让 rgcs 自己具备 Foxglove Studio 的能力

> 状态：设计定稿
> 修正记录：2026-12-06 —— 此前把需求理解成"把数据推给 Foxglove Studio 看"（`docs/FOXGLOVE.md` 路线 A/B）。
> 实际需求是 **"我们的地面站自己就是那个工具"**。本文件是新方向；FOXGLOVE.md 退为
> "MCAP 归档格式与外部互通"的参考，不再是主线。

---

## 1. 一句话

把现在**固定页面的 HUD + 地图**，改造成**可组合的面板工作台**：用户自己拼布局、切换数据源、
拖时间轴回放，面板类型逐步补齐到覆盖日常需要的程度。

不做 Electron 外壳——我们已经有一个浏览器前端，iPad 也能用，这是比 Foxglove 更强的形态。

## 2. 与 Foxglove Studio 的对标（要什么、不要什么）

| Foxglove 能力 | 我们做不做 | 理由 |
|---|---|---|
| **Layout 系统**（拖拽分屏、保存/切换布局） | ✅ **P0** | 这是"Studio"的本质，没有它就只是几个页面 |
| **Plot**（时序曲线） | ✅ **P0** | 遥测分析的第一需求；也是替代阶段 4 自研图表的关键 |
| **Raw Messages**（原始消息流） | ✅ **P0** | 调试协议时的唯一救命面板 |
| **MAVLink 签名**（`signing`，核心三档标配） | ✅ 已实现 | 本机签名配置（启用 / 密钥 / Link ID / 严格或放行 / 清除密钥，保存自动重连）、实时验签计数、离线原始帧 SHA-256/48 验签器 |
| **Table**（结构化数值表） | ✅ P1 | 参数/状态批量查看；现含 78 项快照 + 全部已收到消息的原始字段（数组展开、布尔/文本/null、过滤与按消息折叠） |
| **3D / Scene**（飞机姿态、航点、轨迹） | ✅ P1 | 我们有 MAVLink 语义，比 Foxglove 靠 URDF 硬凑更准 |
| **Parameters**（参数面板） | ✅ 已有 | 阶段 1 已实现表格 |
| **HUD** | ✅ 已有 | 我们没有理由去掉它（Foxglove 没有） |
| **Map** | ✅ 已有 | 同上，且我们做了 GCJ-02（Foxglove 不做） |
| Image / 视频面板 | ✅ 已实现 | 标准版 / 拓展版：RTSP-over-TCP H.264 → WebCodecs，见 `proto/video.md` |
| Publish / 服务调用 | ❌ 阶段 1–2 | 只读；写入走专门的参数/命令通道，不是通用 publish |
| 扩展市场 / 插件机制 | ❌ | 有意不做：插件化维护成本高、行为需可审计（见 GAP 5.6） |
| ROS 生态（topic 树、tf、message 定义） | ❌ | 我们不是 ROS 工具，用 MAVLink 语义就够了 |
| Electron 桌面壳 | ❌ | 浏览器 + iPad 直连已是更强的形态（PLAN §2.3） |
| 多文件/多数据源并排 | 🟡 P2 | 先支持单一数据源 + 布局保存 |
| 内置 ROS 2 数据源（拓展版） | ✅ 已实现 | `ros` 面板：Foxglove Bridge 只读客户端 + Topic 浏览 / Raw JSON 树 / 数值曲线，见 `proto/ros.md` |

## 3. 核心架构：数据源抽象

**关键洞察：回放不需要前端做任何新东西。**

```
                     ┌──────────────────────────┐
   live 链路 ────────►│                          │
   (TCP/UDP/串口)     │        gcsd              │──── 同一套 ws 协议（proto/frames.md）────► 前端
   MCAP 文件 ────────►│  (数据源可切换)           │                                           (面板不知道数据从哪来)
   tlog 文件 ────────►│                          │
   synth ────────────►└──────────────────────────┘
```

后端已经有 `transport::Endpoint::File`（tlog 按时间戳回放）。**加一个 MCAP 数据源**即可：
`gcsd --source mcap:data/xxx.mcap`，内部按 log_time 回放，喂给同一个 `Hub`。
前端一行都不用改，因为帧格式完全相同。

这样 `--record`（写 MCAP）与 `--source mcap:`（读 MCAP）形成闭环：
**录下来 → 事后在工作台里回放分析**，正是 Foxglove 的核心工作流。

## 4. 布局系统（P0，第一个要做的）

### 4.1 布局是一棵 JSON 树
```jsonc
{
  "version": 1,
  "name": "飞行调试",
  "root": {
    "kind": "split", "direction": "row", "sizes": [0.6, 0.4],
    "children": [
      { "kind": "split", "direction": "column", "sizes": [0.5, 0.5], "children": [
        { "kind": "panel", "type": "hud",  "config": {} },
        { "kind": "panel", "type": "map",  "config": { "provider": "amap-road" } }
      ]},
      { "kind": "panel", "type": "plot", "config": { "series": ["roll", "pitch"] } }
    ]
  }
}
```

- 只有两种节点：`split`（含 sizes）与 `panel`（含 type + config）
- 拖拽分屏、拖动分隔条改 sizes、关面板、换面板类型
- 布局存 `localStorage` + 可导出/导入 JSON + 可放 URL（`?layout=<base64>`）方便分享
- **预设布局**：22 套（含 PX4 日志回顾），按"我现在要干什么"分 5 组（下拉里是 optgroup），
  声明在 `web/src/studio/presets.ts`：

  | 组 | 预设 |
  |---|---|
  | 飞行操作 | 飞行、姿态与 3D |
  | 装机与校准 | 装机检查、执行器与机架、舵机与继电器、传感器调校、IMU 校准引导 |
  | 调校与诊断 | 参数调校、振动与频谱、链路诊断、调试分析 |
  | 配置与安全 | 安全设置、起飞前检查、参数与备份 |
  | 规划与数据 | 规划、相机与云台、差分定位、PX4 日志回顾、日志分析 |

  **只有一种形态：手机竖屏**（基准 412×800）。桌面也按同一份布局渲染 ——
  按设备分叉会让两边各调一遍，而且窄屏的 bug 没人天天遇到。
  壳层端口固定 **47823**（避开 8080 这类常用端口，冲突时的表现是「界面空白/一直断线」，很难查）。

  **一屏概览（默认）**：预设的出口是 `toFitColumn()` 生成的**单列纵向**，
  高度按面板类型权重分（形状类 2.5 : 逐行读类 1.5，见 `layout.ts` 的 `panelFitWeight`），
  整列不滚动、铺满视口；每块下限 58 px（标题栏 + 一行正文）。
  看细节点标题栏右端的 **⤢** 放大到整屏，再点 **⤡** 还原。
  顶栏「⋯」里可以切到**滚动阅读**（旧行为：每块 ≥300 px、整列可滚），
  适合"在参数表里连续翻三十行"这种场面。

  **密度规矩**（不是审美，是可量化的下限，`scripts/test-presets.mjs` 会拦）：
  一屏 2–6 块；每块在 412×800 的可用区里不低于 58 px 高、宽度铺满整行；
  **不允许嵌套 split**（单列里每多一层嵌套就是一次"先看哪块"）；
  高度份额归一化到 1，且形状类面板的份额不低于逐行读类。
  新加面板必须至少落进一套预设，否则测试报"无家可归"。

### 4.2 面板注册表
```ts
interface PanelSpec {
  type: string;                 // "hud" | "map" | "plot" | "raw" | "table" | "params"
  title: string;
  defaultConfig: unknown;
  component: SvelteComponent;   // 面板本体
  // 高频面板必须声明自己"不走框架响应式"
  highFrequency?: boolean;
}
```

**约束**（PITFALLS F2）：`highFrequency: true` 的面板（hud/map/plot）必须在
`requestAnimationFrame` 里直接读 `Float32Array` 绘制，**不许把 20 Hz 数据塞进 Svelte 响应式状态**。
面板渲染器由布局系统挂载，但数据通路完全绕过框架。

## 5. 时间轴与回放控制

回放模式下需要（都是**控制帧**，新增 `proto/replay.md`）：

| 控制帧 | 作用 |
|---|---|
| `{"type":"replay.info"}` | 回 `{duration_s, start_time, end_time, source}` |
| `{"type":"replay.seek","t":12.5}` | 跳到第 12.5 秒 |
| `{"type":"replay.play"}` / `pause` | 播放/暂停 |
| `{"type":"replay.rate","rate":2.0}` | 倍速 |
| `{"type":"replay.progress"}` | 服务端 1 Hz 回报当前时间 |

live 模式下这些帧回 `{"type":"error","code":"not_replay"}`。

## 6. 落地顺序（每步都可验收）

| 步 | 交付 | 验收 |
|---|---|---|
| **S1** | 布局系统 + 面板注册表；HUD/Map 变成面板；预设布局；布局保存/导入 | 能把 HUD 和 Map 拆成左右两栏、拖动分隔条、刷新后布局还在 |
| **S2** | **Plot 面板**（多曲线、双 Y 轴、光标读数、缩放） | 选 roll/pitch/yaw 三条，60 fps，缩放平移流畅 |
| **S2.1** | **任意消息字段可画**（`r:<MSG>:<field>`，含数组下标） | 快照字段与 `SERVO_OUTPUT_RAW.servo1_raw` 混画同屏，两条曲线时间对齐 |
| **S2.2** | **字段清单自给自足**（8 秒盘点窗口：订阅全部消息换来候选清单） | 只开曲线面板、不开原始消息面板，打开「来源」下拉也能看到飞控在发的全部消息 |
| **S3** | **Raw Messages 面板**（可暂停、可按 msg 名过滤、可展开） | 20 Hz 下暂停不丢帧、能看清字段 |
| **S4** | MCAP 数据源 + 时间轴回放 | 录一段 → `--source mcap:` 回放 → 拖时间轴，HUD/Map/Plot 同步跳变 |
| **S5** | Table + Parameters 并入布局 | 参数表能在布局里作为一个面板打开 |
| **S6** | 3D 场景（飞机姿态 + 航点 + 轨迹） | 姿态角变化时模型同步转动 |

## 7. 明确不做的
- Electron/Tauri 打包（浏览器已够）
- 插件/扩展机制
- 多数据源并排对比（P2 再说）
- 图像/视频面板

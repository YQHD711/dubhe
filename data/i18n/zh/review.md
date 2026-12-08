# 参数中文化 · 术语规范与审校报告

> 审校对象：`web/src/lib/i18n/enums.ts`（ENUM 手写词典）、`web/src/lib/i18n/glossary.ts`（TERMS / PHRASES）、`web/src/lib/vehicleMode.ts`（模式中文注解）
> 语料：`data/i18n/work/enums-all.json`（1917 条枚举文字）、`names-all.json`（2039 条参数说明）
> 本报告只做找茬，不改 `web/src`、`data/*.xml`、`scripts/`、`data/i18n/work/`。可直接应用的修正见 `data/i18n/zh/fixes.json`。

## 0. 结论摘要

| 项 | 数量 |
|---|---|
| 权威术语规范条目 | 158（1.1–1.7 术语表）+ 77 项保留原文白名单 + 36 条禁用错译 |
| 手写词典问题（L1） | 9 条【严重】+ 19 条【建议】 |
| 已实测复现的机制性缺陷 | 4 类（词条堆叠 / 半英半中 / 虚词残留 / 优先级覆盖） |
| 全量译文问题（L3，第二阶段） | 7 条【严重】+ 26 条【建议】，覆盖 2003/2003 条 |
| 合计 | 16 条【严重】+ 45 条【建议】+ 12 条待确认；`fixes.json` 81 条修正 |
| 待确认 | 12 条 |

最关键的一条：**`ZH_ENUMS` / `ZH_NAMES`（批量产物）的查找优先级高于手写词典**（见 `enums.ts:enumZh`、`glossary.ts:nameZh`），
所以批量译文会静默覆盖已人工校准的词条——包括本报告的 fixes。第二阶段的审校必须做「生成物 vs 手写词典」逐条 diff，否则人工修正会被无声回滚。

---

## 1. 权威术语规范

规则总纲：**同一英文词在任何语境译法固定**；缩写与硬件专名保留原文；编号、单位、符号原样保留；中文用全角标点，中英文之间留一个半角空格，汉字之间不留空格。

### 1.1 飞行模式（ArduPilot / PX4 共用一套中文，模式名本身保留英文对照）

| 英文 | 权威中文 | 备注 |
|---|---|---|
| STABILIZE / Stabilize | 自稳 | ArduPilot |
| ACRO / Acro | 特技 | |
| ALT_HOLD / AltHold | 定高 | 不得与「高度」混用 |
| AUTO / Auto | 自动 | 子模式另译（见 1.2） |
| GUIDED | 引导 | 社区亦作「引导模式」，本表统一「引导」 |
| LOITER / Loiter | 悬停 | **禁用**「留待」「游荡」 |
| QLOITER / QLoiter | 垂起悬停 | |
| RTL | 返航 | RTL 本身保留原文 |
| SMART_RTL / Smart_RTL | 智能返航 | |
| AUTO_RTL / Auto RTL | 自动返航 | 与 SMART_RTL 严格区分 |
| CIRCLE / Circle | 绕圈 | 围栏语境另译（见 §2.1-S5） |
| LAND / Land / Land mode | 降落 / 降落模式 | |
| DRIFT | 漂移 | |
| SPORT | 运动 | |
| FLIP | 翻滚 | 与横滚（roll）严格区分 |
| AUTOTUNE | 自动调参 | |
| POSHOLD / PosHold | 定点悬停 | |
| BRAKE | 刹车 | |
| THROW | 抛飞 | |
| AVOID_ADSB | 避让 ADS-B | ADS-B 保留 |
| GUIDED_NOGPS | 引导（无 GPS） | |
| FLOWHOLD / FlowHold | 光流悬停 | 待确认见 §4 |
| FOLLOW / Follow | 跟随 | |
| ZIGZAG | 之字形 | |
| SYSTEMID | 系统辨识 | |
| AUTOROTATE / Heli_Autorotate | 直升机自转下滑 | |
| TURTLE / Turtle | 翻正 | 待确认见 §4 |
| MANUAL | 手动 | PX4 |
| ALTCTL | 定高 | PX4 主模式，英文名保留对照 |
| POSCTL | 定点 | PX4 主模式 |
| OFFBOARD | 外部控制 | PX4 |
| STABILIZED | 增稳 | PX4，**不得**译「自稳」（自稳 = ArduPilot STABILIZE） |
| RATTITUDE | 增稳（RATTITUDE，已废弃） | |
| SIMPLE / SUPER_SIMPLE | 简单模式 / 超级简单模式 | |
| ALTITUDE_CRUISE / Altitude Cruise | 定高巡航 | PX4 |
| TERMINATION / Terminate | 终止 | |
| TAKEOFF | 起飞 | |
| HOLD / Hold | 保持 | |
| ORBIT | 环绕 | PX4 POSCTL 子模式 |
| PRECLAND | 精准降落 | PX4 |
| FOLLOW_TARGET | 跟随目标 | |
| EXTERNAL1..8 / External Mode N | 外部模式 N | N 原样、用半角数字 |
| Mode&lt;X&gt;（ModeLoiter、ModeAuto…） | 切换到&lt;X&gt;模式 | 建议加一条模板规则，见 §4 |

### 1.2 姿态与运动量

| 英文 | 权威中文 | 备注 |
|---|---|---|
| roll | 横滚 | **禁用**「卷」「滚动」 |
| pitch | 俯仰 | **禁用**「音高」「沥青」 |
| yaw | 偏航 | |
| attitude | 姿态 | **禁用**「态度」 |
| heading | 航向 | **禁用**「标题」 |
| altitude / alt | 高度 | 模式名为「定高」，量名一律「高度」 |
| altitude above home | 相对起飞点高度 | |
| climb / ascent | 爬升 / 上升 | |
| descent | 下降 | |
| vertical / horizontal | 垂直 / 水平 | |
| airspeed / groundspeed | 空速 / 地速 | |
| velocity / speed | 速度 | |
| acceleration | 加速度 | |
| rate / angular rate | 角速率 | **不得**加「环」（环 = loop，不是 rate） |
| angle | 角度 | 同上 |
| position | 位置 | 模式名为「定点」，量名一律「位置」 |
| tilt / lean | 倾角 / 倾斜 | |
| jerk | 加加速度 | 也可写「冲击度」，全表统一「加加速度」 |
| slew rate | 变化率限幅 | **禁用**「倾斜率」 |
| terrain | 地形 | terrain following = 地形跟随 |
| fence / geofence | 围栏 / 地理围栏 | |
| radius / margin | 半径 / 余量 | |
| waypoint / mission | 航点 / 任务 | **禁用** mission→「使命」 |
| home | 起飞点（Home） | **禁用**「返航点」（home 是起飞记录点，不是可配置的返航目标） |

### 1.3 失效保护与安全

| 英文 | 权威中文 | 备注 |
|---|---|---|
| failsafe / fs / FS_* | 失效保护 | **禁用**「失败安全」「故障安全」；FS 前缀参数名保留 |
| failsafe action | 失效保护动作 | |
| RTL or Land | RTL 或降落 | |
| Always land | 总是降落 | |
| Report Only | 仅上报 | |
| Warn only | 仅告警 | |
| Continue with mission | 继续执行任务 | |
| Continue landing | 继续降落 | |
| Disarm / Disarm or Land | 上锁 / 上锁或降落 | |
| Termination | 终止 | |
| arming check / pre-arm check | 解锁前检查 | **禁用**「武装检查」 |
| armed / disarmed | 已解锁 / 已上锁 | 状态值；**禁用**「手臂」「武装」 |
| motor interlock | 电机联锁 | **禁用**「互锁」——`scripts/check-i18n.mjs` 的黑名单已禁，L3 现有译文「电机联锁」正确 |
| emergency stop | 紧急停止 | |
| Emergency（MAV_STATE） | 紧急状态 | 单列「紧急」不成立 |
| Critical / Warning / Alarm | 严重 / 警告 / 告警 | 三级固定，不再互换 |

### 1.4 传感器与校准

| 英文 | 权威中文 | 备注 |
|---|---|---|
| sensor | 传感器 | |
| compass | 罗盘 | 与 magnetometer 区分：前者是功能，后者是器件 |
| magnetometer / mag | 磁力计 / 磁 | 量测语境用「磁力计」 |
| gyro / gyroscope | 陀螺仪 | |
| accelerometer / accel | 加速度计 | |
| barometer / baro | 气压计 | |
| airspeed sensor | 空速计 | |
| rangefinder | 测距仪 | RangeFinder / Rangefinder 两键同值 |
| lidar | 激光雷达 | |
| sonar | 声呐 | |
| optical flow | 光流 | 「optical」单独出现译「光学」，**不得**也译光流（见 §2.1-S8） |
| bias | 零偏 | **禁用**「偏见」 |
| offset | 偏移 | |
| noise | 噪声 | |
| filter | 滤波器 | 动词语境可作「滤波」，名词一律「滤波器」 |
| notch | 陷波 | |
| harmonic | 谐波 | |
| gate | 门限 | **禁用**「大门」 |
| glitch | 毛刺 | GPS glitch = GPS 毛刺 |
| calibration / calibrated | 校准 / 已校准 | |
| declination | 磁偏角 | |
| orientation | 朝向 | |
| soft-iron / hard-iron | 软铁 / 硬铁 | |
| diagonal | 对角分量 | |
| measurement | 测量 | |
| compensation | 补偿 | |
| scaling | 比例系数 | **禁用**「缩放」 |
| variance | 方差 | |

### 1.5 执行器与动力

| 英文 | 权威中文 | 备注 |
|---|---|---|
| motor / servo | 电机 / 舵机 | |
| ESC | 电调（ESC） | 词典里保留 ESC 不译亦可，全站须一致 |
| output / input | 输出 / 输入 | |
| throttle | 油门 | |
| trim（RC*_TRIM） | 中位 | 摇杆中位 PWM 值 |
| trim（机械/舵机零点） | 微调 | **禁用**「修剪」；两义须按参数域区分 |
| spool (up) | 升速 | **禁用**「软启动」（soft start 是另一参数） |
| collective | 总距 | 直升机 |
| swashplate | 斜盘 | |
| arm（名词，机架） | 机臂 | 与 arming（解锁）严格区分，见 1.9 |
| lever arm | 力臂 | 第三义，别漏 |
| gimbal / mount | 云台 / 云台挂载 | mount **禁用**「山」「安装」 |
| parachute | 降落伞 | |
| landing gear | 起落架 | Landing Gear Wheel = 带轮起落架 |
| gripper | 夹爪 | 亦作「抓取器」，全表统一「夹爪」 |
| relay | 继电器 | |
| battery / cell / cells | 电池 / 电芯 / 电芯 | **禁用** cell→「细胞」 |
| capacity | 容量 | **禁用**「能力」 |
| voltage / current | 电压 / 电流 | current 在别的语境是「当前」，**不得**混 |
| sag (compensated) | 压降（补偿） | |
| power | 功率 | power on = 上电 |
| rpm | 转速 | RPM 缩写保留 |
| thrust / hover | 推力 / 悬停 | |

### 1.6 链路、通信与日志

| 英文 | 权威中文 | 备注 |
|---|---|---|
| telemetry / TELEM | 数传 | |
| GCS / ground station | 地面站 | |
| link / link quality | 链路 / 链路质量 | |
| stream rate | 数据流速率 | |
| baud | 波特率 | 数值原样 |
| port / UART / Serial | 端口 / UART / 串口 | |
| protocol | 协议 | |
| heartbeat | 心跳 | |
| message | 消息 | |
| logging / log | 日志记录 / 日志 | |
| antenna / base / rover | 天线 / 基准站 / 流动站 | RTK 语境 |
| station（地面站） | 地面站 | 单独出现时不得译「车站」 |

### 1.7 参数系统自身

| 英文 | 权威中文 | 备注 |
|---|---|---|
| parameter | 参数 | |
| group / index | 分组 / 索引 | |
| bitmask / mask | 位掩码 / 掩码 | |
| default | 默认值 | |
| increment | 步进 | |
| range | 范围 | |
| units | 单位 | |
| enum / enumeration | 枚举 | |
| (Not set) | （未设置） | 全角括号 |
| Unassigned | 未指派 | |
| human name / 参数说明 | 参数名称 | 不译作「人类名」 |
| reboot required | 需要重启 | |

### 1.8 保留原文的白名单（不译、不解释、不加括号注）

**协议 / 总线 / 格式（13）**：MAVLink、MAVLink1/2、DroneCAN、UAVCAN、CAN、I2C、SPI、SBUS、CRSF、MSP、NMEA、RTCM、NTRIP

**定位 / 导航（14）**：GPS、GNSS、SBAS、RTK、GGA、PDOP、HDOP、VDOP、ADS-B / ADSB、EKF / EKF2 / EKF3、AHRS、DCM、IMU、RSSI

**固件 / 板卡 / 器件（16）**：ArduPilot、ArduCopter、ArduPlane、ArduRover、PX4、PX4IO、Pixhawk、Pixhawk2、Pixracer、BB Blue / BBBMini、BeagleBone、SITL、PPS Input、RPM Input、Pixhawk ADC3/4/6、BB Blue GP0 pin 3..6

**外设 / 协议族（10）**：ESC、BLHeli、DShot、OneShot、SMBus、Bebop、Alexmos、Benewake、FrSky / Frsky、OpenTX

**视觉 / 特殊（5）**：Vicon、UPFLOW、CXOF、Pixart、Lidar360

**单位与符号（19）**：V、A、mA、mAh、W、m、cm、km、m/s、deg/s、°、Hz、kHz、ms、µs、%、g、Gauss、centi-sec

合计 77 项白名单。判定口径：`enums.ts:isKept()` 与 `enums.ts:KEEP_AS_IS` 已覆盖其中一部分，但**不覆盖** `Pixhawk ADC3`、`PPS Input`、`RPM Input`、`MSP`、`NMEA`、`OneShot`、`Frsky D`、`Benewake`、`OpticalFlow` 等，建议把这些并入 `isKept()` 的正则（本阶段不动 `web/src`）。

### 1.9 明确禁止的错译（命中即判【严重】）

| 英文 | 禁用译法 | 正确译法 | 理由 |
|---|---|---|---|
| trim | 修剪 | 中位 / 微调 | 词义无关；老机翻的经典错误 |
| armed / arming | 手臂 / 武装 / 装备 | 已解锁 / 解锁 | 中文航模固定说法 |
| disarm | 解除武装 / 下锁 | 上锁 | 与 UI「上锁」一致 |
| arming check | 武装检查 | 解锁前检查 | 同上 |
| loiter | 游荡 / 留待 | 悬停 | 「留待」无动作语义（本次实测命中 9 条） |
| failsafe | 失败安全 / 故障安全 | 失效保护 | 术语固定 |
| attitude | 态度 | 姿态 | |
| heading | 标题 | 航向 | |
| roll | 卷 / 滚动 | 横滚 | |
| pitch | 音高 / 沥青 | 俯仰 | |
| yaw | 偏摆 | 偏航 | |
| circle | 圆圈 | 绕圈 | 围栏语境例外（圆形围栏） |
| brake | 制动器 | 刹车 | |
| throw | 投掷 | 抛飞 | |
| gimbal | 万向节 / 常平架 | 云台 | |
| mount | 山 / 安装 | 云台挂载 | |
| drift | 漂流 | 漂移 | |
| spool | 线轴 / 软启动 | 升速 | |
| gate | 大门 | 门限 | |
| glitch | 故障 | 毛刺 | |
| bias | 偏见 | 零偏 | |
| cell | 细胞 | 电芯 | |
| capacity | 能力 | 容量 | |
| current | 当前（电流语境） | 电流 | |
| mission | 使命 / 传教 | 任务 | |
| home | 家 / 返航点 | 起飞点（Home） | |
| limit | 限幅 | 限制 / 上限 | 限幅 = clipping |
| rate | 比率 / 费率 | 角速率 | 单位语境为 Hz 时译「采样率」 |
| filter | 滤波（名词语境） | 滤波器 | |
| scaling | 缩放 | 比例系数 | |
| check | 支票 | 检查 | |
| screen（遥控器） | 显示卡 | 屏幕 | |
| Sum（电池） | 求和 | 合计 | |
| Medium (Default) | 中等（默认） | 中（默认） | 与 High/Low「高/低」对齐 |
| interlock | 互锁 | 联锁 | 项目黑名单词 |
| throttle | 节流阀 | 油门 | 项目黑名单词；航模无「节流阀」 |

### 1.10 书写规范（第二阶段逐条核对）

1. 括号一律全角「（）」；其中的英文/编号保留半角。
2. `°`、`%`、`µs` 等符号紧贴数字：`偏航 45°`，不写「偏航45度」。
3. 编号不译、不改、不四舍五入：`RC AUX 1` → `遥控辅助 1`；`Motor 12` → `电机 12`。
4. 单位保留原文符号：`in Hz` 里的 Hz 不改为「赫兹」；数值与单位间的空格沿用原文。
5. 中文与英文/数字之间留一个半角空格（`GPS 水平位置`、`高度 100 m`）；汉字之间不留空格（`电池电压` 不写 `电池 电压`）。
6. 组合枚举用全角逗号：`Roll 90°, Pitch 68°` → `横滚 90°，俯仰 68°`。
7. 原文无句号则译文不加句号；原文以 `?` 结尾则译为「？」。
8. 缩写首次出现不展开、不加括号注释。
9. 参数名、常量名（`SERVOn_FUNCTION`、`EKF2_GPS_CHECK`）不译。
10. 大小写/下划线按原文保留：`SMART_RTL` 与 `Smart_RTL` 是两条不同键。

---

## 2. 现有手写词典问题清单

统计口径：`ENUM` 实测 188 条（非 210）、`TERMS` 277 条、`PHRASES` 19 条。括号内数字是语料出现次数。

### 2.1 【严重】

**S1｜Loiter → 留待（ENUM 2 处 + TERMS 1 处 + vehicleMode 2 处 + L3 译文 5 处）· 口径冲突，需裁决**

- 英文原文：`Loiter` / `Loiter mode options` / `ModeLoiter` / `PrecLoiter` / `RTL loiter time`
- 现有译文：`留待` / `留待模式选项` / `留待模式` / `精准留待` / `RTL 留待时间`
- 两方立场：
  - **项目侧已有决定**：`docs/I18N.md` §1 把 `loiter → 游荡，实际是「留待」` 写成正面例子 —— 「留待」是**有意选择**，沿用 Mission Planner 的中文串。L1 与 L3（5 条）都一致用「留待」，文件内部没有自相矛盾。
  - **审校侧意见**：`留待` 是「留下等待」的字面拼贴，不含飞行语义；本项目其它地方已经在用「悬停」（`paramNames.ts` 的 `MPC_THR_HOVER 悬停油门`、`PidPanel` 的「悬停漂移」），同屏两套说法。
- 影响面（若裁决为「悬停」）：L1 ENUM 2 条 + TERMS 1 条 + `vehicleMode.ts` 2 处 + `docs/I18N.md` 1 处 + L3 5 条。
- **未放进 fixes.json**（见 §4-W7）：这是一个有文档背书的译法决定，不该由增量文件单方面覆盖。
**S2｜QLoiter → 垂起留待**

- 英文原文：`QLoiter`｜现有译文：`垂起留待`｜建议：`垂起悬停`
- 理由：同源错误；`垂起` 保留（垂起 = VTOL，已在本项目沿用）。

**S3｜IC Engine Choke → 油机关风门（137 次）**

- 英文原文：`IC Engine Choke`｜现有译文：`油机关风门`｜建议：`油机阻风门`
- 理由：`关风门` 会被读成动宾短语「关闭风门」，与 choke（阻风门）本义相反，且「关风门」不是词。这是 137 次的高频枚举，错一次污染一整列下拉。

**S4｜失效保护动作长串丢失动词**

- 英文原文：`Auto DO_LAND_START/DO_RETURN_PATH_START or RTL`
- 现有译文：`自动（起飞点/返航路径）或 RTL`
- 建议译文：`自动（开始降落航线/开始返航路径）或 RTL`
- 理由：`DO_LAND_START` 是「开始执行降落航线」，`DO_RETURN_PATH_START` 是「沿返航路径返回」，两者都不是「起飞点」。现有译文把两个命令压成两个名词，用户看不出飞机要做什么。

**S5｜Altitude / Circle 在围栏语境被固定成「定高 / 绕圈」（严重·需机制支持）**

- 证据（`data/apm.pdef.xml`，`FENCE_TYPE`）：`1=Altitude`、`2=Circle`、`3=Altitude and Circle`、`5=Altitude and Polygon`、`6=Circle and Polygon`。
- 现有译文：`Altitude`→`定高`、`Circle`→`绕圈` ⇒ 围栏下拉会出现「定高围栏」「绕圈围栏」。
- 建议译文：围栏语境 `Altitude`→`高度围栏`、`Circle`→`圆形围栏`、`Altitude and Circle`→`高度与圆形围栏`、`Polygon`→`多边形围栏`。
- 理由：同一个英文键在固件里确有两种含义（飞行模式 vs 围栏几何），单一全局词典无法同时正确。**不要**在这份 fixes 里改全局键，需按 `参数名.值` 做语境覆盖（见 §4-W1）。

**S6｜Angle → 角度环**

- 证据：`px4-parameters.xml` 的 `MNT_RC_IN_MODE`：`0=Angle`、`1=Angular rate`（即遥控云台输入：角度 / 角速率）。
- 现有译文：`角度环`｜建议译文：`角度`
- 理由：这里没有任何「环（loop）」的概念；「环」是作者按 PID 语境想当然加的，和 `glossary.ts` 里 `angle: '角度'` 直接冲突。

**S7｜词级替换产出半英半中（实测 32 条）**

实测（按 `glossary.ts:nameZh` 原样复现）——这些输出会原样进 UI：

```text
Pitch Error notch filter index          => 俯仰 Error 陷波滤波索引
Roll Error notch filter index           => 横滚 Error 陷波滤波索引
Mount roll angle when in neutral position   => Mount 横滚角度 when neutral 位置
Mount pitch angle when in retracted position => Mount 俯仰角度 when retracted 位置
Pitch axis rate controller error frequency in Hz => 俯仰轴速率控制器 error 频率 Hz
Accelerometer error threshold           => 加速度计 error 阈值
Altitude error maximum                  => 高度 error 最大
Enable screen                           => 启用 screen
Loiter braking acceleration             => 留待 braking 加速度
Loiter pilot angle max                  => 留待 pilot 角度最大
```

- 根因 1：`TERMS` 缺 `error / check / mount / neutral / retracted / screen / braking / pilot / when / above / after / before` 等高频词（实测 `names-all.json` 里未覆盖的高频词还有 `gate / glitch / bias / constant / extra / scaling / direction / size / hz / rpm / compensation / soft-iron / diagonal / terrain / slew / moving / wind / failure / configuring`）。
- 根因 2：只删了 `of/the/in/on/to/for/and/with/by/a/an/at/from/is/are/that/this/into/per` 这些虚词，`when/above/after` 类留在中文句里。
- 根因 3：`zhRatio` 阈值 25% 太低——`解锁 check`（实测 `Arming check`）中文占比 2/7≈29%，恰好过线，于是「半成品」被当成成品输出。
- 建议：补词 + 把阈值提到 60% + 增加「译文残留英文词」自检（白名单见 1.8）。本阶段仅记录，不改 `web/src`。

**S8｜词条堆叠：同义键连续命中（实测复现，语料暂未触发）**

- 实测：`TERMS.optical='光流'` 与 `TERMS.flow='光流'` 同时存在，`"Optical flow"` → `光流光光`；`"Optical flow position"` → `光流光流位置`。
- 现状：当前语料里是单词 `OpticalFlow`，暂未命中；一旦出现 `Optical flow` 就会产出重复词。
- 建议：`PHRASES` 增补 `optical flow → 光流`，并把 `optical` 改为 `光学`。

**S9｜批量产物覆盖人工校准（流程级风险）**

- 代码事实：`enumZh()` 先查 `ZH_ENUMS`（批量产物）再查 `ENUM`（手写）；`nameZh()` 先查 `ZH_NAMES` 再查 `PHRASES`/`TERMS`。
- 后果：同事的 `params.zh.json` 会把本次 S1/S3/S4 的修正悄悄盖掉；第二阶段的审校必须把「生成物 vs 手写词典」做逐条 diff，并把差异当**回归**处理，而不是当新译文。
- 建议：`fixes.json` 应合并进 `params.zh.json` 本体（而不是靠手写词典兜底），并在 `scripts/build-i18n.mjs` 里加一条「生成物不得覆盖 ENUM 中已存在键」的校验。

### 2.2 【建议】

| # | 英文原文 | 现有译文 | 建议译文 | 理由 |
|---|---|---|---|---|
| M1 | filter（名词，如 `notch filter index`） | 滤波 | 滤波器 | 名词缺「器」：`陷波滤波索引` 不通 |
| M2 | home（`... above home`） | 返航点 | 起飞点 | home 是起飞时记录的点，不是「返航点」；实测 `Parachute min altitude in meters above home` → `…above 返航点` |
| M3 | limit | 限幅 | 限制 / 上限 | 限幅是 clipping，参数含义是「限制值」 |
| M4 | spool | 软启动 | 升速 | `MOT_SPOOL_TIME` 是转速爬升时间，与 soft start 无关 |
| M5 | Radio Controller | 遥控接收机 | 遥控设备（接收机） | controller ≠ receiver，现有译文把两类设备混为一个 |
| M6 | Landing Gear Wheel (137) | 起落架轮 | 带轮起落架 | 原意是「带轮子的起落架」，不是「起落架的轮子」 |
| M7 | Constant Min / Constant Max (137) | 恒定最小 / 恒定最大 | 恒定最小值 / 恒定最大值 | 漏量词 |
| M8 | TERMS `enabled2` | 启用 | 删除 | 伪造键，语料中不存在；且掩盖了「想写 enabled 两次」的意图 |
| M9 | TERMS `ordercoef` | 阶系数 | 删除或改 `order coefficient` | 伪词，`\b` 边界下不可能是真实英文 |
| M10 | PHRASES `'data '` | 数据 | 删除（或改 `data`） | 键带尾空格，`nameZh` 先 trim 再查，永远命中不了 |
| M11 | ENUM `NoChange_` | 不改变 | 删除 | 下划线是笔误，语料里没有 |
| M12 | ENUM `RangeFinder` 与 `Rangefinder` | 测距仪 / 测距仪 | 保留两键同值 | 大小写两键都要命中，非错误；但应注释说明 |
| M13 | ENUM `Rate` / `Acceleration`（语料 0 次） | 角速率环 / 加速度环 | 角速率 / 加速度（或删除） | 语料里根本不存在这两个枚举；「环」是凭空添加，且与 TERMS 冲突 |
| M14 | ENUM `Sum` / `Alarm` / `Critical` / `Emergency`（语料 0 次） | 总和 / 告警 / 严重 / 紧急 | 保留但标注来源 | 同上，属于无证据键（文档类文案里有，但不在枚举语料中） |
| M15 | Inverted / Reversed / invert | 反向 / 反向 / 反转 | 不变，写进规范 | 现状自洽（形容词「反向」、动词「反转」），但缺文档说明，第二阶段的「一致性」检查会误报 |
| M16 | Stabilize / stabilization / Stabilized | 自稳 / 增稳 / 增稳（新增） | 不变，写进规范 | ArduPilot STABILIZE=自稳、PX4 STABILIZED=增稳，是**有意**区分，不是不一致 |
| M17 | 组合罗盘枚举 | `横滚 90°, 俯仰 68°, 偏航 293°` | `横滚 90°，俯仰 68°，偏航 293°` | 走词级回退时不改标点，与手写条风格不一致（见规范 1.10-6） |
| M18 | `Guided` | 引导 | 引导（保留） | 官方资料亦作「引导模式」，本表定「引导」，需入规范避免被当漏译 |
| M19 | `Warn only` / `Warning` / `Alarm` | 仅告警 / 警告 / 告警 | 不变，写进规范 | 三词自洽，但「告警/警告」摆在一起很容易被第二阶段误判为不一致 |

### 2.3 `fixes.json` 覆盖范围

`data/i18n/zh/fixes.json` 共 **26 条 enums + 55 条 names（合计 81 条）**（含第一阶段对 L1 的修正，以及第二阶段对全量译文的修正），全部满足两个条件：(a) 属于 §1.9/§2.1 的确定性错误或 §1.8 白名单冲突；(b) 已在语料中核实键名（`names` 的 24 个键全部在 `names-all.json` 中逐字命中，`enums` 中除 `Rate`/`Acceleration` 这类无证据键外均出现在 `enums-all.json`）。

其中 **7 条 enums 是新增键**（`IC Engine Choke`、`Angle`、`Landing Gear Wheel`、`Constant Min/Max`、`Radio Controller`、`Auto DO_LAND_START/…`）——这些词 L3 里根本没有，界面显示的是 L1 的错译，只能靠往 JSON 里补键才修得掉。

刻意**没有**放进 fixes 的：`Altitude`、`Circle`（围栏/模式同形异性，见 S5 与 §4-W1）、`Turtle`、`FlowHold` 的 `Mode<X>` 系列（§4-W2/W3/W4）、以及所有属于「建议」级的措辞优化（M1–M19）——避免用增量文件去悄悄改变尚未确认的口径。

---

## 3. 第二阶段：全量审校（2003 条）

### 3.0 范围、口径与方法

- **审校基数**：`data/i18n/zh/params.zh.json` 的 2003 条全量（enums 1278 + names 725），键名与 `enums-all.json` / `names-all.json` 双向核对：**无一条多余键，也无一条错键**。
- **与第一阶段的关系**：L3 只存 L1（手写词典 + 模板规则）没有覆盖的差集，所以 L1 的错译不会被 L3 顺手修好——例如 `IC Engine Choke`、`Landing Gear Wheel`、`Angle` 在 L3 里根本没有键，界面显示的仍是 L1 的「油机关风门 / 起落架轮 / 角度环」。本阶段把这些一并写进 `fixes.json`。
- **方法**（三类互补）：
  1. **通读**：725 条 names 按频次降序全读；1278 条 enums 按「含空格 513 条 + 纯单词已译 400 条 + 硬件专名 365 条」分段全读。
  2. **机械扫描**（可复现）：数字集合比对、单位符号集合比对、汉字之间空格、中文旁半角标点、译文残留英文（非白名单）、译文==原文、句末标点。
  3. **锚点比对**：以 §1 的 70 个权威术语为锚，反查「译文里没出现应有中文」的条目，人工判读后归并为冲突对。
- **总体判断**：这一版**质量明显高于预期**。缩写没有被误译（GPS/EKF/RTK/DShot/PX4/MAVLink/DO_JUMP 全部保留原文），半角标点 0 处，`en==zh` 的 379 条**全部属于**「硬件专名/协议名/波特率组合」应当保留原文的情形，没有一条是漏译，也没有一条译文里残留本应翻译的小写英文词（扫描命中的 11 处 `can` 均为 CAN 总线）。问题集中在**术语口径、少量固件语义、单位符号与中文行文**。

### 3.1 术语不一致（冲突对全表）

| 英文 | 冲突对（条数） | 建议裁决 | 说明 |
|---|---|---|---|
| loiter | 留待 5 / 悬停 0 | **待裁决**（§4-W7） | 文件内一致，与 §1 规范冲突；docs 背书「留待」 |
| home | 返航点 11 / 起飞点 0 | 起飞点（§4-W8） | 「返航点」把它说成一个可配置目标；实际是起飞时记录的原点 |
| yaw | 偏航 21 / 航向 16 | **偏航** | 混用的 16 条：`Yaw measurement gate size`→航向测量门限、`Yaw measurement noise (rad)`→航向测量噪声、`SITL vicon yaw error`→航向误差、`Yaw behaviour during missions`→任务期间的航向行为、`EKF-GSF yaw estimators`→航向估计器… |
| gyro | 陀螺仪 1 / 陀螺 5 | **陀螺仪** | `Gyro2 ID`→陀螺 2 ID、`Second/Fourth Gyro bias`→陀螺 2/4 零偏 |
| neutral | 中位 6 / 中立 2 | **中位** | `Neutral`→中立、`All Channels neutral…`→全通道中立；同文件 `Neutral PWM`→中位 PWM |
| glitch | 跳变 10 / 跳点 2 | **跳变** | 仅 GPS 两条用「跳点」 |
| scaling | 比例系数 8 / 轴比例 6 | **比例系数** | `Accelerometer2/3 scaling of X/Y/Z axis`→加速度计 N X/Y/Z 轴比例 |
| expo | 曲线 3 / 曲线指数 1 | **曲线** | `DDFP Tail Rotor Thrust Curve Expo`→尾桨推力曲线指数 |
| gate size | 门限 5 / 门限大小 1 | **门限** | `Airspeed measurement gate size`→空速测量门限大小 |
| A-tail | A 型尾翼 1 / A 尾翼 2 | **A 型尾翼** | `Left/Right A-tail`→左/右 A 尾翼 |
| arm/disarm 组合 | 解锁/上锁 1 / 解锁或上锁 1 | **解锁/上锁** | `ArmDisarm` vs `ArmOrDisarm` 是同一族枚举 |
| size | 大小 9 / 尺寸 3 | 名词统一「大小」，几何尺寸用「尺寸」 | `Deck Size`→甲板尺寸、`model diagonal size`→模型对角尺寸 |
| avoidance | 避障 15 / 避让 2 | 保持，但写进规范 | 障碍物类=避障，ADS-B 类=避让（现状恰好正确） |
| compass / magnetometer | 罗盘 / 磁罗盘 14 | 内部自洽，规范待对齐（§4-W10） | 同一器件两种叫法，但映射稳定（compass→罗盘，magnetometer→磁罗盘），不影响可用性 |
| limit / limiter | 限制 6 / 限幅 3 | 保持，写进规范 | 限幅=clipping（`Pseudo-inverse with output clipping`）、限制=limit |
| airborne | 起飞 1G 3 / 起飞后加速度 3 | **空中**（不表示起飞） | `Airborne1G/2G/4G` 是 ADSB 空中状态等级 |

### 3.2 【严重】技术错译 / 硬件专名 / 单位

| 编号 | 英文原文 | 现有译文 | 建议译文 | 理由 |
|---|---|---|---|---|
| S9 | `Wind coefficient down` | 下垂风系数 | 向下风系数 | `BARO1_WCF_*` 是气压计风系数（`Wind coefficient enable`），down 是**方向分量**；「下垂」把它读成了实体下垂 |
| S10 | `Piro Comp Enable` | 洗航补偿启用 | 原地旋转补偿启用 | 参数 `ATC_PIRO_COMP`，「Pirouette compensation」（直升机原地自转时的补偿）；「洗航」不成词 |
| S11 | `Nr. electrical poles` | 电极对数 | 电机极数 | `SERVO_FTW_POLES` 文档写「Number of motor electrical poles」；电极(electrode)≠磁极，且 electrical poles 是极数不是极对数（同文件 `BLHeli Motor Poles`→电机极对数，用法不同） |
| S12 | `UPFLOW` | 上行流 | UPFLOW | `FLOW_TYPE` 第 8 项是光流传感器型号（与 PX4Flow/CXOF/Pixart 并列）；译成「上行流」后用户在型号下拉里完全对不上硬件 |
| S13 | `Enabled Auto DO_LAND_START/DO_RETURN_PATH_START or RTL` | 启用：自动（起飞点/返航路径）或 RTL | 启用：自动（开始降落航线/开始返航路径）或 RTL | `DO_LAND_START`=开始执行降落航线、`DO_RETURN_PATH_START`=沿返航路径返回，都**不是「起飞点」**；两个命令被压成两个名词，用户看不出飞机会做什么。同类 L1 键 `Auto DO_LAND_START/DO_RETURN_PATH_START or RTL` 同错 |
| S14 | `Altitude and Polygon` / `Circle and Polygon` | 高度与多边形 / 绕圈与多边形 | 高度围栏与多边形围栏 / 圆形围栏与多边形围栏 | `FENCE_TYPE`（`data/apm.pdef.xml`：1=Altitude、2=Circle、4=Polygon）里 Circle 是**圆形围栏**、Altitude 是**高度围栏**；「绕圈与多边形」在围栏下拉里读不通 |
| S15 | `Acro Yaw deg/s` / `GPS Hz` | 特技偏航角速率 / GPS 频率 | 特技偏航角速率（deg/s）/ GPS 频率（Hz） | **单位符号被删**。全表 2003 条里只有这两条丢了单位；`deg/s`、`Hz` 是判断量纲的唯一线索 |

### 3.3 【建议】其他问题

| 编号 | 英文原文 | 现有译文 | 建议译文 | 理由 |
|---|---|---|---|---|
| M23 | `Yaw measurement gate size` 等 16 条 | 航向… | 偏航… | yaw=偏航、heading=航向，见 §3.1 |
| M24 | `Gyro2 ID` / `Second Gyro bias` 等 5 条 | 陀螺 2 ID / 陀螺 2 零偏 | 陀螺仪 2 ID / 陀螺仪 2 零偏 | 与 `gyroscope→陀螺仪` 统一 |
| M25 | `Neutral` | 中立 | 中位 | 与 `Neutral PWM→中位 PWM`、`Board mounting trim→板安装中位` 统一 |
| M26 | `GPS Glitch` / `GPS glitch radius gate size (m)` | GPS 跳点 / GPS 跳点半径门限（m） | GPS 跳变 / GPS 跳变半径门限（m） | 与其余 10 条 glitch=「跳变」统一 |
| M27 | `Accelerometer2/3 scaling of X/Y/Z axis`（6 条） | 加速度计 2 X 轴比例 | …轴比例系数 | scaling=比例系数（同文件 `MAG1 Scaling factor`→比例系数） |
| M28 | `DDFP Tail Rotor Thrust Curve Expo` | 尾桨推力曲线指数 | 尾桨推力曲线 | expo 全表其余 3 条都译「曲线」 |
| M29 | `Left/Right A-tail` | 左/右 A 尾翼 | 左/右 A 型尾翼 | 与 `A-Tail→A 型尾翼` 统一 |
| M30 | `ArmOrDisarm` | 解锁或上锁 | 解锁/上锁 | 与 `ArmDisarm` 统一 |
| M31 | `Airspeed measurement gate size` | 空速测量门限大小 | 空速测量门限 | 「大小」是 `size` 的字面残留；门限本身已含「大小」义 |
| M32 | `Airborne1G/2G/4G` | 起飞 1G / 2G / 4G | 空中 1G / 2G / 4G | airborne=在空中，不是起飞；同族 `airborne with <1g acceleration` 译「起飞后加速度」也不妥 |
| M33 | `Ceiling` | 上界 | 顶部 | `SURFTRAK_MODE` 的可选值是 Ground / Ceiling（跟踪地面还是跟踪顶部），「上界」不是面 |
| M34 | `Drop` | 丢弃 | 投放 | `THROW_TYPE`：0=Upward Throw（向上抛飞）、1=Drop（被投放/落下），不是「丢弃」 |
| M35 | `ShowSlips` | 显示打滑 | 显示滑移 | AP_Scheduler 的 slips 指任务错过时限，「打滑」是字面误译 |
| M36 | `Compass per-motor1..4 X/Y/Z`（12 条） | 罗盘 电机 1 干扰 X | 罗盘电机 1 干扰 X | **汉字之间夹空格**（全文 21 处，其余 9 处见 M37） |
| M37 | `SITL vicon position glitch Down/East/North`、`…on vehicle in Down direction` 等 9 条 | SITL Vicon 位置跳变 下 / SITL Vicon 在载具上的位置 下方向 | SITL Vicon 位置跳变（下）/ SITL Vicon 载具上位置（下方向） | 汉字之间夹空格 + 裸方向词 |
| M38 | `Range in which sample is accepted` | 采样被接受的取值范围 | 采样接受范围 | 被动句 + 冗余，典型机翻腔 |
| M39 | `Mount pan/yaw angle when in neutral position`、`Mount yaw/pan angle when in retracted position`、`Stabilize mount pan/yaw angle`、`Stabilize mount2 pan/yaw angle` | 云台中位时的横移/偏航角度 等 | 云台中位时的水平旋转/偏航角度 等 | pan 是**绕垂直轴旋转**（与 yaw 同义），「横移」是平移，云台不会横移 |
| M40 | `Linearize Swash 2 Servos` / `Linearize Swash Servos` | 线性化 2 舵机斜盘 / 线性化斜盘舵机 | 斜盘 2 舵机线性化 / 斜盘舵机线性化 | 中文语序：「线性化」的宾语是舵机，不是斜盘 |
| M41 | `Disable CrashDump Arming check` | 禁用崩溃转储解锁检查 | 禁用崩溃转储的解锁检查 | 四个名词连排产生歧义（可能读成「禁用崩溃/转储解锁/检查」） |
| M42 | `ADSB stream rate to ground station` | ADS-B 数据流到地面站的速率 | ADS-B 到地面站的数据流速率 | 语序：被修饰的是「数据流速率」 |
| M43 | `KalmanFilter` | 卡尔曼滤波 | 卡尔曼滤波器 | 名词应为「滤波器」（同 `Moving Median Filter→滑动中值滤波` 也少一个「器」） |
| M44 | `Beacon origin's altitude above sealevel in meters` / `Follow offsets in meters down` | …（米） | …（m） | 单位口径不一：长度有的保留符号（`（cm）`、`（m）`），有的写成汉字（米）；时间统一写成汉字（毫秒/秒）。建议**数值后一律用符号** |
| M45 | `Shallow (45deg)` / `Steep (72deg)` / `use same tolerance to auto rotate 45 deg rotations` | 平缓（45°）/ 陡峭（72°）/ 对 45° 旋转… | 可接受，但需统一 | 3 条把 `deg` 改写成 `°`，其余 `deg/s` 保留；改写本身没错，错在只有 3 条改写、2 条丢失 |
| M46 | `25/45/65/80 degrees half cone angle.` 等 13 条 | 25° 半锥角 | 保留句末句号或全表统一省句号 | 原文带句号的 13 条译文把句号删了，其它长句译文保留了「。」 |
| M47 | `INS(INertial Sensors - accels & gyros)` / `Enabled-Dynamic` / `Collision Avoidance Behavior - Warn` | INS（惯性传感器 - 加速度计与陀螺仪）等 | 用「、」或全角「—」 | 中文句子里的半角连字符（3 类）读起来像减号 |
| M48 | `Rate gyro bias stability (rad/s/s)` | 角速率陀螺零偏稳定性 | 角速率陀螺仪零偏稳定性 | 同 M24 |

### 3.4 缩写 / 硬件专名（结论：几乎全部正确）

- 应当保留原文的 379 条里，抽查 `GPS/RTK/PDOP/HDOP/EKF/EKF3/AHRS/DCM/IMU/DShot/BLHeli/MAVLink/DroneCAN/UAVCAN/CAN/I2C/UART/SBUS/CRSF/MSP/NMEA/RTCM/NTRIP/PPK/DO_JUMP/RTL/AUTO/VTOL/OSD/PPK/RSC/UAO/ATI/FFT` 全部保留，**没有任何一条被译成中文**（`GPS 卫星定位`、`惯性测量单元` 之类的错误一律没有出现）。
- 唯一反例是 **S12 `UPFLOW`→上行流**：它被当成普通英文词译掉了，而它在 `FLOW_TYPE` 里是传感器型号。
- `1Khz/50hz/1000hz`→`1kHz/50Hz/1000Hz` 的大小写归一化是对的（不改变数值）。

### 3.5 漏译（结论：无）

- `en==zh` 379 条逐条过目：全部为硬件专名、协议名、`PWM 100 Hz` 之类组合、`IMU 1`、`Band 7`，属于「应当保留原文」。
- 译文残留英文小写词扫描（`when/above/after/set/size/error/mode/…`）命中 11 处，逐条核实**全部是 CAN 总线的 `CAN`**，无一条真漏译。

### 3.6 中文不通（结论：整体通顺，问题集中在空格与被动句）

- **汉字之间夹空格 21 处**：`Compass per-motor*`（12）+ `SITL Vicon …`（9），见 M36/M37。这是本批唯一的**系统性排版缺陷**。
- 机翻腔仅 2 处：`采样被接受的取值范围`（M38）、`判定是否在移动的静止阈值`（建议改「判断是否在移动的静止阈值」）。
- 长句（`Return to a closest safe point…` 等 6 条 RTL 目标说明）行文流畅，术语与缩写处理正确，**没有**出现「的的」「被…所」「进行…的处理」这类典型机翻痕迹。

### 3.7 与文档 / 门禁的一致性（给 lead 的流程建议）

| 编号 | 现象 | 建议 |
|---|---|---|
| M49 | `docs/I18N.md` 写「约 210 条 + 12 条正则 / 210 余条术语」，实测 L1 是 188 条 ENUM、277 条 TERMS、19 条 PHRASES、14 条正则 | 更新文档数字，否则评审会误判覆盖面 |
| M50 | `docs/I18N.md` §2 把 `RC` 列入「一律保留原文」，但 L1 `rc→遥控`、L3 `RC AUX 1→遥控辅助 1` 都在译 | 二选一并写死；建议**保留 RC 原文**（与 `RC 10`、`RC 5` 现有译法一致才不会再分叉） |
| M51 | `scripts/check-i18n.mjs` 的 `BANNED` 只扫 `Object.values(ENUM)`，不扫 L3 与参数名 | 第二阶段的问题恰好都在 L3；建议把黑名单校验改成同时扫 `ZH_ENUMS`/`ZH_NAMES` 与 names 侧，并把本次的 `留待/游荡/洗航/下垂` 加进名单 |
| M52 | 黑名单已含「互锁」，而 §1 规范原来写「电机互锁」 | 已改为「电机联锁」，L3 现有译文「电机联锁」正确 |
---

## 4. 待确认（不放进 fixes.json）

| 编号 | 条目 | 问题 | 待确认事项 |
|---|---|---|---|
| W1 | `Altitude` / `Circle` / `Polygon` | 围栏几何 vs 飞行模式同形异性 | 是否允许按「参数名 + 值」做语境覆盖？技术上 `enumZh(en)` 只有单参数，需改签名（本阶段不动 `web/src`） |
| W2 | `Turtle`（语料 1 次） | ArduCopter 翻转自救模式，中文社区叫「翻正」「乌龟模式」都有 | 与飞手确认现场叫法 |
| W3 | `FlowHold`（语料 4 次） | 光流悬停 / 光流定高 皆有人用 | 需确认 ArduCopter FlowHold 是否含定高（无测距时不含） |
| W4 | `ModeLoiter` / `ModeAuto`…（语料 9 条） | 建议加一条模板规则 `Mode(\w+) → 切换到<对应模式>模式` | 需先把 §1.1 的模式表变成可查表 |
| W5 | `centi-sec` | 单位白名单里保留原文，但中文用户难懂 | 保留 `centi-sec` 还是注为「0.01 秒」 |
| W6 | `Guided` 用「引导」还是「引导模式」 | 影响 §1.1 与 ENUM 一致性 | 与前端文案负责人确认 |
| W7 | `Loiter` / `ModeLoiter` / `留待`（L3 5 条 + L1 4 处） | L1 与 L3 一致用「留待」，`docs/I18N.md` 背书；审校意见为「悬停」 | lead 拍板。采纳后需同步：`docs/I18N.md` §1、`vehicleMode.ts` 的 `PX4_AUTO_ZH[3]`、L1 ENUM/TERMS、L3 5 条 |
| W8 | `home` → 返航点（11 条） | 与 §1 规范的「起飞点」冲突；但「返航点」在日常说法里也讲得通 | 是否接受「返航点」？若驳回，11 条要一起改（含 `IncludeHome`/`DoNotIncludeHome`） |
| W9 | `magic` → 魔术 | PX4 某模式枚举里的 `magic`，原文本身是占位/开发词 | 是否保留原文（`magic`）而不译 |
| W10 | compass / magnetometer | L3 稳定映射为 compass→罗盘、magnetometer→磁罗盘（14 条） | 规范是改「磁罗盘」还是保留「磁力计」？现状可用，仅口径问题 |
| W11 | `Turtle` → 龟模式（3 条） | Betaflight 中文社区说「乌龟模式」，ArduPilot 文档义为翻正 | 定「翻正」还是「乌龟模式」 |
| W12 | `FlowHold` → 光流定点 | 与 §1 规范的「光流悬停」冲突；FlowHold 只保位置不保高度，「定点」更准确 | 建议把规范改成「光流定点」，请确认 |

---

## 5. 附录：本次复现所用的实测输出

```text
nameZh("Loiter mode options")                 => 留待模式选项
nameZh("Loiter maximum acceleration")         => 留待最大加速度
nameZh("Optical flow")                        => 光流光光      # 词条堆叠（当前语料未触发）
nameZh("Mount roll angle when in neutral position") => Mount 横滚角度 when neutral 位置
nameZh("Rangefinder scaling")                 => 测距仪 scaling
nameZh("Airspeed measurement gate size")      => Airspeed measurement gate size  # 未达 25% 阈值，整句保留英文
enumZh("Loiter")                             => 留待
enumZh("QLoiter")                            => 垂起留待
enumZh("IC Engine Choke")                    => 油机关风门
enumZh("Angle")                              => 角度环
enumZh("Landing Gear Wheel")                 => 起落架轮
enumZh("Roll 90°, Pitch 68°, Yaw 293°")      => 横滚 90°, 俯仰 68°, 偏航 293°
```

覆盖率实测：1917 条枚举中，手写词典 + 编号模板 + `KEEP_AS_IS` 共覆盖 **233 条**，其余 1684 条走 `nameZh` 词级回退（其中 88 条因中文比例不足整句保留英文）。这就是第二阶段「漏译/中文不通」的主要来源。

### 5.1 第二阶段扫描结果（可复现口径）

对 2003 条各跑一遍机械扫描，命中数与判读结论：

| 扫描项 | 命中 | 判读 |
|---|---|---|
| 译文 == 原文 | 379 | 全部为硬件专名 / 协议名 / 波特率组合，**不是漏译** |
| 汉字之间夹空格 | 21 | 全部要修（M36/M37） |
| 译文残留英文小写词（非白名单） | 11 | 全部是 CAN 总线，**误报** |
| 译文残留中文标点旁的半角标点 | 0 | 无问题 |
| 数字集合不一致 | 36 | 全部是序数改数字（`First→第 1`、`Two PWMs→2 路 PWM`），**正确** |
| 单位符号丢失 | 2 | `deg/s`、`Hz`（S15） |
| 单位写成汉字（`米`/`秒`/`毫秒`） | 10 | 口径不一（M44） |
| 原文有句号、译文丢失 | 13 | 排版不一致（M46） |
| 应译而未译 | 0 | — |
| 缩写被译成中文 | 1 | `UPFLOW→上行流`（S12，型号名） |

锚点比对（70 个权威术语）产出 17 组同词异译候选，人工判读后保留 16 组进 §3.1，剔除 1 组（`ground→地面`，属语境差异：`to the ground` 就是「到地面」）。

## 6. 第二阶段小结

- 这一版可以**直接用**：2003 条里没有一条漏译、没有一条被改坏的数字，缩写纪律执行到位。
- 需要动手的只有 81 条（26 enums + 55 names），其中 7 条【严重】是真错（S9–S15），其余是术语口径与行文。
- 三个系统性问题（建议按此顺序处理）：
  1. **术语口径未落文**：yaw/gyro/neutral/glitch/scaling/expo/size 七个词各有两个译法，根因是没有一份可查询的权威表 → 本报告 §1 可直接当那份表用。
  2. **单位与符号纪律**：长度、时间是「符号」还是「汉字」没有约定，导致 `（cm）` 与 `（米）` 并存、`deg/s` 直接被删。
  3. **L1 与 L3 的分工失配**：L3 只覆盖差集，L1 的错译永远不会被 L3 修到；而 L3 的优先级又高于 L1 —— 修 L1 只能靠往 L3 里补键（本次 fixes 已按此处理 7 条）。

# px4_review 黄金夹具（pyulog 独立参考）

本目录是 px4_review（PX4 ULog 飞行回顾）的黄金回归夹具：3 份真实 PX4 日志 + 用本机 pyulog（Flight Review 同款 ULog 解析库）
独立重算的参考输出 + 比较容差/口径说明。Rust 实现位于 crates/logtools/src/px4_review.rs；测试位于
crates/logtools/tests/px4_review_golden.rs（10 个集成测试）与 px4_review.rs 内 #[cfg(test)] mod tests（11 个合成单测）。

## 1. 文件清单

- logs/sample.ulg（4,053,364 B）：旧固件 PX4 样例，来自仓库 data/logs/sample.ulg
- logs/px4-log40.ulg（4,665,335 B）：2026 新固件实飞（无 GPS），来自仓库 data/logs/px4-log40.ulg
- logs/px4-log11.ulg（3,998,783 B）：2026 带 GPS 实飞，来自仓库 data/logs/px4-log11.ulg（与 QGC Logs 的
  log_11_2026-6-8-10-36-28.ulg 同源同大小）
- golden.json：参考元数据 + 日志 SHA-256/来源 + 9 个 case 的期望值
- reference.py：生成 golden.json 的独立 pyulog 参考脚本（与仓库 .tmp/px4_reference.py 相同，SHA-256 见下）
- README.md：本文件

三份日志合计 12,717,482 B（≈12.13 MiB，≤15 MB）；单文件均 < 6 MB。只读复制，未修改原日志。
reference.py 的 SHA-256：C354071BE26EA44B74FDDD803AC20632066366E5079A8343F485EC81A795CD07。

## 2. 参考来源与生成方式

- 参考库：本机 Python 的 pyulog 1.2.4（Flight Review 同款 ULog 解析库；python -c "import pyulog"）。
- 参考脚本：reference.py 只依赖 pyulog + Python 标准库，按 .tmp/px4_review_spec.md 与 lead 确认后的口径
  （modes 分源分表、failsafe 优先 vehicle_status.failsafe、actuator_motors 过滤 NaN 通道、X/X_0 别名、
  log.start_s 用 time_range 而非 pyulog start_timestamp 等）独立计算 summary / modes / checks severity /
  charts 采样 / events.text；不读取也不复制 Rust 实现输出。
- 生成命令（仓库根目录执行）：
    python .tmp/px4_reference.py
  或（在任意目录）：
    python crates/logtools/tests/fixtures/px4_review/reference.py
- golden.json 的 generated_at 为生成时刻（UTC），仅作记录，不参与断言。
- 比较命令：
    cargo test -p logtools --lib px4_review
    cargo test -p logtools --test px4_review_golden
- 说明：audit（px4-audit-dev）另用独立参考脚本覆核了 3 份夹具日志 + 4 个时间窗 + 8 份额外 QGC 日志 + 16 个边界用例，
  summary/modes/checks/events/charts 逐项 0 差异；额外 QGC 日志因体积/数量未纳入本目录夹具。

## 3. 夹具日志（SHA-256 / 来源）

| 文件 | 大小(B) | SHA-256 | 来源与特征 |
| --- | ---: | --- | --- |
| sample.ulg | 4,053,364 | 81952e6059bc095717e7911c010e07f85749d6b04d332a5ffc51575a3fd0a558 | data/logs/sample.ulg；旧固件 15 topics；无 battery/GPS/RC/land_detected/actuator_armed/IMU status；有 commander_state、estimator_status.vibe、sensor_combined；actuator_outputs 为 PWM 900us（8 通道 pct 全 0）；4 个 dropout + 4 条 [sensors] error 文本 |
| px4-log40.ulg | 4,665,335 | aa8a7d74be8573a4c1d50cb0297299453d3e888dc40ebb0accfdabea94f92fd5 | data/logs/px4-log40.ulg；2026 新固件 76 个逻辑 topic（101 个订阅实例）；无 GPS；无 commander_state（走 vehicle_status.nav_state + nav_state_timestamp 新表）；多实例 estimator_status_0/_1、vehicle_imu_status_0/_1、actuator_outputs_0..2；EKF 的 vel/tas/hagl/beta ratio 全 NaN；voltage_cell_v 全 0（cell_count=4） |
| px4-log11.ulg | 3,998,783 | 25befc8e109eecbb799246bc3f39602d6b8598b95ba1e86c9445326511a3c893 | data/logs/px4-log11.ulg（与 QGC log_11_2026-6-8-10-36-28.ulg 同源）；2026 带 GPS 实飞，73 个逻辑 topic（123 个订阅实例）；GPS fix_type=4、21..24 sats；commander_state=POSCTL；多实例 estimator_status_0..3、vehicle_imu_status_0/_1、actuator_outputs_0/_2；vehicle_imu_status 无 gyro_clipping 字段；执行器饱和/不均衡与 EKF mag ratio 触发 warn |

SHA-256 与大小已写入 golden.json 的 logs 字段；测试会断言夹具文件大小与 golden 一致（SHA 供人工/审计复核）。

pyulog 文件头 start_timestamp 与 Rust 口径 time_range_us（全部 data_list timestamp>0 的 min/max）不同（故不能混用）：

| 文件 | pyulog start_timestamp(s) | time_range_start_s（ours/golden） | time_range_end_s |
| --- | ---: | ---: | ---: |
| sample.ulg | 112.500176 | 2.069758 | 181.493506 |
| px4-log40.ulg | 613.391696 | 0.181663 | 726.126991 |
| px4-log11.ulg | 1434.392490 | 1405.708772 | 1468.124471 |

sample.ulg 的 time_range 起于 2.069758s 是因为旧固件 commander_state.timestamp 全为 2069758us（stale 时间戳）；
log40 起于 0.181663s、log11 起于 1405.708772s 是因为存在早期（boot/参数导出阶段）带时间戳的消息。
规格规定 log.start_s/end_s = lf.time_range_us()/1e6，本实现与 golden 均按此。

## 4. golden.json 结构与 9 个 case

顶层：schema=1, kind="px4_review_golden", generated_at, reference{library, library_version, script, method,
tolerances{abs=1e-6, rel=1e-9}, notes[]}, logs{文件名: {sha256,size,source,description,pyulog_start_timestamp_s,
time_range_start_s,time_range_end_s,unique_topics,instances,logged_messages,dropouts}}, cases[]。

cases（每项 {name, log, params, max_points, expected}）：

1. sample_full：sample.ulg，整段
2. sample_window_120_170：sample.ulg，time_start_s=120, time_end_s=170
3. sample_clipped_0_150：sample.ulg，time_start_s=0（被夹到日志起点 2.069758）, time_end_s=150；clipped=true
4. log40_full：px4-log40.ulg，整段
5. log40_window_620_720：px4-log40.ulg，620..720
6. log40_window_620_720_max200：px4-log40.ulg，620..720，max_points=200（抽稀）
7. log40_only_end_650：px4-log40.ulg，仅 time_end_s=650（起点取日志起点）
8. log11_full：px4-log11.ulg，整段
9. log11_window_1435_1462：px4-log11.ulg，1435..1462

expected 字段：
- log：kind/start_s/end_s/duration_s/info{sys_name,ver_hw,ver_sw}/topics/param_count（pyulog 可独立得到的子集；
  records 与 parse 五项由测试用 logparse 断言：records == lf.record_count()、parse 全 0）
- window：start_s/end_s/duration_s/whole/requested_start_s/requested_end_s/clipped（键集合精确一致）
- summary：全部 19 个顶层键与嵌套块（battery/actuators/vibration/ekf/gps/rc/cpu/events）键集合精确一致 + 数值容差
- modes：[{name,code,start_s,end_s,duration_s}]
- checks：[{id,severity}] × 12（固定顺序；title/message/detail 文本由 Rust 生成，测试断言非空/中文/含关键数值 token）
- events：{text: [{t_s,level,message}], summary: {text_total,text_errors,text_warnings,failsafe_triggered}}
- charts：10 组，每组 null 或 {len, t_first, t_last, indices, series{列名: 采样值}, null_series[整列为 null 的列],
  labels?, unit?}。len=抽稀后长度；indices=抽稀下标（idx_i=i*(n-1)/(max_points-1) floor）；series 的值按 indices 采样；
  for ekf 用 "ratios.pos" 等点路径、channels 为二维（每通道采样值列表）；null_series 用 "ratios.mag" 等路径。
  测试额外断言：同一 chart 内所有数组长度 == len 且 t_s 严格递增、非有限值位置为 null、labels/channels 数一致。

## 5. 容差与比较规则

- 浮点：|actual-expected| <= abs + rel*|expected|，abs=1e-6，rel=1e-9（log/时间/数值均适用；时间由整数 µs 计算，
  误差远小于 1e-6）。
- 整数（sample_count/channels/cells/code/fix_types/over_one/non_finite_samples 等）：精确相等。
- 字符串/布尔/null/数组长度/对象键集合：精确。
- JSON 有限性：对输出 serde_json::to_string 后再 from_str 必须成功（裸 NaN/Infinity 会失败）、递归检查所有 Number finite。
  注意：serde_json 未开 float_roundtrip 时 f64 往返可差 1 ULP（如 alt_m -0.09862809628248215 -> ...216），
  因此 round-trip 比较用 abs=1e-9, rel=1e-12 容差而非 Value 精确相等；模块输出不变、golden 不为此重算。
- 抽稀不改变 summary/checks：测试对默认/max_points=200/max_points=2000 的 summary/checks 断言一致。

## 6. 关键期望值摘要（golden 实测）

| 项 | sample.ulg | px4-log40.ulg | px4-log11.ulg |
| --- | --- | --- | --- |
| window | 2.069758..181.493506（179.423748s） | 0.181663..726.126991（725.945328s） | 1405.708772..1468.124471（62.415699s） |
| log.topics / records / params | 15 / 64645 / 493 | 76 / 78259 / 1122 | 73 / 70564 / 1049 |
| armed_s / flight_s | 0.0 / null | 111.741697 / 110.599370 | 32.754027 / 31.158119 |
| max/min altitude (m) | -0.093522 / -0.107449 | 0.643931 / -0.160795 | -12.136797 / -16.705351 |
| max horizontal speed / distance | 0.0 / 0.0 | 0.973908 / 18.166192 | 1.484591 / 10.698808 |
| max climb / sink (m/s) | -0.057836 / 0.213551 | 0.455030 / 0.400445 | 0.228793 / 0.362428 |
| battery 最低总压/最高总压（cells） | null | 13.721884 / 16.963961（cells=0；min_cell=null；估算 4S→3.43V） | 13.521003 / 15.867893（cells=0；估算 4S→3.38V） |
| battery 消耗/最大电流/最大功率 | null | 1088.157mAh / 48.953A / 693.607W | 252.545mAh / 52.062A / 719.058W |
| battery remaining start→min | null | 100.0 → 31.784% | 70.937 → 45.707% |
| actuators source/unit/channels | actuator_outputs / pwm_us / 8 | actuator_motors / normalized / 4 | actuator_motors / normalized / 4 |
| actuators max/mean/imbalance/sat% | 0/0/0/0 | 81.477/55.349/6.076/0 | 100.0/59.384/22.479/12.130 |
| vibration source | estimator_status | vehicle_imu_status_0 | vehicle_imu_status_0 |
| vibration accel_clip/gyro_clip/accel_metric/vibe | null/null/null/0.0 | 0/0/6.463/null | 0/null/5.287/null |
| vibration accel_rms/accel_max/gyro_max | 9.704/14.150/3.287 | 9.947/23.754/1.762 | 10.192/57.450/3.669 |
| EKF source / max_ratio(field) / nonfinite / over_one | estimator_status / 0.0(pos) / 0 / [] | estimator_status_0 / 0.108461(pos) / 565 / [] | estimator_status_0 / 4.685301(mag) / 0 / [mag] |
| GPS | null | null | fix [4], sats 21..24 (mean 22.896), eph max 0.711, epv max 1.477, sample 67 |
| RC | null | input_rc, 18ch, rssi 45..46, lost=false, sample 225 | input_rc, 18ch, rssi 0..0, lost=false, sample 67 |
| CPU max/mean load, max RAM | 83.319/54.634/86.333 | 44.028/35.829/36.542 | 47.805/43.109/39.482 |
| events total/errors/warnings / failsafe_triggered | 8 / 4 / 4 / false | 11 / 0 / 4 / false | 7 / 0 / 1 / false |
| modes | MANUAL（commander 表；2.069758..181.493506，1 段） | OFFBOARD(14) 613.387969..716.438906 → AUTO_LAND(18) 716.438906..717.627121 → POSCTL(2) 717.627121..726.126991（3 段） | POSCTL(2) 1434.370789..1468.124471（1 段） |
| checks severity（按固定 12 id 顺序） | ok,info,error,info,ok,ok,ok,info,warn,warn,ok,info | ok,ok,warn,warn,ok,ok,ok,info,ok,info,ok,info | ok,ok,warn,warn,ok,warn,warn,ok,ok,info,ok,info |

补充关键断言：
- sample.ulg：actuator_outputs unit=pwm_us；noutputs=8；pct=clamp((900-1000)/10,0,100)=0；8 通道全 0；attitude_tracking
  = error（RMS 5.40°、max 22.18°，6461 对；该旧样例为未解锁地面手带动，按口径用窗口内全部配对，属预期）；文本事件
  4 个 dropout(warn，文本 "dropout N ms"，时间/时长与 pyulog dropouts 一致) + 4 个 [sensors] error；CPU 83.3% → warn。
- log40：attitude_tracking=warn（RMS 1.32°、max 17.89°，解锁段 2235 对）；battery=warn（估算最低电芯 3.43V <3.5V）；
  EKF 的 vel/tas/hagl/beta 字段存在但全 NaN → summary ratios 为 null、chart 对应列全 null、non_finite_samples=565；
  actuator_motors control[4..11] 全 NaN → channels=4、有效通道数组无 null；failsafe_triggered=false（vehicle_status.failsafe
  全 0；failsafe_flags 的 mode_req_*/global_position_invalid 等不误报）。
- log11：GPS ok；EKF mag max=4.69 → warn（>1 且 ≤5）；执行器饱和 12.13% / 不均衡 22.48% → warn；battery 3.38V → warn；
  vehicle_imu_status_0 无 gyro_clipping 字段 → gyro_clip_total=null，但 accel_clip_total=0（accel_clipping 三轴存在）；
  sensor_combined 的 accel_rms/accel_max/gyro_max 独立计算；input_rc.rssi=0（字段存在）→ 0 而非 null。
- 时间窗：620..720 的 log40 在 720s 截断末段 POSCTL（end=720）；仅 time_end_s=650 → mode_count=1（OFFBOARD）；
  sample 请求 0..150 → clipped=true、start_s=2.069758；log11 1435..1462 内 EKF/执行器/文本均回到正常段。

## 7. 口径差异 / 对齐记录（重要）

1. modes 按 lead 确认分源分表，不照搬旧单一编号表：
   - commander_state.main_state：0 MANUAL,1 ALTCTL,2 POSCTL,3 MISSION,4 LOITER,5 RTL,6 ACRO,7 OFFBOARD,8 STAB,
     9 RATTITUDE,10 AUTO_TAKEOFF,11 AUTO_LAND,12 FOLLOW,13 PRECLAND,14 ORBIT,15 VTOL_TAKEOFF；未知 "mode N"。
   - vehicle_status.nav_state，format 含 nav_state_timestamp（v1.14+）→ 新表：0 MANUAL,1 ALTCTL,2 POSCTL,
     3 AUTO_MISSION,4 AUTO_LOITER,5 AUTO_RTL,6 POSITION_SLOW,10 ACRO,12 DESCEND,13 TERMINATION,14 OFFBOARD,
     15 STAB,17 AUTO_TAKEOFF,18 AUTO_LAND,19 AUTO_FOLLOW_TARGET,20 AUTO_PRECLAND,21 ORBIT,22 AUTO_VTOL_TAKEOFF,
     23..30 EXTERNAL1..8；未知 "mode N"。
   - 否则旧表（0..24，见模块头）：7 DESCEND,9 OFFBOARD,14 AUTO_PRECLAND,17..24 EXTERNAL1..8 等。
   所以 log40 的 14→OFFBOARD、18→AUTO_LAND、2→POSCTL；sample.ulg 的 commander_state 全 main_state=0 →
   单段 MANUAL（起于 stale 时间戳 2.069758s，止于 window.end）。
2. failsafe_triggered 优先且仅以 vehicle_status.failsafe（及可选 failsafe_and_user_took_over）任一非零为准；
   仅当 vehicle_status.failsafe 字段/主题缺失时回退 failsafe_flags，且排除 mode_req_*、auto_mission_missing、
   offboard_control_signal_lost、global_position_invalid(_relaxed)、home_position_invalid(_relaxed)。
   三份夹具日志 vehicle_status.failsafe 全 0 → false/ok（若按旧字面"failsafe_flags 任一字段"会把 log40 误报 true）。
3. voltage_cell_v 字段存在但全 0：cells=0、min_cell_voltage_v=null；battery 检查回退
   min_voltage_v / clamp(round(max_voltage_v/4.2),1,14) 估算串数（log40 13.72/4=3.43V；log11 13.52/4=3.38V）。
   不把 0V 当电芯；若未来日志电芯字段有效则 cells>0 且直接用实测 min_cell_voltage_v。
4. actuator_motors：只统计有任意有限 |v|>0.001 的通道；所有统计/曲线先过滤非有限值（log40/log11 → 4 通道）。
   sample.ulg 回退 actuator_outputs：max>2 → PWM µs：pct=clamp((v-1000)/10,0,100)；channels 取 noutputs 首值 8；
   900→0，故 8 通道全 0、unit=pwm_us。归一化 outputs（max<=2）→ v*100、unit=normalized。
5. 多实例命名：logparse 仅对多实例 topic 追加 _<multi_id>（单实例保持 base）。source 字段为实际 logparse 名：
   estimator_status_0（log40/log11 多实例）、vehicle_imu_status_0、actuator_motors、vehicle_gps_position、
   input_rc、actuator_outputs 等。pyulog 参考脚本同样按"多实例才追加"映射，source 对齐。
   log.topics 为逻辑 topic 数（多实例后缀归并）：sample=15、log40=76（101 订阅实例）、log11=73（123 订阅实例）；
   PX4 真实名字带数字后缀的 actuator_controls_0/_3 不归并（全 QGC 日志扫描仅见这两个）。
6. events.text：pyulog logged_messages 的尾部 \t 被 logparse cstr_lossy trim_end，参考脚本对齐 rstrip；
   logparse 将 ULog O（dropout）转成 warn 文本 "dropout <ms> ms"，参考脚本把 pyulog dropouts 并入事件
   （sample.ulg 4 个）。两套解析的 timestamp 完全一致。
7. 多实例 estimator_status 优先规则：Rust 候选 ["estimator_status", "estimator_status_0"]；单实例旧日志名
   estimator_status，多实例（log40/log11）取 _0（首实例），pyulog 参考同样取 multi_id 最小者。
   vehicle_imu_status 候选 ["vehicle_imu_status_0", "vehicle_imu_status"]；单实例日志（若出现）用 base 名。
8. 其它实现口径（窗口 µs 闭区间、ZOH、抽稀公式、0.25s 最近邻等距取较早、events.text 50 条优先级等）见
   crates/logtools/src/px4_review.rs 模块头注释；本 README 与模块头、golden 三者一致。

对齐过程中没有未解决的算法差异：初版参考曾因 pyulog 多实例 base 名（source 应为 _0）、事件尾部空白、
golden chart.len 误记全量长度而与 Rust 不一致，均为"参考脚本口径/结构"问题，已在 reference.py 修正；修正后
9 个 case 的 log/时间窗/summary/modes/checks/events/全部 chart 采样点逐项一致（audit 独立复算亦 0 差异）。

## 8. 已知边界 / 未覆盖

- golden 仅 3 份夹具日志 × 9 case；更多 QGC 日志（2025/2026，含 2026-10 无 GPS、log48 failsafe=true 等）由 audit
  的独立参考另行覆盖（未入库，避免夹具膨胀）。合成边界（坏参数/空窗/空日志/NaN/Inf/取消/阈值边界/模式零长度段/
  ZOH 裁剪/手动输入回退/振动源优先级/真实数字后缀 topic）由模块内 11 个单测覆盖。
- 非有限 JSON：所有数值经 jnum/jarr 过滤为非有限→null；warning 文本会合法提及 "NaN/Inf"。
- 参考脚本与 Rust 的浮点求和顺序在所有 case 上均在 1e-6 容差内一致；极端大日志的累加误差未专门量化。
- 旧固件字段缺失保守降级为 null/info（如 sample 无 battery/GPS/RC/land_detected）；不做猜测/插值。
- 首版未实现：Flight Review 的 GPS 地图/航迹、FFT/频域、热力图、参数对比、多个时间窗、上传分享。
- 参考脚本在 checks 的 log_integrity 上固定为 ok（fixtures 是干净日志；Rust 测试另行断言 logparse parse 五项全 0）。
  checks 的 message/detail 文案不作为黄金逐字比对（只断言 id/顺序/severity 与关键数值 token）。

# AnalyticTune 黄金参考（真实 WebTools）

上游参考：ArduPilot WebTools commit 6a1e594e0d26f7905c6dcdbdbb68e4f529c58e49，
文件 AnalyticTune/AnalyticTune.js（92311 bytes，sha256 见 golden.json.meta.upstream_files）与 AnalyticTune/index.html。
真实参考环境：Edge headless + CDP，静态服务 .tmp/ref-web-filterreview（上游 AnalyticTune.js + mirror
modules/fft.js 4.0.4、JsDataflashParser、plotly）；经 #fileItem 上传 fixture，调用页面
calculate_freq_resp() 后直接读取页面全局 calc_freq_resp / pred_freq_resp / data_set.FFT，
open-loop 数组在页面里用上游 PID / Ang_P / NotchFilterusingQ / evaluate_transfer_functions / get_filters
从实测 bareAC_H 构造。参考脚本已复制到 reference/（原运行位置 .tmp/webtools/）。

## 文件

- synthetic_sysid.bin (2,224,057 B)：合成 ArduCopter SysID 日志：3 个 run（Roll/Pitch/Yaw，SIDS.Ax=7/8/9，各 10 s，400 Hz），SHA-256 见 synthetic_meta.json / golden.meta.fixture_sha256。
- synthetic_sysid_fw.bin (411,729 B)：合成 ArduPlane_FW 日志（SIDP+SIDD，Roll，SIDS.Ax=20，10 s，400 Hz），SHA-256 见 synthetic_fw_meta.json / golden_fw.meta.fixture_sha256。
- golden.json (~1.8 MB)：4 个 Copter case 的 WebTools 参考曲线 + coherence + open_loop + expected_metrics。
- golden_fw.json (~405 KB)：1 个固定翼 FW case（同上结构）。
- synthetic_meta.json / synthetic_fw_meta.json：合成日志的仿真参数、run 表、SHA-256。
- reference/*.mjs：生成日志（gen）、真实 WebTools 捕获（ref）、指标期望值（metrics）脚本。

**没有真实 SysID 飞行日志**：data/logs 的 6 个非空真实 .bin 经 logparse 实测均无 SIDD/SIDP 数据记录
（只有 FMT 定义；apm-copter.bin 的 count_of("SIDD") == 0）。因此黄金输入是「合法 DataFlash 合成日志」：
FMT 定义（FMT/PARM/MSG/ATT/ANG/RATE/SIDD/SIDS）逐字节取自 data/logs/apm-copter.bin；SIDP FMT 为合成定义
（Q + 11f，字段 TimeUS,Aile,Elev,Rudd,rdes,pdes,DRll,DPit,Rll,Pit,aspd,eastas），字段名严格按上游
load_fw_time_history_data 读取。同一 fixture 在真实 WebTools 页面与 RGCS 都跑通；它不代表真实飞行数值。

## 合成仿真（与上游同公式）

Copter：400 Hz 外环姿态 P（ATC_ANG_*_P=4.5）+ 内环 Rate PID（与 AnalyticTune.js 的传递函数同离散公式：
E/D 一阶低通、I 累加、D 差分、FF/D_FF、FLTT 目标低通）；2000 Hz 被控对象 K/((tau1 s+1)(tau2 s+1))
+ INS 双二阶 LPF（32 Hz）+ 4 ms 传输延迟；姿态目标为 48 线 0.3–120 Hz 对数多正弦（按 TC 低通预加重，
使 theta_cmd 导数每线 0.04 rad/s）；极小陀螺噪声 1e-6 rad/s；先仿真 2 个周期再记录第 3 个周期。
SIDD.Targ = 成形后的姿态指令 theta_cmd；RATE.RDes = FLTT 后速率指令；SIDD.Gx/Gy/Gz = INS 前原始陀螺；
RATE.R/P/Y = INS 后陀螺；ANG 与 ATT 同值（上游优先用 ANG）。

Fixed wing：同一闭环，但采用上游 FW 口径：PID 增益 ×aspeed²（aspd=20, eastas=1 → ×400），FF ×aspeed/eas2tas，
被控对象 K 除以 400 以保持环路增益同量级，输入 TC 关闭（FW tc_freq=0 → 恒等），角度环 P = 1/TCONST = 4；
SIDP.Aile=actuator/0.01745、rdes=rate_cmd/0.01745、DRll/Rll=att/0.01745、SIDD.Targ=theta_cmd/0.01745、
Gx=gyro_raw/0.01745。

## 黄金 case

golden.json（Copter；axis / sid_run / use_attitude / window / 覆盖参数见 cases[].overrides）：

1. roll_default — Roll, run0, use_attitude=false, window=1024, 默认日志参数（ATC_RAT_RLL_P=0.12 f32 等）。
2. roll_attitude_tuned — Roll, run0, use_attitude=true（覆盖微分 s 路径）, window=1024；P=0.18, I=0.16,
   D=0.0026, FF=0.05, D_FF=0.0005, FLTT/FLTE/FLTD=20, NTF=1（FILT1 60 Hz/Q3/ATT40）, NEF=2（FILT2 80 Hz/Q2.5/ATT30）,
   HNTCH 固定 55 Hz/BW25/ATT35/HMNCS=3。
3. yaw_attitude_notch — Yaw, run2, use_attitude=true, window=512；Yaw P=0.26/I=0.24/D=0.0012/FF=0.03,
   FLTT=5/FLTD=12, PILOT_Y_RATE_TC=0.08, HNTCH 40 Hz/BW20/ATT40/HMNCS=1/OPTS=1（复合双陷波）。低相干（0.25）。
4. pitch_default_2048 — Pitch, run1, use_attitude=false, window=2048（2 窗；触发上游频点数 floor bug）。

golden_fw.json：

5. fw_roll_default — ArduPlane_FW, SIDP+SIDD Roll, window=1024，默认日志参数。

每个 case 的 reference 字段：freq_hz（W/2=512/256/1024 点，= k*fs/W，已丢 DC）、
measured.{bare_ac, rate_ctrl, att_ctrl, pilot_ctrl, drb, sys_bl}.{mag_db, phase_deg}、
coherence.*、predicted.{rate_ctrl, att_ctrl_ff, att_ctrl_nff, pilot_ctrl, drb, att_stab, rate_stab, sys_stab}、
open_loop.{rate_ctrl, att_ctrl}、fft.{sample_rate, window_size, num_windows, bins, correction}、
params_used / form / series_info；expected_metrics 见下。

## 容差与实测差异（test: analytic_tune_golden.rs）

- mag_db：2e-3 dB；phase_deg：2e-2°（双方均 < -80 dB 的近零点不比较相位）；coherence：1e-4；
  freq：1e-9 Hz；sample_rate：相对 1e-12；metrics：hz/dB/deg 0.05、coherence mean 0.002、band 1e-9。
- 实测最大差：roll_default 9.93e-5 dB / 9.75e-4°；roll_attitude_tuned 1.03e-4 dB / 4.98e-4°；
  yaw_attitude_notch 1.89e-5 dB / 2.22e-4°；pitch_default_2048 1.01e-3 dB / 1.06e-3°；FW 4.41e-5 dB / 5.78e-4°。
  指标最大差 4.9e-7。

## 上游 bug（正确性优先，RGCS 修正并留痕）

1. calculate_predicted_TF 分配长度 L 的数组后循环 k<=L：att_ctrl_ff、sys_stab 末尾多 NaN。
2. evaluate_transfer_functions 的 array_from_range 用 floor((end-start)/step)+1 与浮点累加：在
   sample_rate=400.10005002501254、window=2048 时 (max-step)/step=1022.9999999999999 → 只有 1023 个频点
   （window=256 同样 127）。于是预测曲线长度变成 1023/1024/1025，rate_ctrl/drb/att_stab/rate_stab 尾点 NaN，
   att_ctrl_ff/sys_stab 尾两点 NaN。RGCS 一律输出 L=W/2 并对齐实测频率网格；测试比较上游有效前缀，断言
   上游多出的尾部全为 null；pitch 2048 的 Nyquist 点由 RGCS 正确补全并断言非空。
3. Yaw 实测 pilot_ctrl=PilotInput→Rate，而预测 pilot_ctrl 仍按姿态环公式（保留上游口径，warnings 说明）。
4. HNTCH mode 4 没有动态 RPM 分支（按固定 FREQ）；本实现相同。

## 指标（RGCS 扩展，不是 WebTools 输出）

expected_metrics 由 reference/analytic_tune_metrics.mjs 从参考曲线/参考 open_loop 按与 Rust 相同定义计算：
- metric_band_hz=[0.5,30]；带宽 = 闭环幅值相对频带内首个有限值下降 3 dB 的首个频率（log-f 线性插值）；
  peak = 频带内最大幅值（并列取首个）；低 freq gain = 频带内首个有限幅值。
- 开环 L_rate=H_acft*PID_rate*INS（H_acft 在 use_attitude 时已含微分 s），L_att=AngP*Ret_rate；
  crossover/PM：频带内首个向下穿越 0 dB（PM=180+解卷绕相位，归一化到 (-180,180]）；
  phase_crossover/GM：解卷绕相位首个向下穿越 -180°（GM=-|L|dB）；无穿越 → null。
- coherence：0.5–20 Hz 均值、<0.5 的 bin 数、总 bin 数。
- fit：实测 vs 预测 dB 差在 0.5–20 Hz 且实测 coherence≥0.5 的 bin 的 RMS（诊断）。
- 候选/建议（candidates / recommendation）是 RGCS 启发式：自动候选 P±20%、D±20/25%；建议在
  GM≥6 dB、PM≥35°（无 0 dB 穿越视为不适用）、峰值≤6 dB、带宽可用的候选中取带宽最大者；相干性均值
  <0.6 时不给出增益建议（保持 baseline）。仅作数值参考，须实飞验证。

## 复现

在 G:/RGCS/.tmp/webtools/ 或复制 reference/ 后：
1. node analytic_tune_gen_log.mjs / node analytic_tune_gen_fw.mjs 生成 .bin 与 meta（覆盖 fixtures 需手动复制）；
2. 确保 .tmp/ref-web-filterreview 可用（上游 AnalyticTune.js + mirror modules），
   node ref_analytic_tune.mjs / node ref_analytic_tune_fw.mjs（Edge headless+CDP，端口 8771/8772）写 golden*.json；
3. node analytic_tune_metrics.mjs / node analytic_tune_metrics_fw.mjs 写入 expected_metrics；
4. cargo test -p logtools --test analytic_tune_golden -- --nocapture。

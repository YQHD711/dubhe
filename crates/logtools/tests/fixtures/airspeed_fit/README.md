# AirspeedFit 黄金夹具（真实 WebTools 参考）

本目录保存 **ArduPilot WebTools AirspeedFit** 的真实运行结果与 RGCS 原生 Rust 实现（`crates/logtools/src/airspeed_fit.rs`）的回归对标数据。参考工具不随 RGCS 分发；这里只保存数值结果与 `.param` 文本（`sample.bin` 为一期已在其它 fixture 入库的真实日志副本）。

## 参考版本与生成方式

- 上游：`ArduPilot/WebTools` commit `6a1e594e0d26f7905c6dcdbdbb68e4f529c58e49`，目录 `AirspeedFit/`（GPL-3.0-only）。
  - `AirspeedFit/airspeedfit_core.js` SHA-256：`d65d8f4d45016a312625f843bcb95648c1e6b056c0191dd9f317273af2e88524`
  - `AirspeedFit/airspeedfit.js` SHA-256：`2b6a270454fdf65f555528802e909c9e0523ff56c8143093b9d2888408db93d3`
  - `AirspeedFit/index.html` / `params.json` 的 SHA-256 见 `golden.json.meta.upstream_files`。
- 参考站点（草稿，不入库）：`G:/RGCS/.tmp/ref-web-filterreview`（上游 6a1e594 全量目录 + `G:/RGCS/.tmp/webtools-mirror/modules` 补齐的 plotly / JsDataflashParser / matrix / tippy / floating-ui 等）。
- 运行脚本（草稿，不入库）：`G:/RGCS/nextgcs/.tmp/webtools/airspeed-ref.mjs`（Edge headless + CDP）；`make_airspeed_golden.mjs` 将原始抓取 `airspeed_ref.json` 整理为本目录 `golden.json`。
- 真实页面流程：加载 `AirspeedFit/index.html`；`Page.addScriptToEvaluateOnNewDocument` 先让 `fetch` 拒绝（模拟离线，Open-Meteo 不可用 → 页面回退 ISA），并捕获 alert / saveAs / confirm；`DOM.setFileInputFiles` 上传 `logs/sample.bin`；等待 `AirspeedFit: sample.bin` 且 `fit_result != null`；此后对每个用例设置 `#TimeStart/#TimeEnd/#ground_temp/#q_slider` 与速度源 radio，调用页面 `calculate()`，读取 `ASP_Data`、`combined`、`fit_result`、`sensor_series()`、`#param_warning`、`#ground_temp`、`#temp_debug`、`ARSPD_RATIO` 输入框值，并通过替换 `window.saveAs` 捕获 Save Parameters 生成的 `AirspeedFit.param`。
- 参考结果文件：`golden.json`（`meta` + 5 个 `cases.<name>.expected`；`expected` 为页面真实状态，fit/per_sensor/series 为原始双精度数组）。

## 日志

| 日志 | 字节 | SHA-256 | 说明 |
|---|---:|---|---|
| `logs/sample.bin` | 3887104 | `d85c4165ae42c5ad060342d15cab79b48e92a7d8095af5771fce8f408dbf903f` | 来自 `data/logs/sample.bin`；本机唯一带 ARSP 实例数据的真实日志（其余样本 ARSP 无实例数据，真实 WebTools 也报 "No airspeed (ARSP) data in log"）。ARSP 仅实例 0，`ARSPD_RATIO=2`，`ARSPD_USE=1`，`ARSPD_DEVID=683281`；XKF1 core 0/1 均可用且有 XKF2 风；STAT.isFlying 跨度 122.879..226.278 s。 |

> 本机其它候选日志（apm-copter.bin / apm-copter-2.bin / 2026-04-08 / 2026-08-03 / 2026-10-05）在 JsDataflashParser 里 `messageTypes.ARSP.instances` 为空，WebTools AirspeedFit 直接 alert 无法加载，故无法作真实参考；AirspeedFit 的黄金仅覆盖 sample.bin。

## 用例（`golden.json.cases`）

共同输入：日志 `logs/sample.bin`、离线（Open-Meteo 被拒 → ISA）、默认 q 滑块 `-1.5`（`q=10^-1.5≈0.0316227766`，页面把滑块值传给 core；core 的 `DEFAULT_Q_WIND=0.02` 并未被页面使用）。`golden.json.cases.<name>.params` 是给 RGCS Rust 的等价参数。

| 用例 | Rust params | 页面设置 | 说明 |
|---|---|---|---|
| `default` | `{}` | 自动窗、ISA、q 默认、EKF3 core 0 | 自动窗原始 125.57766..224.677895 → TimeStart=125、TimeEnd=225（飞行跨度内 Δp 均值 49.9206 Pa）；ground_temp=ISA@438.98 m=12.1466 → toFixed(0)=12；combined n=1002；抽稀 stride=5 → fit n=201 |
| `window_custom_temp` | `{"time_start_s":130,"time_end_s":220,"ground_temp_c":15}` | TimeStart=130、TimeEnd=220、ground_temp=15（custom）、q 默认、core 0 | 验证显式窗口 + 自定义温度；fit n=181 |
| `q_low` | `{"q_wind":0.001995262314968879}` | 默认窗/温度，滑块 `-2.7`（`q=10^-2.7`） | 近常风；wind_drift≈0.0011 |
| `q_high` | `{"q_wind":0.31622776601683794}` | 默认窗/温度，滑块 `-0.5`（`q=10^-0.5`） | 风自由漂移；wind_drift≈1.609；ratio 仍稳健（2.632，与 q=0.032 时 2.485 的差异来自风吸收真实残差，页面同样如此） |
| `ekf_core1` | `{"velocity_source":"EKF3 core 1"}` | 速度源 radio 切到 `EKF3 core 1` | 验证速度源选择与 XKF2 core 1 风叠加 |

> 注：`q_low`/`q_high` 在参考脚本里为切换 q 把温度下拉设成了 custom（ground_temp=12，与 ISA 显示值相同）；Rust 用例不传 `ground_temp_c` 走默认 ISA 得到完全相同的 `ground_temp=12`，数值逐位一致。

## 关键参考数值（真实 WebTools）

| 用例 | ARSPD_RATIO（全精度） | 1σ stderr | 拟合后 RMS (m/s) | 常风 seed ratio | wind_drift (m/s) | iterations | fit n | Save 参数 / .param 文本 |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| default | 2.4849112201084473 | 0.051800017005537005 | 1.7019807172648214 | 2.493446261758875 | 0.22384296868118958 | 3 | 201 | `ARSPD_RATIO,2.485\n` |
| window_custom_temp | 2.4474387192222413 | 0.05326909524815776 | 1.7344483414251655 | 2.448398315272029 | 0.13542114458559548 | 2 | 181 | `ARSPD_RATIO,2.447\n` |
| q_low | 2.4967036767103297 | 0.05256169037514939 | 1.7229235006428847 | 2.493446261758875 | 0.0011228153096784948 | 2 | 201 | `ARSPD_RATIO,2.497\n` |
| q_high | 2.6323249763052807 | 0.045059080658503996 | 1.4384432940218692 | 2.493446261758875 | 1.608842198715332 | 6 | 201 | `ARSPD_RATIO,2.632\n` |
| ekf_core1 | 2.5198994742360665 | 0.05241637887974167 | 1.7102341673702515 | 2.5284006973863313 | 0.21986922486623076 | 3 | 201 | `ARSPD_RATIO,2.52\n` |

- 当前日志 `ARSPD_RATIO=2.0`：default 建议 2.485（+24.2%）；比例框显示 `2.485`，`.param` 去尾零（ekf_core1 显示 `2.520`、导出 `2.52`，与页面一致）。
- 默认自动窗：POS.Alt 在 flight_lo 处插值 = 438.9800402553944 m；ISA 温度 = 12.146629738339936 ℃；显示值 12。页面温度调试：`Field elevation: 439 m / Density altitude: 474 m / Avg EAS2TAS: +2.5%`（窗 130..220、15 ℃ 时为 `581 m / +3.1%`）。
- 常风 seed：wind = [-1.7998581406582945, -1.5143934391198737] m/s，wind_ne, residual_rms=1.68619929465677 m/s，n=1002，course_spread=119.9375772516144°；默认联合拟合 wind_drift=0.22384296868118958，r_meas=1.68619929465677。
- 拟合前后 RMS（default）：before 2.075414313491508 → after 1.7019807172648214；mean before 1.3890290461321873 → after 0.2537548260959762。
- 无任何可靠度告警（5 个用例 `param_warning=""`、seed.warnings=[]）。

## 容差与实测差

`golden.json.meta.tolerance`：ratio 1e-6、k 1e-7、ratio_stderr 1e-5、风速/曲线 1e-5、RMS 1e-6、航向离散 1e-4、时间 1e-9、温度 1e-9、高程 1e-6、measured TAS 1e-5。测试 `crates/logtools/tests/airspeed_fit_golden.rs` 逐字段断言（含 `.param` 文本逐字节、时间窗/source/seed/fit 曲线）。

实测（2026-12-15，本机 Rust 1.8x / f64）：
- `default`、`q_low`、`q_high`、`ekf_core1` 的 **所有** 数值字段与参考逐位相同（max |diff| = 0）。
- `window_custom_temp` 因 3x3 法方程解（高斯消元 vs ml-matrix LU）与求和顺序的舍入：`fit.wind_sigma_e` 最大差 **1.55e-13**，其余曲线/参数 ≤ 7.4e-15；ratio/k/stderr/RMS 逐位相同。
- 温度调试读数：本实现输出未取整的 `density_altitude_m`（473.746 / 581.463）与 `avg_eas2tas_pct`（2.5046 / 3.0612），测试按页面 toFixed 规则（0 位/1 位小数）比较（474 / 581、+2.5 / +3.1）。

## 与上游的有意差异 / 未实现

- 不联网：Open-Meteo 查询未实现；默认 ISA（页面断网时的回退）。Carbonix 专用 `GCS:WX`/METAR 温度源、设备名解码（DecodeDevID）未移植；`BARO.GndTemp` 与自定义地面温度可用。
- 数值保护：上游可能把 NaN/Infinity 带进结果；本实现跳过非有限样本并告警，结果中非有限字段写 null（不输出 NaN/Infinity）。
- 告警文本为中文改写，并附结构化布尔字段（`non_positive_ratio`/`weak_course_variation`/`ratio_weakly_determined`）；触发条件与上游相同。黄金 5 例均无告警；告警/负 ratio/多传感器仅合成单测（`airspeed_fit.rs` 的 `#[cfg(test)]`）。
- 窗口内有效样本 < 4：返回 `status="insufficient_samples"`、`fit=null`、ratio=null、param_export 为空（不报错）；上游页面保留旧图并显示 "not enough valid samples"。
- 保留上游 quirk：自动窗 floor/ceil；`build_combined` 末点多纳入 1 个采样；默认 q 用滑块 10^-1.5；`find_end_index` 边界；`.param` 比值去尾零（与显示 3 位小数不同）。
- 未移植 Plotly 图形/Open In/页面交互；输出为等价曲线数据（≤2000 点/序列）。

## 复现

```powershell
cd G:\RGCS\nextgcs
cargo test -p logtools --test airspeed_fit_golden
cargo test -p logtools --lib airspeed_fit
```

参考脚本（草稿，需本机 Edge + 上游镜像）：`node .tmp/webtools/airspeed-ref.mjs` → `node .tmp/webtools/make_airspeed_golden.mjs`。

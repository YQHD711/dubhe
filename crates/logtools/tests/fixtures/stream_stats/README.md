# StreamStats 黄金参考夹具

本目录是 `logtools::stream_stats`（RGCS 原生实现）的验收依据。参考输出**只用于验收、不随 RGCS 分发**；
这里只保存真实 WebTools 页面输出的**数值数据**（JSON），不含其 JS/CSS/页面资源。

## 参考环境（真实运行，非重算）

- 上游：ArduPilot WebTools，commit `6a1e594e0d26f7905c6dcdbdbb68e4f529c58e49`。
- 页面：`StreamStats/index.html` + `StreamStats/StreamStats.js` + `StreamStats/mavlink_msgs.js`；
  依赖 `modules/JsDataflashParser/parser.js`、`modules/plotly.js`、`Libraries/Array_Math.js`、
  `Libraries/OpenIn.js`、`Libraries/LoadingOverlay.js`、`Libraries/Plotly_helpers.js`、`Libraries/LogHelpers.js`。
- 运行方式：把上游 StreamStats 目录与 `Libraries`/`images`/`modules` 组装到本地静态站点
  （`G:/RGCS/.tmp/ref-web-filterreview`，modules 来自 `G:/RGCS/.tmp/webtools-mirror`），
  Edge headless + CDP 打开真实页面，`DOM.setFileInputFiles` 上传下面的 `.bin`，等页面加载/Plotly 出图后读取：
  - `log.stats()`：WebTools 的每消息 `{count, msg_size, size}`；
  - `log_stats.data[0]`：Composition 饼图（labels/values）；
  - `total_rate.data[0]`：Total Rate 曲线（x/y）；
  - `data_rates.data`：Message Rates 每条曲线（name/x/y）。
  采集脚本存于 `.tmp/streamstats/capture_now.mjs`（工作草稿，不入库）；参考采集于 2026-12-15。
- 参考场景通过页面真实控件切换：`#Unit_bps`（bits）/ `#Unit_count`（messages）、
  `#WindowSize`（10 / 1 / 2 s）+ 页面自己的 `replot()`。每种组合都在同一份已加载日志上重新出图后读取。

## 输入日志

| 文件 | 字节数 | SHA-256 | 来源 |
|---|---:|---|---|
| `logs/sample.bin` | 3887104 | `d85c4165ae42c5ad060342d15cab79b48e92a7d8095af5771fce8f408dbf903f` | data/logs/sample.bin |
| `logs/apm-copter.bin` | 3627277 | `8f60efb4daf249c650d1eb9d90eca5319184a53bb1e4f91ef81c6eba52ca6ae4` | data/logs/apm-copter.bin |

两份均 < 8 MB，已复制入库；`golden_logs_hashes_match_metadata` 校验字节数与 SHA-256。

## 参考文件

- `reference_sample.json`、`reference_apm_copter.json`：页面真实输出原样保存（由采集脚本从浏览器写出）。
  每个文件含 5 个 case：`bits_10`、`count_10`、`bits_1`、`bits_2`、`count_1`；
  每个 case 有 `stats`、`comp`（饼图 labels/values）、`total`（x/y）、`rates`（name/x/y）与页面控件状态。
- `golden.json`：工具版本、日志 SHA-256、参数、容差、case 列表（`reference_case` 指向上面 JSON 的 case）。
- `tests/stream_stats_golden.rs`：读取 `golden.json` + `reference_*.json`，对 RGCS 输出逐项容差断言。

## Case 与参数映射

| golden case | 日志 | RGCS params | WebTools 控件状态 | 参考 case |
|---|---|---|---|---|
| sample_bits_10 | sample.bin | `{"window_s":10,"unit":"bits"}` | default（Bits per second, 10 s） | bits_10 |
| sample_messages_10 | sample.bin | `{"window_s":10,"unit":"messages"}` | Messages per second, 10 s | count_10 |
| sample_bits_1 | sample.bin | `{"window_s":1,"unit":"bits"}` | Bits per second, 1 s | bits_1 |
| sample_bits_2 | sample.bin | `{"window_s":2,"unit":"bits"}` | Bits per second, 2 s | bits_2 |
| sample_messages_1 | sample.bin | `{"window_s":1,"unit":"messages"}` | Messages per second, 1 s | count_1 |
| apm_copter_bits_10 | apm-copter.bin | `{"window_s":10,"unit":"bits"}` | default | bits_10 |
| apm_copter_messages_10 | apm-copter.bin | `{"window_s":10,"unit":"messages"}` | count, 10 s | count_10 |
| apm_copter_bits_1 | apm-copter.bin | `{"window_s":1,"unit":"bits"}` | bits, 1 s | bits_1 |
| apm_copter_bits_2 | apm-copter.bin | `{"window_s":2,"unit":"bits"}` | bits, 2 s | bits_2 |
| apm_copter_messages_1 | apm-copter.bin | `{"window_s":1,"unit":"messages"}` | count, 1 s | count_1 |

## 断言内容与容差

- **精确相等**（整数，逐项、按顺序）：
  - `rows` 的名称/顺序 == 上游 `log.stats()` 键序 == composition labels（按 FMT type_id 升序，含零记录定义与 FMT 自身）；
  - 每行 `count`、`msg_size`(字节，含 3 字节头)、`total_bytes`(=`size`)、`total_bits`(=`size*8`)；
  - `summary.total_messages/total_bytes/fmt_records`；`summary.data_records` 与 `records_in_window` == 上游非 FMT 计数之和；
  - composition 的 `value` 逐项 == 上游饼图 values（bits 模式为总 bits，messages 模式为总条数）；`composition.total` == 各项之和；
  - `rate.messages` 的条数/名称/顺序 == 上游 `data_rates`（rate_eligible 且 count>0）；总曲线/各曲线点数、首末时间一致。
- **浮点容差**：时间序列点 `|ours-ref| <= 1e-6 + 1e-9*|ref|`（时间轴同 tolerance，abs 1e-9）；派生字段
  （`hz`、`bytes_per_s`、`bits_per_s`、占比、pct）由测试按定义重算并容差 1e-9 相对。
- **实测最大偏差**（10 个 case，total + 所有 message 曲线全部点）：
  - 10 s 窗：时间轴最大绝对差 0；值最大绝对差 bits 模式 `7.3e-12`、messages 模式 `1.4e-14`（相对 `~2.2e-16`，f64 舍入：
    上游每消息分箱乘 `1/window_s`、total 除 `window_s`；本实现统一除 `window_s`）；
  - 1 s / 2 s 窗：全部点为 0 差（整除/乘精确）。
- 参考日志各 case 的分箱数（sample: 14/132/66；apm-copter: 40/394/197）均 < 2000，故黄金 case 不触发抽稀；
  抽稀由模块内合成日志单测覆盖。

## 关键参考数值（上游真实输出）

- sample.bin：`log.stats()` 187 个消息名（含 FMT 187 条 / 89 B / 16643 B）；`CTUN` count=3276, msg_size=44, size=144144；
  `IMU` 13104/54/707616；`ATT` 1310/36/47160；`GPS` 656/51/33456；`PARM` 1082/35/37870。
  bits 饼图总和 31,096,736 bits（=3,887,092 B；日志文件 3,887,104 B，差 12 B 为未计入的尾部/间隔字节）；
  messages 饼图总和 93,772 条。10 s bits total 曲线 14 点（首中心 115 s，末中心 245 s，首值 238541.6 bits/s）；
  1 s bits 132 点（首中心 110.5，末 241.5）。
- apm-copter.bin：189 个消息名；`CTUN` 1212/55/66660；`IMU` 9084/54/490536；`ATT` 1211/36/43596；`GPS` 605/51/30855；
  `PARM` 1106/35/38710。bits 总和 29,018,216（=3,627,277 B，恰等于文件字节数）；messages 总和 85,519；
  10 s bits total 40 点（首中心 485，末 875，首值 113384 bits/s）；1 s bits 394 点（首中心 486.5，末 879.5）。
- 本实现 `summary.duration_s`：sample 131.039306 s（data 110.337398..241.376704 s）；
  apm-copter 392.856415 s（data 486.909237..879.765652 s）。`hz = count / duration_s`（RGCS 扩展，非上游字段）。

## 与 WebTools 的口径差异 / RGCS 扩展

1. **只有 .bin**：上游 `.tlog`（MAVLink 帧）路径未移植；本模块只做 DataFlash 日志。
2. **总字节**：展示层上游 "Total size" 用 `log.data.byteLength`（含未解析字节）；本实现只有 `summary.total_bytes`
   = 已解析记录的 `msg_size*count` 之和（=上游 composition 之和），与文件大小可能差几字节，不冒充文件大小。
3. **FMT 行**：logparse 不把 FMT 记录放入 `messages`，本模块用 `log.stats.fmt_records` + FMT 自身 89 B 补齐，
   使 rows/composition 与上游 `stats()` 一致（黄金已逐项验证）。
4. **同名消息**：上游 stats 以名字为键，同名不同类型后者覆盖；本实现按名合并并写 warning（样本日志无重名）。
5. **RGCS 扩展参数**（上游页面无对应控件，不在黄金 case 内，由模块单测覆盖）：
   - `time_start_s`/`time_end_s`：绝对时间闭区间 `[start,end]`；仅统计带时间戳的消息（无时间戳记录与 FMT 排除，warning 说明）；
     缺省端取数据起/止；与数据范围须有正时长重叠，否则 BadParams。窗口内 hz 以窗口时长归一。
   - `min_hz`：隐藏平均频率低于阈值的 rows / rate.messages；rate.total 由剩余速率行重新累计；composition/summary 仍全量；
     `summary.excluded_by_min_hz` 记录隐藏行数。
   - `include_series=false`：`rate=null`。
   - 每序列 > 2000 原始分箱时等距抽稀到 2000 点（保留首末点，`decimated=true`，`raw_bins` 为原始数）。
6. **未移植**：Plotly 交互/时间轴联动/悬停/Open In/页面文案；只输出数据供 RGCS 原生前端画表/图。
7. **不输出 NaN/Infinity**：无时间戳数据时 hz/带宽均值为 null 并 warning；无 TimeUS 时 rate.total=null、messages=[]。

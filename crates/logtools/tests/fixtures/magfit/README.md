# MAGFit 黄金夹具（真实 WebTools 参考）

本目录保存 **ArduPilot WebTools MAGFit** 的真实运行结果与 RGCS 原生 Rust 实现的回归对标数据。参考工具不随 RGCS 分发；这里只保存数值结果与 `.param` 文本。

## 参考版本与生成方式

- 上游：`ArduPilot/WebTools` commit `6a1e594e0d26f7905c6dcdbdbb68e4f529c58e49`，目录 `MAGFit/`（GPL-3.0）。
- `MAGFit/magfit.js` SHA-256：`b33e35946de1cae18400135376fcb72359ad6db4e6071a9303d262d66a8b13af`。
- 参考站点（草稿，不入库）：`G:/RGCS/.tmp/ref-web-magfit (调研草稿，不入库)`；复制 upstream 的 MAGFit/、Libraries/、images/、modules/，再用 G:/RGCS/.tmp/webtools-mirror/modules 覆盖/补齐（plotly、JsDataflashParser、matrix、floating-ui、tippy 等）。
- 运行方式：Microsoft Edge headless (msedge.exe --headless=new) + CDP：DOM.setFileInputFiles 上传 .bin；等待 MAGFit 计算完成后读取页面真实状态（window.MAG_Data / earth_field / orientation 的 console 输出），并点击 Save Parameters 捕获 MAGFit.param 文本。
- 参考结果文件：`*.ref.json`（原始提取：`earth_field`、`sources`、`time`、`mag[]`（每个罗盘每个电机源 × offsets/scale/iron 的 `valid`/`params`/`mean_error`）、方向检查 console 日志、`saved_param` 即参考页面点击 `Save Parameters` 得到的 `MAGFit.param` 文本）。
- 输入日志与输入参数、日志 SHA-256 见 `sources.json`。

## 日志

| 日志 | 字节 | SHA-256 |
|---|---:|---|
| `logs/apm-copter.bin` | 3627277 | `8f60efb4daf249c650d1eb9d90eca5319184a53bb1e4f91ef81c6eba52ca6ae4` |
| `logs/sample.bin` | 3887104 | `d85c4165ae42c5ad060342d15cab79b48e92a7d8095af5771fce8f408dbf903f` |
| `logs/apm-copter-2.bin` | 5623933 | `41fb23ba00925ff80b144e04d1d0c67afd289316ffb0a434a77d8f833bc65e0f` |

## 用例（`sources.json.cases`）

| 用例 | 日志 | params | 说明 |
|---|---|---|---|
| apm-copter.default | `logs/apm-copter.bin` | `{}` | copter；2 个罗盘（内部 + 外部 Yaw270）；BAT.Curr 电流源；orientation check 正确且可信 (7.94) |
| apm-copter.window | `logs/apm-copter.bin` | `{"time_start_s":550,"time_end_s":800}` | 时间窗；覆盖 1/80 格；外部罗盘方向检查 best=8:Roll180、second=20:Roll270、ratio=1.02 不可信；保持当前方向 6 |
| apm-copter.dcm | `logs/apm-copter.bin` | `{"attitude":"dcm"}` | 姿态源切到 AHR2(DCM) |
| apm-copter.customloc | `logs/apm-copter.bin` | `{"lat":40,"lon":-105}` | 自定义经纬度 → 不同 WMM 期望场 |
| sample.default | `logs/sample.bin` | `{}` | plane；高覆盖 0.625；罗盘 1 现有校准异常导致 scale/iron invalid（范围/秩亏）；罗盘 2 部分拟合 valid |
| apm-copter-2.default | `logs/apm-copter-2.bin` | `{}` | 低覆盖 0.0625；多个 iron fit invalid；外部罗盘方向正确但 ratio=1.40 不可信 |

## 关键参考数值

### apm-copter.default.ref.json

- 位置（参考页面填入）：lat=30.293764499999998, lon=104.3780558；分析时段：486.964969 .. 864.2646619999999 s
- 期望场：declination=-2.607068°, inclination=47.674132°, intensity=0.507972 G；vector=[341.687157, -15.558158, 375.557589] mGauss
- 姿态源：EKF 3 IMU 1
- 方向检查：`Mag 2 correct orientation 6:Yaw270, second best orientation: 0:None, cost ratio: 7.94`

**Compass 1**（coverage=0.25, 现有校准加权 RMS=140.2251 mGauss, rotate=false, 当前 COMPASS_ORIENT=0, external=0）

| fit 源 | 自由度 | valid | mean_error (mGauss) | offsets [x,y,z] (mGauss) | scale | DIA [x,y,z] | ODI [x,y,z] | MOT [x,y,z] |
|---|---|---|---:|---|---:|---|---|---|
| No motor comp | offsets | true | 126.7572 | [57.4570, -91.1294, 22.0365] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | scale | true | 121.8111 | [39.6641, -83.7214, 28.6959] | 1.08962 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | iron | true | 116.8097 | [62.7448, -104.9551, 28.2091] | 1.07076 | [0.9489, 0.9571, 1.0940] | [0.0642, 0.0212, -0.0145] | [0.0000, 0.0000, 0.0000] |
| Battery 1 current | offsets | true | 123.8610 | [68.7831, -86.4373, -2.4973] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [-0.7885, -0.3266, 1.7079] |
| Battery 1 current | scale | true | 118.8199 | [57.2894, -88.7515, 14.3723] | 1.09891 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [-1.4767, 0.4383, 1.1438] |
| Battery 1 current | iron | true | 115.8653 | [58.4912, -92.7603, 24.4297] | 1.09045 | [0.9933, 0.9339, 1.0729] | [0.0471, 0.0026, 0.0004] | [-0.9859, -0.5444, 0.7219] |

**Compass 2**（coverage=0.25, 现有校准加权 RMS=218.4602 mGauss, rotate=true, 当前 COMPASS_ORIENT=6, external=1）

| fit 源 | 自由度 | valid | mean_error (mGauss) | offsets [x,y,z] (mGauss) | scale | DIA [x,y,z] | ODI [x,y,z] | MOT [x,y,z] |
|---|---|---|---:|---|---:|---|---|---|
| No motor comp | offsets | true | 188.3171 | [-1.2549, 165.8026, 149.2859] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | scale | true | 182.2191 | [24.1862, 155.2103, 139.7641] | 0.89477 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | iron | true | 177.2297 | [31.1621, 151.5448, 127.5754] | 0.90684 | [1.0145, 1.0136, 0.9719] | [0.0583, 0.0752, 0.0786] | [0.0000, 0.0000, 0.0000] |
| Battery 1 current | offsets | true | 182.4833 | [-2.3796, 129.3105, 179.4319] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0783, 2.5404, -2.0986] |
| Battery 1 current | scale | true | 179.8411 | [8.4631, 131.4936, 163.5177] | 0.92173 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.5551, 1.7107, -1.3543] |
| Battery 1 current | iron | true | 176.3214 | [32.0057, 132.8266, 141.2753] | 0.90250 | [0.9779, 1.0332, 0.9890] | [0.0710, 0.0846, 0.0586] | [0.7470, 0.9314, -0.9814] |

<details><summary>参考页面 Save Parameters 生成的 `MAGFit.param`（apm-copter.default.ref.json）</summary>

```
COMPASS_OFS_X,57.457035
COMPASS_OFS_Y,-91.1294
COMPASS_OFS_Z,22.036522
COMPASS_DIA_X,1
COMPASS_DIA_Y,1
COMPASS_DIA_Z,1
COMPASS_ODI_X,0
COMPASS_ODI_Y,0
COMPASS_ODI_Z,0
COMPASS_MOT_X,0
COMPASS_MOT_Y,0
COMPASS_MOT_Z,0
COMPASS_SCALE,1
COMPASS_ORIENT,0
COMPASS_OFS2_X,-1.254882
COMPASS_OFS2_Y,165.80257
COMPASS_OFS2_Z,149.28587
COMPASS_DIA2_X,1
COMPASS_DIA2_Y,1
COMPASS_DIA2_Z,1
COMPASS_ODI2_X,0
COMPASS_ODI2_Y,0
COMPASS_ODI2_Z,0
COMPASS_MOT2_X,0
COMPASS_MOT2_Y,0
COMPASS_MOT2_Z,0
COMPASS_SCALE2,1
COMPASS_ORIENT2,6
COMPASS_MOTCT,0
```

</details>

### apm-copter.window.ref.json

- 位置（参考页面填入）：lat=30.293764499999998, lon=104.3780558；分析时段：550 .. 800 s
- 期望场：declination=-2.607068°, inclination=47.674132°, intensity=0.507972 G；vector=[341.687157, -15.558158, 375.557589] mGauss
- 姿态源：EKF 3 IMU 1
- 方向检查：`Mag 2 correct orientation 6:Yaw270, second best orientation: 0:None, cost ratio: 7.94`
- 方向检查：`Mag 2 incorrect orientation 6:Yaw270, best orientation: 8:Roll180, second best orientation: 20:Roll270, cost ratio: 1.02`

**Compass 1**（coverage=0.0125, 现有校准加权 RMS=30.6891 mGauss, rotate=false, 当前 COMPASS_ORIENT=0, external=0）

| fit 源 | 自由度 | valid | mean_error (mGauss) | offsets [x,y,z] (mGauss) | scale | DIA [x,y,z] | ODI [x,y,z] | MOT [x,y,z] |
|---|---|---|---:|---|---:|---|---|---|
| No motor comp | offsets | true | 1.3080 | [98.3568, -100.7856, 102.0745] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | scale | false | — | — | — | — | — | — |
| No motor comp | iron | false | — | — | — | — | — | — |
| Battery 1 current | offsets | true | 1.2972 | [102.7687, -101.6388, 103.4394] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [-4.3615, 0.8434, -1.3493] |
| Battery 1 current | scale | false | — | — | — | — | — | — |
| Battery 1 current | iron | false | — | — | — | — | — | — |

**Compass 2**（coverage=0.0125, 现有校准加权 RMS=85.9560 mGauss, rotate=true, 当前 COMPASS_ORIENT=6, external=1）

| fit 源 | 自由度 | valid | mean_error (mGauss) | offsets [x,y,z] (mGauss) | scale | DIA [x,y,z] | ODI [x,y,z] | MOT [x,y,z] |
|---|---|---|---:|---|---:|---|---|---|
| No motor comp | offsets | true | 2.7619 | [20.8735, 196.4139, 152.8696] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | scale | false | — | — | — | — | — | — |
| No motor comp | iron | false | — | — | — | — | — | — |
| Battery 1 current | offsets | true | 2.4505 | [26.5840, 221.2843, 127.9518] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [-5.6453, -24.5863, 24.6331] |
| Battery 1 current | scale | false | — | — | — | — | — | — |
| Battery 1 current | iron | false | — | — | — | — | — | — |

<details><summary>参考页面 Save Parameters 生成的 `MAGFit.param`（apm-copter.window.ref.json）</summary>

```
COMPASS_OFS_X,98.356766
COMPASS_OFS_Y,-100.785614
COMPASS_OFS_Z,102.074524
COMPASS_DIA_X,1
COMPASS_DIA_Y,1
COMPASS_DIA_Z,1
COMPASS_ODI_X,0
COMPASS_ODI_Y,0
COMPASS_ODI_Z,0
COMPASS_MOT_X,0
COMPASS_MOT_Y,0
COMPASS_MOT_Z,0
COMPASS_SCALE,1
COMPASS_ORIENT,0
COMPASS_OFS2_X,20.87352
COMPASS_OFS2_Y,196.41386
COMPASS_OFS2_Z,152.86964
COMPASS_DIA2_X,1
COMPASS_DIA2_Y,1
COMPASS_DIA2_Z,1
COMPASS_ODI2_X,0
COMPASS_ODI2_Y,0
COMPASS_ODI2_Z,0
COMPASS_MOT2_X,0
COMPASS_MOT2_Y,0
COMPASS_MOT2_Z,0
COMPASS_SCALE2,1
COMPASS_ORIENT2,6
COMPASS_MOTCT,0
```

</details>

### apm-copter.dcm.ref.json

- 位置（参考页面填入）：lat=30.293764499999998, lon=104.3780558；分析时段：486.964969 .. 864.2646619999999 s
- 期望场：declination=-2.607068°, inclination=47.674132°, intensity=0.507972 G；vector=[341.687157, -15.558158, 375.557589] mGauss
- 姿态源：DCM
- 方向检查：`Mag 2 correct orientation 6:Yaw270, second best orientation: 0:None, cost ratio: 7.94`
- 方向检查：`Mag 2 correct orientation 6:Yaw270, second best orientation: 4:Yaw180, cost ratio: 6.63`

**Compass 1**（coverage=0.25, 现有校准加权 RMS=130.6367 mGauss, rotate=false, 当前 COMPASS_ORIENT=0, external=0）

| fit 源 | 自由度 | valid | mean_error (mGauss) | offsets [x,y,z] (mGauss) | scale | DIA [x,y,z] | ODI [x,y,z] | MOT [x,y,z] |
|---|---|---|---:|---|---:|---|---|---|
| No motor comp | offsets | true | 110.9148 | [109.9537, -92.4262, 30.5848] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | scale | true | 110.8293 | [106.7745, -91.4551, 31.6396] | 1.01138 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | iron | false | — | — | — | — | — | — |
| Battery 1 current | offsets | true | 96.5056 | [165.4626, -99.2848, 40.3658] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [-3.3766, 0.4172, -0.5950] |
| Battery 1 current | scale | true | 93.8549 | [151.2267, -99.5025, 48.9486] | 1.06349 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [-3.7612, 0.7911, -0.8260] |
| Battery 1 current | iron | true | 83.4018 | [169.2643, -108.8999, 74.8435] | 1.04874 | [0.9193, 0.9245, 1.1562] | [0.0327, -0.0445, -0.0098] | [-2.7874, 0.0674, -1.1465] |

**Compass 2**（coverage=0.25, 现有校准加权 RMS=222.9441 mGauss, rotate=true, 当前 COMPASS_ORIENT=6, external=1）

| fit 源 | 自由度 | valid | mean_error (mGauss) | offsets [x,y,z] (mGauss) | scale | DIA [x,y,z] | ODI [x,y,z] | MOT [x,y,z] |
|---|---|---|---:|---|---:|---|---|---|
| No motor comp | offsets | true | 200.5770 | [52.8320, 171.6728, 165.0958] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | scale | true | 182.8548 | [117.7817, 151.8335, 143.5479] | 0.81307 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | iron | true | 175.3173 | [164.4735, 145.3983, 162.7925] | 0.83180 | [0.8861, 1.0665, 1.0475] | [0.0765, 0.0104, 0.1440] | [0.0000, 0.0000, 0.0000] |
| Battery 1 current | offsets | true | 180.7873 | [95.5607, 127.4406, 231.1162] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [-2.5992, 2.6907, -4.0161] |
| Battery 1 current | scale | true | 173.4320 | [130.6531, 127.9773, 209.9589] | 0.87171 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [-1.9220, 1.6436, -3.1103] |
| Battery 1 current | iron | true | 169.4843 | [171.8514, 129.4261, 199.9445] | 0.86274 | [0.9076, 1.0385, 1.0540] | [0.0503, 0.0546, 0.0997] | [-1.4323, 1.0051, -2.9223] |

<details><summary>参考页面 Save Parameters 生成的 `MAGFit.param`（apm-copter.dcm.ref.json）</summary>

```
COMPASS_OFS_X,109.9537
COMPASS_OFS_Y,-92.42625
COMPASS_OFS_Z,30.584812
COMPASS_DIA_X,1
COMPASS_DIA_Y,1
COMPASS_DIA_Z,1
COMPASS_ODI_X,0
COMPASS_ODI_Y,0
COMPASS_ODI_Z,0
COMPASS_MOT_X,0
COMPASS_MOT_Y,0
COMPASS_MOT_Z,0
COMPASS_SCALE,1
COMPASS_ORIENT,0
COMPASS_OFS2_X,52.83195
COMPASS_OFS2_Y,171.67282
COMPASS_OFS2_Z,165.09576
COMPASS_DIA2_X,1
COMPASS_DIA2_Y,1
COMPASS_DIA2_Z,1
COMPASS_ODI2_X,0
COMPASS_ODI2_Y,0
COMPASS_ODI2_Z,0
COMPASS_MOT2_X,0
COMPASS_MOT2_Y,0
COMPASS_MOT2_Z,0
COMPASS_SCALE2,1
COMPASS_ORIENT2,6
COMPASS_MOTCT,0
```

</details>

### apm-copter.customloc.ref.json

- 位置（参考页面填入）：lat=40, lon=-105；分析时段：486.964969 .. 864.2646619999999 s
- 期望场：declination=7.506770°, inclination=66.148195°, intensity=0.515155 G；vector=[206.529095, 27.214898, 471.157889] mGauss
- 姿态源：EKF 3 IMU 1
- 方向检查：`Mag 2 correct orientation 6:Yaw270, second best orientation: 0:None, cost ratio: 7.94`
- 方向检查：`Mag 2 correct orientation 6:Yaw270, second best orientation: 0:None, cost ratio: 5.15`

**Compass 1**（coverage=0.25, 现有校准加权 RMS=206.4678 mGauss, rotate=false, 当前 COMPASS_ORIENT=0, external=0）

| fit 源 | 自由度 | valid | mean_error (mGauss) | offsets [x,y,z] (mGauss) | scale | DIA [x,y,z] | ODI [x,y,z] | MOT [x,y,z] |
|---|---|---|---:|---|---:|---|---|---|
| No motor comp | offsets | true | 148.4164 | [28.0638, 17.4806, 82.7603] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | scale | true | 130.9249 | [-4.8591, 16.0500, 84.1335] | 1.18361 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | iron | false | — | — | — | — | — | — |
| Battery 1 current | offsets | true | 145.4558 | [16.7201, 0.2493, 60.2771] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.7354, 1.1171, 1.4575] |
| Battery 1 current | scale | false | — | — | — | — | — | — |
| Battery 1 current | iron | false | — | — | — | — | — | — |

**Compass 2**（coverage=0.25, 现有校准加权 RMS=293.7941 mGauss, rotate=true, 当前 COMPASS_ORIENT=6, external=1）

| fit 源 | 自由度 | valid | mean_error (mGauss) | offsets [x,y,z] (mGauss) | scale | DIA [x,y,z] | ODI [x,y,z] | MOT [x,y,z] |
|---|---|---|---:|---|---:|---|---|---|
| No motor comp | offsets | true | 225.1701 | [-25.2719, 269.0858, 227.3382] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | scale | true | 224.2743 | [-14.9405, 269.5347, 226.9072] | 0.95358 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | iron | true | 212.4424 | [-18.4925, 281.1193, 205.8292] | 1.00481 | [0.9804, 0.9389, 1.0808] | [-0.0286, 0.0951, 0.1490] | [0.0000, 0.0000, 0.0000] |
| Battery 1 current | offsets | true | 215.0193 | [-45.7172, 212.4362, 261.3166] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [1.3254, 3.6725, -2.2028] |
| Battery 1 current | scale | true | 215.0009 | [-44.9124, 212.9540, 260.9089] | 0.99299 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [1.3607, 3.6176, -2.1651] |
| Battery 1 current | iron | true | 205.2807 | [-27.7102, 227.3313, 243.9310] | 1.01894 | [0.9390, 0.9769, 1.0840] | [-0.0424, 0.1109, 0.1147] | [0.5973, 3.2258, -2.4183] |

<details><summary>参考页面 Save Parameters 生成的 `MAGFit.param`（apm-copter.customloc.ref.json）</summary>

```
COMPASS_OFS_X,28.0638
COMPASS_OFS_Y,17.480616
COMPASS_OFS_Z,82.76027
COMPASS_DIA_X,1
COMPASS_DIA_Y,1
COMPASS_DIA_Z,1
COMPASS_ODI_X,0
COMPASS_ODI_Y,0
COMPASS_ODI_Z,0
COMPASS_MOT_X,0
COMPASS_MOT_Y,0
COMPASS_MOT_Z,0
COMPASS_SCALE,1
COMPASS_ORIENT,0
COMPASS_OFS2_X,-25.271927
COMPASS_OFS2_Y,269.08582
COMPASS_OFS2_Z,227.33815
COMPASS_DIA2_X,1
COMPASS_DIA2_Y,1
COMPASS_DIA2_Z,1
COMPASS_ODI2_X,0
COMPASS_ODI2_Y,0
COMPASS_ODI2_Z,0
COMPASS_MOT2_X,0
COMPASS_MOT2_Y,0
COMPASS_MOT2_Z,0
COMPASS_SCALE2,1
COMPASS_ORIENT2,6
COMPASS_MOTCT,0
```

</details>

### sample.default.ref.json

- 位置（参考页面填入）：lat=30.293013499999997, lon=104.3772877；分析时段：110.37758799999999 .. 241.277523 s
- 期望场：declination=-2.606829°, inclination=47.673176°, intensity=0.507968 G；vector=[341.691026, -15.556909, 375.549181] mGauss
- 姿态源：EKF 3 IMU 1
- 方向检查：`Mag 2 correct orientation 0:None, second best orientation: 2:Yaw90, cost ratio: 10.11`

**Compass 1**（coverage=0.625, 现有校准加权 RMS=843.1889 mGauss, rotate=false, 当前 COMPASS_ORIENT=0, external=0）

| fit 源 | 自由度 | valid | mean_error (mGauss) | offsets [x,y,z] (mGauss) | scale | DIA [x,y,z] | ODI [x,y,z] | MOT [x,y,z] |
|---|---|---|---:|---|---:|---|---|---|
| No motor comp | offsets | true | 408.2911 | [472.9144, 357.4441, -470.9206] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | scale | false | — | — | — | — | — | — |
| No motor comp | iron | false | — | — | — | — | — | — |
| Battery 1 current | offsets | true | 232.7134 | [86.1205, 76.7054, -87.6622] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [6.7088, 4.8693, -6.6475] |
| Battery 1 current | scale | false | — | — | — | — | — | — |
| Battery 1 current | iron | false | — | — | — | — | — | — |

**Compass 2**（coverage=0.625, 现有校准加权 RMS=163.6086 mGauss, rotate=true, 当前 COMPASS_ORIENT=0, external=1）

| fit 源 | 自由度 | valid | mean_error (mGauss) | offsets [x,y,z] (mGauss) | scale | DIA [x,y,z] | ODI [x,y,z] | MOT [x,y,z] |
|---|---|---|---:|---|---:|---|---|---|
| No motor comp | offsets | true | 144.5667 | [-50.5394, -14.7504, 55.6458] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | scale | true | 126.2764 | [-43.3402, -2.6695, 36.2447] | 1.17801 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | iron | true | 123.8998 | [-43.3578, 4.6311, 29.8781] | 1.19350 | [0.9856, 1.0073, 1.0071] | [-0.0142, -0.0088, -0.0639] | [0.0000, 0.0000, 0.0000] |
| Battery 1 current | offsets | true | 141.6929 | [-60.8552, -37.4037, 101.7298] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.1789, 0.3929, -0.7993] |
| Battery 1 current | scale | true | 124.9102 | [-48.2002, -30.7513, 36.4054] | 1.18127 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.1019, 0.5792, -0.0094] |
| Battery 1 current | iron | true | 123.5091 | [-46.3270, -13.0716, 29.8695] | 1.19300 | [0.9856, 1.0100, 1.0044] | [-0.0156, -0.0070, -0.0514] | [0.0489, 0.3442, 0.0048] |

<details><summary>参考页面 Save Parameters 生成的 `MAGFit.param`（sample.default.ref.json）</summary>

```
COMPASS_OFS_X,472.91437
COMPASS_OFS_Y,357.4441
COMPASS_OFS_Z,-470.92062
COMPASS_DIA_X,1
COMPASS_DIA_Y,1
COMPASS_DIA_Z,1
COMPASS_ODI_X,0
COMPASS_ODI_Y,0
COMPASS_ODI_Z,0
COMPASS_MOT_X,0
COMPASS_MOT_Y,0
COMPASS_MOT_Z,0
COMPASS_SCALE,1
COMPASS_ORIENT,0
COMPASS_OFS2_X,-50.53936
COMPASS_OFS2_Y,-14.750413
COMPASS_OFS2_Z,55.64583
COMPASS_DIA2_X,1
COMPASS_DIA2_Y,1
COMPASS_DIA2_Z,1
COMPASS_ODI2_X,0
COMPASS_ODI2_Y,0
COMPASS_ODI2_Z,0
COMPASS_MOT2_X,0
COMPASS_MOT2_Y,0
COMPASS_MOT2_Z,0
COMPASS_SCALE2,1
COMPASS_ORIENT2,0
COMPASS_MOTCT,0
```

</details>

### apm-copter-2.default.ref.json

- 位置（参考页面填入）：lat=30.293729799999998, lon=104.37802219999999；分析时段：124.10987499999999 .. 313.50980699999997 s
- 期望场：declination=-2.607057°, inclination=47.674088°, intensity=0.507972 G；vector=[341.687335, -15.558103, 375.557199] mGauss
- 姿态源：EKF 3 IMU 1
- 方向检查：`Mag 2 correct orientation 6:Yaw270, second best orientation: 28:Pitch90Roll90, cost ratio: 1.40`

**Compass 1**（coverage=0.0625, 现有校准加权 RMS=79.8588 mGauss, rotate=false, 当前 COMPASS_ORIENT=0, external=0）

| fit 源 | 自由度 | valid | mean_error (mGauss) | offsets [x,y,z] (mGauss) | scale | DIA [x,y,z] | ODI [x,y,z] | MOT [x,y,z] |
|---|---|---|---:|---|---:|---|---|---|
| No motor comp | offsets | true | 33.9488 | [45.0317, -101.8210, 124.7018] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | scale | true | 33.3963 | [45.8285, -110.3210, 135.5046] | 0.97115 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | iron | false | — | — | — | — | — | — |
| Battery 1 current | offsets | true | 30.4376 | [58.0400, -124.7356, 93.5738] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [-0.5173, 0.9113, 1.2379] |
| Battery 1 current | scale | true | 30.3048 | [55.4122, -128.5099, 99.1601] | 0.98536 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [-0.3912, 0.8793, 1.2126] |
| Battery 1 current | iron | true | 25.3637 | [59.6919, -135.1027, 107.7262] | 0.98074 | [0.9885, 0.9860, 1.0255] | [0.0792, 0.0353, 0.0399] | [-0.0240, 0.2376, 1.0347] |

**Compass 2**（coverage=0.0625, 现有校准加权 RMS=123.2014 mGauss, rotate=true, 当前 COMPASS_ORIENT=6, external=1）

| fit 源 | 自由度 | valid | mean_error (mGauss) | offsets [x,y,z] (mGauss) | scale | DIA [x,y,z] | ODI [x,y,z] | MOT [x,y,z] |
|---|---|---|---:|---|---:|---|---|---|
| No motor comp | offsets | true | 76.2499 | [36.7400, 215.1408, 122.1624] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | scale | true | 61.1878 | [42.8771, 149.6665, 205.3743] | 0.81376 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0000, 0.0000, 0.0000] |
| No motor comp | iron | false | — | — | — | — | — | — |
| Battery 1 current | offsets | true | 74.7473 | [36.6074, 177.2930, 137.5489] | 1.00000 | [1.0000, 1.0000, 1.0000] | [0.0000, 0.0000, 0.0000] | [0.0053, 1.5052, -0.6119] |
| Battery 1 current | scale | false | — | — | — | — | — | — |
| Battery 1 current | iron | false | — | — | — | — | — | — |

<details><summary>参考页面 Save Parameters 生成的 `MAGFit.param`（apm-copter-2.default.ref.json）</summary>

```
COMPASS_OFS_X,45.031727
COMPASS_OFS_Y,-101.821
COMPASS_OFS_Z,124.701836
COMPASS_DIA_X,1
COMPASS_DIA_Y,1
COMPASS_DIA_Z,1
COMPASS_ODI_X,0
COMPASS_ODI_Y,0
COMPASS_ODI_Z,0
COMPASS_MOT_X,0
COMPASS_MOT_Y,0
COMPASS_MOT_Z,0
COMPASS_SCALE,1
COMPASS_ORIENT,0
COMPASS_OFS2_X,36.74001
COMPASS_OFS2_Y,215.14084
COMPASS_OFS2_Z,122.16244
COMPASS_DIA2_X,1
COMPASS_DIA2_Y,1
COMPASS_DIA2_Z,1
COMPASS_ODI2_X,0
COMPASS_ODI2_Y,0
COMPASS_ODI2_Z,0
COMPASS_MOT2_X,0
COMPASS_MOT2_Y,0
COMPASS_MOT2_Z,0
COMPASS_SCALE2,1
COMPASS_ORIENT2,6
COMPASS_MOTCT,0
```

</details>

## 容差（`sources.json.tolerances`）

实测 RGCS Rust 与参考的最大绝对差 **< 1e-9**（5 个场景、全部 fit 字段；WMM/四元数逐行移植，QR 与 ml-matrix 的 Householder QR 同构）。测试容差留 3–7 个数量级余量：

- 期望场向量 1e-3 mGauss；经纬度 1e-6°；coverage 1e-12；现有校准 mean_error 0.01 mGauss；
- 拟合 offsets 0.05 mGauss；scale / diagonals / off_diagonals / motor 2e-4；mean_error 0.01 mGauss；cost ratio 0.01（参考 console 只打印 2 位小数）；
- 有效参数（应用参考 `.param` vs 我们的 `param_text` 后）1e-3（按 f32 参数文件精度）。

## 已知差异（与上游 6a1e594）

- **`param_text` 只写差异项**：参考 `Save Parameters` 固定写全 13 项/罗盘 + `COMPASS_MOTCT`；RGCS 只写相对当前参数会改变的值（offsets 拟合时若当前 DIA/ODI/SCALE 非恒等，会写重置值 1/0/1，因为该拟合以单位铁磁矩阵为前提）。黄金测试把两边分别应用到同一当前参数后逐项比较最终有效参数（一致）。示例：`apm-copter.default` 的参考 `.param` 与我们的 `param_text` 文本不同，但最终参数相同；`sample.default` 里当前 `COMPASS_SCALE=0` 非法，我们的 scale/offsets fit 会写 `COMPASS_SCALE,1`。
- **`motor="throttle"` 为 RGCS 扩展**：上游 6a1e594 只实现 BAT.Curr 电流补偿（`COMPASS_MOTCT=2`）；RGCS 额外支持 `COMPASS_MOTCT=1`：取 `CTUN.ThO`（最大值>1.5 时按 0..100 百分数 /100 归一）或 `RCOU.C3`，插值到 MAG 时刻。无真实参考输出，只有合成数据单测（`magfit::tests::synthetic_motor_current_recovers_truth` 覆盖电流；油门源未在真实日志上验证）。
- **位置提取**：参考页面实测取 ORGN 的 `Type==0`（实例 0）末点（apm-copter: 30.2937645,104.3780558；sample: 30.2930135,104.3772877）；RGCS 复刻此行为（`instance_field_name` 对 ORGN 特判 `Type`，再回退 POS → `AHRS_ORIGIN_LAT/LON` → GPS 扩展兜底）。
- **方向 fix 路径**：`check` 路径（最佳/次佳/ratio/confident/chosen）与参考逐项对齐（含窗口场景失败置信度、apm-copter-2 的 1.40）；`fix90`/`fix45` 的“采用 best + 写 ORIENT”未找到天然装错方向的真实日志，由合成日志单测覆盖（含 45° 仅 fix45 可选）。
- **缺参数/缺位置**：上游会弹 alert 或传播 NaN；RGCS 用 ArduPilot 默认值降级并写 `warnings`，缺位置且未给 `lat/lon` 时报 `BadParams`。
- 未移植：Plotly UI、yaw-change 曲线、`Open In`、器件名解码、参数元数据；`plot` 只提供误差/场强曲线（≤2000 点/序列）。

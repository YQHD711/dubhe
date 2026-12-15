# RotationCheck 黄金夹具（真实 WebTools 输出）

> 参考仅用于验收，不随 RGCS 分发；本目录只保存元数据、真实参考数值与小型真实日志样本。

## 参考来源

- 上游：ArduPilot WebTools，commit `6a1e594e0d26f7905c6dcdbdbb68e4f529c58e49`（GPL-3.0-only）。
- 参考页面：`RotationCheck/index.html`（真实页面，Edge headless + CDP 驱动）。
- 上游文件 SHA-256（见 `golden.json.reference.file_sha256`）：
  - `RotationCheck/RotationCheck.js` = `351a16cf192e7a75d34df01b3db989b2af273db3fe9effe024c1fb2c6618d9e8`
  - `RotationCheck/Matrix3.js` = `4b8cb1fc1f3cb4270f7c14900b0cc8b6d4363c1b5eda03f8d4119470baffb396`
  - `RotationCheck/index.html` = `6cc577318615d9018580ba271432bf37e7a018593d66d200fbbf2d1ca2aefb1b`
- 本地参考运行留档（不进分发）：`G:/RGCS/nextgcs/.tmp/webtools/rotation-ref/`
  - `extract.mjs`：本地静态站点（上游 RotationCheck + mirror 的 modules/plotly.js、Libraries、images）加载真实页面；对 44 个标准旋转设置 `#rotations` 的 change，对 8 个自定义案例设置 `#rotations=101/102` 与三个角度输入框的 change；读取 DOM、`rotations_plot.data` 的 plot 端点、`Matrix3` 的 from_rotation/from_euler/to_euler/to_euler312/rotate 返回值。
  - `ref.json`：页面原始观测。`make_golden.cjs` 由它生成 `golden.json`（补入万向锁规范解与日志参考元数据）。

## golden.json 内容

- `reference`：上游、commit、文件 sha256、运行方式、抓取时间。
- 结果中的 `catalog`（46 项旋转目录）由本夹具的 `page.options` / `standards[].name` / `standards[].enum_name` / `page.euler_table` 黄金断言。
- `tolerances`：`matrix_abs=1e-12`、`euler_deg_abs=1e-9`、`rotated_axis_abs=1e-12`、`euler_consistency_abs=1e-9`、`roundtrip_abs=1e-9`、`standard_match_abs=1e-6`。
- `page`：真实页面 `rotations_plot` 的 origin_size=0.2、旋转轴长 0.3、轴标题/颜色、场景范围/相机、参考轴端点、下拉表 46 项、页面加载时校验过的 `euler` 表（44 项）。
- `standards`：44 个标准旋转（0..=43）：上游下拉标签、`ROTATION_*` 枚举名、角度输入盒值 `euler_input_deg`、页面 `from_rotation` 矩阵（3x3）、页面 plot 的旋转轴端点 `rotated_axes`（0.3 长度）、WebTools `to_euler()`/`to_euler312()` 原始输出（度）以及 RGCS 修正后的 `euler_deg`/`euler_312_deg`、修正标志。
- `customs`：8 个自定义角度案例（rotation 101/102 与 roll/pitch/yaw 输入值、DOM 实际值、页面 `from_euler` 矩阵、plot 端点、原始/规范欧拉角、由黄金矩阵推导的等价标准编号 `expected_matches`）。
- `gimbal_lock_fix_ids_321`（24,25,28,29,30,33,34,35）与 `gimbal_lock_fix_ids_312`（16,17,18,19,20,21,22,23,31,32,36,37）。
- `upstream_euler_bug`：WebTools 万向锁缺陷的输入/期望（上游实际返回）/RGCS 实际值/依据。
- `log_reference`：真实日志 `apm-copter.bin` 的 SHA-256 与原始 PARM 末值；`log_context` 不是 WebTools RotationCheck 的输出，是 RGCS 扩展，供验证日志方向检查。

## 与 WebTools 的已知差异（正确性优先）

WebTools `Matrix3.to_euler()` / `to_euler312()` 在万向锁且矩阵含带符号零时返回不能回代重建矩阵的欧拉角：

| 输入 | 矩阵 | WebTools 返回（golden upstream） | RGCS 规范解（golden euler_deg） | 依据 |
|---|---|---|---|---|
| `rotation=24` Pitch90 | `[[0,0,1],[0,1,0],[-1,0,0]]` | 321: `[-180°, 90°, 0°]` | `[0°, 90°, 0°]` | from_euler(WebTools 值) 回代最大矩阵差 **2.0**；规范解回代误差 6.1e-17 |
| `rotation=16` Roll90 | `[[1,0,0],[0,0,-1],[0,1,0]]` | 312: `[90°, 0°, -180°]` | `[90°, 0°, 0°]` | from_euler312(WebTools 值) 回代最大矩阵差 **2.0**；规范解回代误差 6.1e-17 |

RGCS 的 `euler_upstream_deg` / `euler_312_upstream_deg` 仍原样保留 WebTools 输出，测试同时断言二者与页面原始值一致。`euler_deg` / `euler_312_deg` 是修正后、可回代重建页面矩阵的规范解；其余 36 / 32 个标准旋转与全部 8 个自定义案例两者一致。详见 `src/rotation_check.rs` 模块头「与 WebTools 的差异」。

## 日志参考

- `apm-copter.bin`：复制自 `G:/RGCS/nextgcs/data/logs/apm-copter.bin`（3,627,277 B），
  SHA-256 = `8f60efb4daf249c650d1eb9d90eca5319184a53bb1e4f91ef81c6eba52ca6ae4`。
- 相关 PARM 末值：`AHRS_ORIENTATION=0`、`COMPASS_ORIENT=0`、`COMPASS_ORIENT2=6`（Yaw270）、
  `COMPASS_ORIENT3=0`、`COMPASS_EXTERNAL=0`、`COMPASS_EXTERN2=1`、`COMPASS_EXTERN3=0`、
  `COMPASS_USE=1`、`COMPASS_USE2=1`、`COMPASS_USE3=0`、`COMPASS_DEV_ID=1122305`、
  `COMPASS_DEV_ID2=658961`、`COMPASS_DEV_ID3=0`。
- 期望（RGCS `log_context`）：AHRS=0 None 有效；罗盘 1/3 为内部 → 跟随 AHRS（None），罗盘 2 为外部 →
  `COMPASS_ORIENT2=6`（Yaw270）生效；默认选中 None 时 matching=[1,3]、mismatching=[2]；
  显式选 `rotation=6` 时 matching=[2]、mismatching=[1,3]。
- 这些 PARM 末值由原始二进制 PARM 记录独立读取（Node 扫描 16 字节名 + float32 值），
  并与 logparse 解析结果在测试中对应；`log_context` 的完整 schema 见模块头。

## 测试

```powershell
cargo test -p logtools --lib rotation_check          # 16 个单元测试
cargo test -p logtools --test rotation_check_golden   # 4 个黄金测试（44 标准 + 8 自定义 + 页面目录 + 真实日志）
```

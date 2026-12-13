# 贡献指南（RGCS / RGCS）

谢谢愿意花时间。这个项目连的是真飞控、能写参数、能刷固件，所以对"证据"的要求比一般项目高一点——
下面这些不是流程洁癖，每一条都对应过真实事故。

## 0. 动手之前

| 先读 | 为什么 |
|---|---|
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | 环境、架构、目录、构建/打包/调试手段 |
| [docs/PITFALLS.md](docs/PITFALLS.md) | 踩过的坑，每条都有现象与根因；很多"新 bug"在这里 |
| [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) | 哪些结论有实测数字，哪些明确标着"没验证" |
| [proto/](proto/) | 前后端契约；改字段必须三方同步（见 DEVELOPMENT §5） |

## 1. 提交流程

```bash
git checkout -b fix/right-click-menu-position
# ...改...
cargo fmt --all
powershell -File scripts/pre-commit.ps1     # 与 CI 对齐的门禁
git commit -s -m 'fix(web): 右键菜单在面板右侧翻到另一侧'
git push origin HEAD
```

### 提交信息

格式与现有历史一致：**`type(scope): 中文描述`**，`type` 取 `feat` / `fix` / `docs` / `test` /
`chore` / `refactor` / `perf`；`scope` 用模块名（`web` / `map` / `server` / `gcsd` / `desktop`…）。
正文写**为什么**，不写"修改了 xx 文件"。

### DCO：每个提交都要 `Signed-off-by`

`git commit -s` 会自动加一行：

```
Signed-off-by: Your Name <you@example.com>
```

它表示**你有权提交这段代码，并同意它按本仓库的 GPL-3.0-or-later 分发**。
CI 会逐个检查 PR 里的提交（缺了就红）。这一条不是为了形式——没有它，
维护者就无法在将来做双许可（GPL + 商业授权），项目的可持续性会被稀释。

## 2. 代码要求

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
pnpm -C web check && pnpm -C web test && pnpm -C web lint
```

契约检查（改字段/面板/文案时必跑）：

```bash
node scripts/check-dsl-types.mjs
node scripts/check-proto-types.mjs
node scripts/check-frame-fields.mjs
node scripts/check-i18n.mjs
```

## 3. PR 里请带上证据

- **现象**：怎么复现（点哪里、连什么链路、`--synth` 还是 SITL）。
- **根因**：一句话说清为什么错。看不出来就写"不确定"，别编。
- **验证**：命令与输出、截图、日志片段；涉及 UI 的给改前/改后。
- **影响面**：会不会动到上传/刷写/参数写入这类危险路径；动了就说明如何回滚。

> 涉及飞控写操作的改动（参数写入、任务上传、固件刷写、执行器测试），请**在 SITL 或拆桨的
> 台架上**验证并写明，不要只在合成数据（`--synth`）上测过就提交。

## 4. 不要提交这些

- 真实飞控日志（`.bin` / `.tlog` / `.mcap`）、串口转储、含 GPS 坐标的现场数据；
- 任何密钥 / token / 私有地图源 key（`data/providers.yaml` 只放公开瓦片源）；
- `web/dist`、`target/`、`desktop/binaries/` 等产物（已在 `.gitignore`）。

## 5. 许可证

提交即表示同意以 **GPL-3.0-or-later** 分发你的贡献（见 [LICENSE](LICENSE)）。
如果你所在的组织需要 CLA 或双许可安排，请先通过 [SECURITY.md](SECURITY.md) 里的联系方式沟通。

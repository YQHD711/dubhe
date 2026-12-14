# data/ 下的参数元数据

这两个文件是**参数面板的说明书来源**。删掉它们飞控照样能连、参数照样能读写，
只是面板上没有人类名、单位、范围、枚举。

| 文件 | 固件 | 条数 | 枚举定义 | 格式 |
|---|---|---|---|---|
| `apm.pdef.xml` | ArduPilot | 4691 | 有（pdef 自带） | pdef |
| `px4-parameters.xml` | PX4 | 3092 | 有（10690 条，见下） | v3 |

## px4-parameters.xml 的枚举定义是**嫁接来的**

2026-12-13 换成 PX4 1.18 时，用的那份文件里 `<values>` / `<bitmask>` 一个都没有
（1.15 的老文件有 10690 条枚举值），后果是**所有 PX4 枚举参数在界面上都变成
「该参数没有枚举定义」**——既不显示当前值也不能改。文件能解析、参数条数还从
2918 涨到 3092，所以构建和启动全都没有报错。

现在这份文件是 1.18 的骨架 + 从 1.15 按名字嫁接回来的枚举/默认值：

```
node scripts/merge-px4-meta.mjs          # 补齐（幂等：已有 <values> 的参数不动）
node scripts/merge-px4-meta.mjs --check  # 只统计当前文件的枚举覆盖率
```

嫁接的原则写在脚本头部：名字、类型、说明、单位、量程用 1.18 的；
`<values>` / `<bitmask>` / `default` / `boolean` / `<reboot_required>` 从 1.15 搬。
`type` 不一致的参数**跳过并打印**（类型变了说明语义变了）。

**拿到真正的带枚举 1.18 文件时，直接替换本文件即可**，脚本不必再跑。
替换后要核对两件事，否则会重演上面那次事故：

```
grep -c '<value ' data/px4-parameters.xml        # 不能是 0
grep -c '<parameter ' data/px4-parameters.xml    # 条数对不对
```

gcsd 启动时也会自检：枚举条目为 0 会打一条 WARN（「枚举类参数只能按编号填」）。

## 为什么要两份

两边的参数表**没有任何交集可以借用**：名字不重合（`ATC_RAT_RLL_P` vs `MC_ROLLRATE_P`），
格式也不同。所以后端启动时两份都加载，认到固件后选一份用。

**飞控不提供参数元数据**——PX4 固件不通过 MAVLink 发这个，ArduPilot 也是靠发布 pdef。
所以「元数据」这一层注定是本地的文件，QGC 也一样（它缓存在
`<UserData>/ParameterFactMetaData.xml`）。

## 什么时候该更新

参数面板的统计行会显示：
```
PX4 parameters.xml PX4 1.18（3092 条 · 枚举 10690）
元数据比固件旧 3 代 · 换新文件可补全说明
```

或者看覆盖率：
```
覆盖率 88%（1062/1200）
```
那 138 个没有元数据的参数，就是固件比元数据新的部分。**功能不受影响**
（参数照样读写），只是没有说明文字。

判据是**次版本号差 ≥ 2** 才提示。差 1 代通常是新增参数没写说明，不值得打扰。

## 怎么更新

### PX4

取任何一份 `parameters.xml`（v3 格式）：

```
1. QGroundControl 的缓存（最省事，直接拷）
   Windows  %APPDATA%/QGroundControl/ParameterFactMetaData.xml
   macOS    ~/Library/Application Support/QGroundControl/ParameterFactMetaData.xml
   Linux    ~/.config/QGroundControl/ParameterFactMetaData.xml

2. PX4 官方参数参考导出的 XML（版本与固件一致时最准）
```

替换后**重启 gcsd**（元数据在启动时加载一次），或用 `--px4-meta <路径>` 指向新文件。

### ArduPilot

```
1. 从 ArduPilot 的 parameter repository 取对应版本的 apm.pdef.xml
2. ardupilot/Tools/autotest/param_metadata/param_parse.py 可以自己生成
```

或用 `--pdef <路径>` 指向新文件。

## 文件头里的版本

PX4 的 v3 格式自带版本：
```xml
<parameter_version_major>1</parameter_version_major>
<parameter_version_minor>15</parameter_version_minor>
```

界面上的 `PX4 1.15` 就是从这里来的。pdef 没有这个字段，所以 ArduPilot 那边只显示条数。

## 解析器在哪

```
crates/params/src/pdef.rs   ArduPilot pdef 格式
crates/params/src/px4.rs    PX4 v3 格式
```

两者的字段一一对应，解析后都变成同一个 `ParamIndex`：
```text
pdef (ArduPilot)              parameters.xml (PX4)
<param name= humanName=>      <parameter name= type=>
  <field name="Range">x y</>   <range>min max</range>
  <field name="Units">m</>     <units>m</units>
  <values><value code=>text</>  <values><value code=>text</>
  <bitmask><bit code=>text</>   <bitmask><bit code=>text</>
  <documentation>…</>           <long_desc>…</long_desc>
  humanName 属性                 <short_desc>…</short_desc>
```

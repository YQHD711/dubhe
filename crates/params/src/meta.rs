//! 参数元数据与内存索引（T1-001）。
//!
//! 索引结构是"结构体数组 + 哈希表 + 预小写缓存"：
//! - `params`：按 name 字典序排好的全部条目（保证搜索结果稳定、可复现）；
//! - `by_name`：name -> 下标，O(1) 精确查找；
//! - `name_lower` / `human_lower`：与 `params` 等长的全小写副本，搜索时不再每次分配。
//!
//! 为什么不是一上来就 SQLite：6092 条元数据总内存约 2~3 MB，串行扫描一次小写表约
//! 10~30 µs（实测见 tests/live_pdef.rs），落盘版只会更慢。上 SQLite 留给 T3+ 的
//! "跨机型/多版本 pdef 持久化"，本阶段不需要。
//!
//! # 为什么不做「按固件版本选 pdef」
//!
//! 想按版本选，先要有多份 pdef。而：
//!
//! 1. `data/apm.pdef.xml` 本身**没有任何版本戳**（`<paramfile>` 只有 `<vehicles>`/`<libraries>`，
//!    里面那条 `FORMAT_VERSION` 是 EEPROM 格式号，与固件版本无关），
//!    所以「这份 pdef 是哪个版本生成的」在文件里查不到；
//! 2. 官方 pdef 由 ArduPilot 的 `param_parse.py` 从源码生成，拿不到别的版本就必须联网下载，
//!    这条被排除；
//! 3. 仓库里只有这一份文件（实测由 Mission Planner 转出，唯一名字 4691 条），而且它**跨版本合并**：
//!    同时含 `PSC_POSXY_P`（旧）与 `PSC_NE_POS_P`（4.6+）两代命名，`WPNAV_*`（11 条）与
//!    `LOIT_*`（16 条）并存 —— 它不是「某一个版本的参数表」，所以连「这份 pdef 属于哪一代」
//!    都无法可靠推断（按标志名一猜就落到两代都有的情形）。
//!
//! 结论：**不猜版本，只报观测值**。匹配程度由 [`crate::PdefCoverage`] 如实统计
//! （飞控有多少参数、其中多少有元数据、pdef 里多少条飞控没有），界面据此提示
//! 「元数据与固件不匹配」，而不是假装匹配、也不假装知道是哪一版。

use std::collections::{BTreeMap, HashMap};

/// 参数的用户等级（对应 pdef.xml 里 `<param user="...">` 属性）。
///
/// 实测本机 pdef.xml 只出现 `Advanced`(2957) / `Standard`(1889) 两种；
/// ArduPilot 源码里还存在 `Mandatory`，将来出现未知值时落到 [`UserLevel::Other`]，
/// 不丢信息、也不 panic。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UserLevel {
    /// 普通用户需要关心的参数
    Standard,
    /// 高级参数（默认不展示，除非用户打开"显示高级"）
    Advanced,
    /// 关键参数（ArduPilot 文档里给 Mandatory，本机 pdef 未出现）
    Mandatory,
    /// 未知等级，原样保留
    Other(String),
}

impl UserLevel {
    /// 从 pdef.xml 的 `user` 属性解析；缺省视为 [`UserLevel::Standard`]。
    pub fn from_pdef(s: &str) -> Self {
        match s.trim() {
            "Standard" => UserLevel::Standard,
            "Advanced" => UserLevel::Advanced,
            "Mandatory" => UserLevel::Mandatory,
            "" => UserLevel::Standard,
            other => UserLevel::Other(other.to_string()),
        }
    }

    /// 该等级在 UI 上是否默认可见（Standard 可见，其余默认折叠）。
    pub fn visible_by_default(&self) -> bool {
        matches!(self, UserLevel::Standard)
    }
}

/// 参数的取值区间（pdef.xml `<field name="Range">min max</field>`，两端闭区间）。
///
/// 单位与参数本身一致，见 [`ParamMeta::units`]。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ParamRange {
    /// 允许的最小值
    pub min: f64,
    /// 允许的最大值
    pub max: f64,
}

impl ParamRange {
    /// 值是否落在区间内（含两端）。
    pub fn contains(&self, v: f64) -> bool {
        v >= self.min && v <= self.max
    }
}

/// 单条参数的完整元数据。
///
/// 单位/来源：全部字段来自 `data/apm.pdef.xml`（ArduPilot 4.x 参数文档），
/// 不做单位换算。
#[derive(Debug, Clone, PartialEq)]
pub struct ParamMeta {
    /// 参数名，**已剥掉 `<vehicle>:` 前缀**（飞控 PARAM_VALUE 里的写法），
    /// 例如 pdef 里的 `ArduCopter:FORMAT_VERSION` -> `FORMAT_VERSION`。
    pub name: String,
    /// 机型名。<vehicles> 段里的参数是 `Some("ArduCopter")`；
    /// <libraries> 段里的库参数（所有机型共用）是 `None`。
    pub vehicle: Option<String>,
    /// 该参数所在 `<parameters name="...">` 分组名。机型段是机型名，库段是前缀块名（如 `ATC_`）。
    pub group: String,
    /// 人类可读名（pdef `humanName` 属性）。可能为空串。
    pub human_name: String,
    /// 说明文本（pdef `documentation` 属性，已反转义 `&quot;` 等实体）。可能为空串。
    pub documentation: String,
    /// 用户等级（pdef `user` 属性）。
    pub user_level: UserLevel,
    /// 单位（pdef `<field name="Units">`），例如 `Hz` / `m/s` / `centidegree`。
    pub units: Option<String>,
    /// 取值范围（pdef `<field name="Range">`）。
    pub range: Option<ParamRange>,
    /// 步进（pdef `<field name="Increment">`），用于展示层决定保留几位小数。
    pub increment: Option<f64>,
    /// 位掩码说明：`(bit 位号, 该位含义)`，来自 `<bitmask><bit code="n">text</bit></bitmask>`。
    pub bitmask: Vec<(u8, String)>,
    /// 枚举说明：`(取值, 该值含义)`，来自 `<values><value code="n">text</value></values>`。
    pub values: Vec<(f64, String)>,
}

impl ParamMeta {
    /// 是否"裸参数"：pdef 里没有任何 `<field>/<bitmask>/<values>` 子元素
    /// （`humanName` / `documentation` / `user` 是标签属性，永远存在，不算元数据字段）。
    pub fn is_bare(&self) -> bool {
        self.units.is_none()
            && self.range.is_none()
            && self.increment.is_none()
            && self.bitmask.is_empty()
            && self.values.is_empty()
    }

    /// 把位掩码值翻译成 "0:Roll, 1:Pitch" 形式的人话（未置位的跳过；全 0 返回空串）。
    pub fn describe_bitmask(&self, value: u32) -> String {
        let mut out = Vec::new();
        for (bit, text) in &self.bitmask {
            if value & (1u32 << (*bit as u32)) != 0 {
                out.push(format!("{bit}:{text}"));
            }
        }
        out.join(", ")
    }
}

/// 索引统计，供启动日志与验收报告使用。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IndexStats {
    /// 参数总数
    pub total: usize,
    /// 按机型分组计数；`None` 机型（库参数）记在 key `"<libraries>"` 下。
    pub by_vehicle: BTreeMap<String, usize>,
    /// 分组（`<parameters name>`）数量
    pub groups: usize,
    /// 带位掩码的参数数
    pub with_bitmask: usize,
    /// 带枚举值的参数数
    pub with_values: usize,
    /// 带取值范围/步进的参数数
    pub with_range: usize,
    /// 完全没有任何可选元数据字段的参数数（仍需能展示名字与值）
    pub bare: usize,
    /// 被丢弃的重复定义条数（pdef 里同名参数出现多次，见 [`ParamIndex::duplicates_dropped`]）
    pub duplicates_dropped: usize,
}

/// 参数元数据内存索引（只读，构建后并发安全）。
#[derive(Debug, Default)]
pub struct ParamIndex {
    /// 按 name 字典序排列的全部条目
    params: Vec<ParamMeta>,
    /// name -> params 下标
    by_name: HashMap<Box<str>, u32>,
    /// 与 params 等长的全小写 name（搜索加速，避免每次 to_lowercase 分配）
    name_lower: Vec<Box<str>>,
    /// 与 params 等长的全小写 human_name
    human_lower: Vec<Box<str>>,
    /// 解析时丢弃的同名重复定义条数。
    ///
    /// 实测本仓 pdef.xml 有 6092 条 `<param>`，但只有 5855 个不同名字：
    /// ArduPilot 的参数文档生成器会把库参数（例如 `ATC_RAT_RLL_P`）输出多份，
    /// 内容只在 `Range` 等字段上略有差异。索引按名字唯一，**保留文件中第一次出现的那条**。
    duplicates_dropped: usize,
}

impl ParamIndex {
    /// 从解析结果构建索引（内部使用；外部走 [`crate::load_pdef_file`] / [`crate::parse_pdef_str`]）。
    pub(crate) fn from_params(mut params: Vec<ParamMeta>) -> Self {
        // 排序保证搜索结果与调用顺序无关；stable sort + dedup 保留同名条目里**先出现**的一条。
        let raw_len = params.len();
        params.sort_by(|a, b| a.name.cmp(&b.name));
        params.dedup_by(|a, b| a.name == b.name);
        let duplicates_dropped = raw_len - params.len();

        let mut by_name = HashMap::with_capacity(params.len());
        let mut name_lower = Vec::with_capacity(params.len());
        let mut human_lower = Vec::with_capacity(params.len());
        for (i, p) in params.iter().enumerate() {
            by_name.insert(p.name.clone().into_boxed_str(), i as u32);
            name_lower.push(p.name.to_lowercase().into_boxed_str());
            human_lower.push(p.human_name.to_lowercase().into_boxed_str());
        }
        Self {
            params,
            by_name,
            name_lower,
            human_lower,
            duplicates_dropped,
        }
    }

    /// 解析时被丢弃的同名重复定义条数（0 表示 pdef 没有重复）。
    pub fn duplicates_dropped(&self) -> usize {
        self.duplicates_dropped
    }

    /// 参数总数。
    pub fn len(&self) -> usize {
        self.params.len()
    }

    /// 是否为空索引。
    pub fn is_empty(&self) -> bool {
        self.params.is_empty()
    }

    /// 空索引：**一份元数据都没有**时的占位。
    ///
    /// 用途是「只装了 PX4 参数表、没有 apm.pdef.xml」这种部署 —— 两套固件用两套
    /// 互不相干的文件，缺了另一套不该把整个参数通道关掉（实测就是这么关掉的：
    /// 纯 PX4 用户连上后参数面板什么都读不到，日志里只说「pdef 找不到」）。
    ///
    /// 语义必须明确：查什么都是「没有」，`len()` 为 0，绝不能伪装成有元数据
    /// —— 界面上「这个固件没有此参数」与「我们没有这份文档」是两件事。
    pub fn empty() -> Self {
        Self::from_params(Vec::new())
    }

    /// 按名字精确查找（大小写敏感，与飞控协议一致）。
    pub fn get(&self, name: &str) -> Option<&ParamMeta> {
        self.by_name.get(name).map(|&i| &self.params[i as usize])
    }

    /// 按字典序遍历全部参数。
    pub fn iter(&self) -> impl Iterator<Item = &ParamMeta> {
        self.params.iter()
    }

    /// 按（字典序）位置取一条 —— WS 分页用，避免为每一页重新分配一次迭代器。
    pub fn get_at(&self, i: usize) -> Option<&ParamMeta> {
        self.params.get(i)
    }

    /// 搜索 API（T1-001 验收项）。
    ///
    /// - 大小写不敏感；
    /// - 匹配 name 前缀、name 子串、humanName 子串；
    /// - 排序优先级：**name 前缀 > name 子串 > humanName 子串**，同档内按 name 字典序；
    /// - 空查询返回前 `limit` 条（按 name 字典序），方便 UI 首屏列表；
    /// - `limit == 0` 返回空。
    ///
    /// 复杂度：O(n)，n = 参数总数（6092），无分配（除结果 Vec）。
    pub fn search(&self, q: &str, limit: usize) -> Vec<&ParamMeta> {
        if limit == 0 {
            return Vec::new();
        }
        let q = q.trim();
        if q.is_empty() {
            return self.params.iter().take(limit).collect();
        }
        let ql = q.to_lowercase();

        // 三档结果分桶收集；第一档一旦够数即可提前返回（已是最高优先级）。
        let mut tier0: Vec<&ParamMeta> = Vec::new();
        let mut tier1: Vec<&ParamMeta> = Vec::new();
        let mut tier2: Vec<&ParamMeta> = Vec::new();
        for (i, p) in self.params.iter().enumerate() {
            let name = &self.name_lower[i];
            if name.starts_with(ql.as_str()) {
                if tier0.len() < limit {
                    tier0.push(p);
                    if tier0.len() == limit && tier1.is_empty() && tier2.is_empty() {
                        return tier0;
                    }
                }
            } else if name.contains(ql.as_str()) {
                if tier1.len() < limit {
                    tier1.push(p);
                }
            } else if self.human_lower[i].contains(ql.as_str()) && tier2.len() < limit {
                tier2.push(p);
            }
        }

        let mut out = tier0;
        for hit in tier1.into_iter().chain(tier2) {
            if out.len() >= limit {
                break;
            }
            out.push(hit);
        }
        out
    }

    /// 索引统计（总数 / 按机型分组 / 各类可选元数据覆盖情况）。
    pub fn stats(&self) -> IndexStats {
        let mut st = IndexStats {
            total: self.params.len(),
            ..Default::default()
        };
        let mut groups = std::collections::BTreeSet::new();
        for p in &self.params {
            let key = p
                .vehicle
                .clone()
                .unwrap_or_else(|| "<libraries>".to_string());
            *st.by_vehicle.entry(key).or_insert(0) += 1;
            groups.insert(p.group.clone());
            if !p.bitmask.is_empty() {
                st.with_bitmask += 1;
            }
            if !p.values.is_empty() {
                st.with_values += 1;
            }
            if p.range.is_some() || p.increment.is_some() {
                st.with_range += 1;
            }
            if p.is_bare() {
                st.bare += 1;
            }
        }
        st.groups = groups.len();
        st.duplicates_dropped = self.duplicates_dropped;
        st
    }
}

#[cfg(test)]
mod empty_index_tests {
    use super::ParamIndex;

    /// 空索引必须「什么都不认识」，而不是伪装成有元数据。
    ///
    /// 存在理由：只装了 PX4 参数表、没有 apm.pdef.xml 的部署用 [`ParamIndex::empty`]
    /// 占位。它一旦能查到东西（或 `is_empty()` 撒谎），界面上
    /// 「这个固件没有此参数」和「我们没有这份文档」就再也分不出来。
    #[test]
    fn empty_index_knows_nothing() {
        let idx = ParamIndex::empty();
        assert_eq!(idx.len(), 0);
        assert!(idx.is_empty());
        assert!(idx.get("ATC_RAT_RLL_P").is_none());
        assert!(idx.get_at(0).is_none());
        assert!(idx.search("pid", 10).is_empty());
        assert_eq!(idx.iter().count(), 0);
        let st = idx.stats();
        assert_eq!(st.total, 0);
        assert_eq!(st.with_values, 0);
        assert_eq!(st.duplicates_dropped, 0);
    }
}

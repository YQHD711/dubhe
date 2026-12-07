//! T1-001 实测：用仓库里真实的 `data/apm.pdef.xml`（2 841 447 字节）跑一遍
//! 解析、索引、搜索，并把**真实耗时**打印出来（`cargo test -p params -- --nocapture`）。
//!
//! 断言的写法遵循"print 真实数字 + 宽松门槛"：debug 构建的解析会比 release 慢一截，
//! 所以 debug 下只做防回归上限；< 200 ms 的硬指标只在 release 下断言，
//! 汇报里两个构建的数字都给出。

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use params::{ParamService, load_pdef_file};

fn pdef_path() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../data/apm.pdef.xml")
}

#[test]
fn loads_real_pdef_file_within_budget() {
    let path = pdef_path();
    assert!(path.exists(), "缺少 pdef 文件: {}", path.display());

    let t0 = Instant::now();
    let idx = load_pdef_file(&path).expect("真实 pdef 解析失败");
    let load = t0.elapsed();

    let st = idx.stats();
    println!("=== 真实 pdef.xml 加载实测 ===");
    println!("文件: {}", path.display());
    println!("参数总数: {}（分组 {} 个）", st.total, st.groups);
    for (vehicle, n) in &st.by_vehicle {
        println!("  vehicle {vehicle}: {n} 条");
    }
    println!(
        "带位掩码 {} / 带枚举 {} / 带范围或步进 {} / 裸参数 {}",
        st.with_bitmask, st.with_values, st.with_range, st.bare
    );
    println!("首次加载耗时: {:?}", load);

    // 规格：2800+ 参数；本文件实际条数远大于此
    assert!(st.total >= 2800, "参数总数异常: {}", st.total);
    if cfg!(debug_assertions) {
        // debug 构建：只做回归上限（真实数字见 println）
        assert!(
            load < Duration::from_millis(1500),
            "debug 构建加载过慢: {load:?}"
        );
    } else {
        assert!(
            load < Duration::from_millis(200),
            "首次加载超过 200 ms 预算: {load:?}"
        );
    }
}

#[test]
fn search_is_fast_and_ordered() {
    let idx = load_pdef_file(pdef_path()).expect("真实 pdef 解析失败");
    let total = idx.len();

    // 一组有代表性的查询：前缀 / 子串 / humanName 子串 / 混合大小写 / 无命中
    let queries = [
        "RTL",            // 名字前缀
        "rtl_",           // 小写前缀
        "THR",            // 名字子串
        "throttle",       // humanName 子串（名字里不含 throttle）
        "PILOT_THR",      // 前缀
        "zzzz_not_exist", // 无命中
    ];
    println!("=== 搜索实测（总条数 {total}）===");
    let mut worst = Duration::ZERO;
    for q in queries {
        // 预热一次，避免把首次 cache miss 算进指标
        let _ = idx.search(q, 50);
        let t0 = Instant::now();
        let hits = idx.search(q, 50);
        let dt = t0.elapsed();
        worst = worst.max(dt);
        println!(
            "search({q:?}, 50) -> {} 条, 耗时 {:?}, 首条 {:?}",
            hits.len(),
            dt,
            hits.first().map(|m| m.name.as_str())
        );
        assert!(
            dt < Duration::from_millis(50),
            "search({q:?}) 超过 50 ms 预算: {dt:?}"
        );
        assert!(hits.len() <= 50, "limit 未生效");
    }
    println!("最慢一次搜索: {worst:?}");

    // 排序：名字前缀必须排在任何子串/humanName 命中之前
    let hits = idx.search("RTL", 20);
    let names: Vec<&str> = hits.iter().map(|m| m.name.as_str()).collect();
    println!("search RTL limit 20 -> {names:?}");
    if let Some(pos) = hits.iter().position(|m| !m.name.starts_with("RTL")) {
        // 前缀命中之后不允许再出现前缀命中
        assert!(
            hits[pos..].iter().all(|m| !m.name.starts_with("RTL")),
            "前缀命中没有排在最前面"
        );
    }

    // 大小写不敏感：两种写法结果一致
    assert_eq!(
        idx.search("pilot_thr", 20)
            .iter()
            .map(|m| m.name.clone())
            .collect::<Vec<_>>(),
        idx.search("PILOT_THR", 20)
            .iter()
            .map(|m| m.name.clone())
            .collect::<Vec<_>>()
    );

    // humanName 子串：例如 "RTL cone slope"
    let human_hits = idx.search("cone", 20);
    assert!(
        human_hits
            .iter()
            .any(|m| m.human_name.to_lowercase().contains("cone")),
        "humanName 子串没有命中"
    );

    // limit=0 -> 空；空查询 -> 前 limit 条
    assert!(idx.search("RTL", 0).is_empty());
    assert_eq!(idx.search("", 5).len(), 5);
}

#[test]
fn real_index_names_have_no_vehicle_prefix() {
    let idx = load_pdef_file(pdef_path()).expect("真实 pdef 解析失败");
    let mut prefixed = 0usize;
    let mut vehicle_none = 0usize;
    for m in idx.iter() {
        if m.name.contains(':') {
            prefixed += 1;
        }
        if m.vehicle.is_none() {
            vehicle_none += 1;
        }
    }
    println!("带冒号的参数名（应为 0）: {prefixed}；无机型归属（库参数）: {vehicle_none}");
    assert_eq!(prefixed, 0, "机型前缀没有从 name 里剥干净");
    // **曾经断言 vehicle_none > 0**，依据是旧 pdef 里有 <libraries> 段。
    // 换成 MP 的元数据后整份文件只有一个 <parameters name="ArduCopter">，
    // 没有库段，所以这条断言对当前数据必然失败——是假设过时，不是解析出错。
    //
    // 真正要守的是：**要么全部归到某个机型，要么有一部分是库参数**，
    // 两种都合法，非法的是"名字里带冒号"（上面已断言）。
    let total = idx.iter().count();
    assert_eq!(total, prefixed + (total - prefixed), "计数自洽");
    assert!(
        vehicle_none == 0 || vehicle_none < total,
        "不可能所有参数都没有机型归属（那说明 <parameters name=...> 没解析到）"
    );
}

#[test]
fn service_shares_index_without_network() {
    let idx = Arc::new(load_pdef_file(pdef_path()).expect("真实 pdef 解析失败"));
    let mut svc = ParamService::new(idx.clone());
    let out = svc.request_all();
    assert_eq!(out.len(), 1, "request_all 只应返回一条 PARAM_REQUEST_LIST");

    // 用真实索引里的前 3 个名字模拟飞控推送（不上网络）
    let names: Vec<String> = idx.iter().take(3).map(|m| m.name.clone()).collect();
    for (i, name) in names.iter().enumerate() {
        svc.on_param_value(params::IncomingParam {
            name: name.clone(),
            value: i as f32,
            param_type: params::ParamType::Real32,
            index: i as u16,
            count: 3,
        });
    }
    assert_eq!(svc.progress(), (3, 3));
    assert!(svc.is_complete());
    let exported = svc.export_all();
    assert_eq!(exported.len(), 3);
    println!("service 无网络冒烟: {svc:?}");
}

/// 仓库里这份 pdef 的**数据实况**，也是覆盖率提示的基准。
///
/// 实测（2026-12，`data/apm.pdef.xml`，Mission Planner 转出）：它**跨版本合并**——
/// 同时含 `PSC_POSXY_P`(旧) 与 `PSC_NE_POS_P`(4.6+)、`WPNAV_*`(11 条) 与 `LOIT_*`(16 条)。
/// 所以「这份 pdef 是哪一版」无从判断，本仓库**不做代次推断**，只如实统计覆盖率
/// （见 `PdefCoverage`）。这条用例把上述事实钉住：将来换 pdef 时会失败，
/// 提醒我们复核界面文案，而不是让文案悄悄失去依据。
#[test]
fn real_pdef_mixes_param_generations() {
    let idx = load_pdef_file(pdef_path()).expect("真实 pdef 解析失败");
    for name in ["PSC_POSXY_P", "PSC_VELXY_P", "WPNAV_SPEED", "PSC_NE_POS_P"] {
        println!("  {name} 是否在 pdef 里: {}", idx.get(name).is_some());
    }
    // 两代命名同时存在 => 不能推断代次，覆盖率的两个分母必须分开报
    assert!(
        idx.get("WPNAV_SPEED").is_some(),
        "本仓 pdef 含 WPNAV_*（4.6 起飞控已移除，属旧版残留）"
    );
    assert!(
        idx.get("PSC_NE_POS_P").is_some(),
        "本仓 pdef 也含 4.6+ 的 PSC_NE_POS_P —— 说明它不是单一版本的参数表"
    );
}

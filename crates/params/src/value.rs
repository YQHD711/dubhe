//! 参数值的展示层格式化（T1-002 第 2 条）。
//!
//! 背景：MAVLink `PARAM_VALUE.param_value` 是 **f32**，直接打印会出现 `0.30000001` 这类
//! 二进制噪声。pdef.xml 里给了 `<field name="Increment">`（参数真实步进），
//! 用步进决定保留几位小数比"猜"更可靠；没有 Increment 的参数退回 f32 最短可往返表示。
//!
//! 单位：不做换算，输出就是飞控里的原始单位（见 [`crate::ParamMeta::units`]）。

/// 由步进推出应保留的小数位数。
///
/// 例：`0.5 -> 1`、`0.01 -> 2`、`0.001 -> 3`、`1.0 -> 0`、`0.0/NaN/负数 -> 0`。
/// 上限 6 位（pdef 里最细的步进是 0.000001 级，再多无意义）。
pub fn decimals_for_increment(increment: f64) -> u32 {
    if !increment.is_finite() || increment <= 0.0 {
        return 0;
    }
    let mut scaled = increment;
    for decimals in 0..=6u32 {
        if (scaled - scaled.round()).abs() < 1e-9 {
            return decimals;
        }
        scaled *= 10.0;
    }
    6
}

/// f32 的最短可往返表示（不补零、不加噪声），例如 `1.0 -> "1"`、`0.3f32 -> "0.3"`。
pub fn format_f32(v: f32) -> String {
    if v.is_nan() {
        return "NaN".to_string();
    }
    if v.is_infinite() {
        return if v > 0.0 { "inf".into() } else { "-inf".into() };
    }
    // Rust 的 f32 Display 就是最短可往返表示
    let s = format!("{v}");
    if s == "-0" { "0".to_string() } else { s }
}

/// 按步进格式化：有 Increment 就用它定小数位，否则用 [`format_f32`]。
///
/// 例：值 1.4999999 / 步进 0.5 -> `"1.5"`；值 3.0 / 无步进 -> `"3"`。
pub fn format_with_increment(v: f32, increment: Option<f64>) -> String {
    let Some(inc) = increment else {
        return format_f32(v);
    };
    if !inc.is_finite() || inc <= 0.0 {
        return format_f32(v);
    }
    let decimals = decimals_for_increment(inc) as usize;
    // 先按步进四舍五入，避免 f32 噪声把 1.4999999 印成 1.49…
    let snapped = (f64::from(v) / inc).round() * inc;
    if !snapped.is_finite() {
        return format_f32(v);
    }
    let s = format!("{snapped:.decimals$}");
    match s.parse::<f64>() {
        Ok(0.0) => "0".to_string(),
        _ => s,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn increment_decides_decimals() {
        assert_eq!(decimals_for_increment(1.0), 0);
        assert_eq!(decimals_for_increment(0.5), 1);
        assert_eq!(decimals_for_increment(0.1), 1);
        assert_eq!(decimals_for_increment(0.01), 2);
        assert_eq!(decimals_for_increment(0.001), 3);
        assert_eq!(decimals_for_increment(0.000001), 6);
        // 非法步进退化为 0 位
        assert_eq!(decimals_for_increment(0.0), 0);
        assert_eq!(decimals_for_increment(-0.5), 0);
        assert_eq!(decimals_for_increment(f64::NAN), 0);
    }

    #[test]
    fn formatting_snaps_f32_noise() {
        // f32 的 0.3 有二进制误差，展示层要吃掉
        assert_eq!(format_with_increment(0.3f32, None), "0.3");
        assert_eq!(format_with_increment(1.4999999f32, Some(0.5)), "1.5");
        assert_eq!(format_with_increment(3.0f32, Some(0.5)), "3.0");
        assert_eq!(format_with_increment(3.0f32, None), "3");
        assert_eq!(format_with_increment(0.049999f32, Some(0.01)), "0.05");
        // 负零不能印成 "-0.0"
        assert_eq!(format_with_increment(-0.0f32, Some(0.5)), "0");
        assert_eq!(format_with_increment(10.0f32, Some(0.5)), "10.0");
    }
}

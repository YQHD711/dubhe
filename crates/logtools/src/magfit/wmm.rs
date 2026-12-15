//! WMM 地磁模型：10° 网格双线性插值 + 期望地球磁场向量。
//!
//! 逐行移植自 ArduPilot WebTools `MAGFit/wmm.js`（commit
//! `6a1e594e0d26f7905c6dcdbdbb68e4f529c58e49`）：`interpolate_table` 的双线性插值、
//! `get_mag_field_ef` 的查表范围检查、`expected_earth_field_lat_lon` 的四元数旋转。
//! 系数表在 `wmm_tables.rs`（来自 pymavlink `mavextra.py` 内嵌的 NOAA WMM 表，
//! 美国政府作品 / 公有领域；原表为 10° 分辨率、19×37）。
//!
//! 与上游的差异：上游在 lat < -90 / >= 90 / lon < -180 / >= 180 时返回 `undefined`；
//! 这里返回 `None`，由调用方给出 `BadParams`。数值公式与上游一致。

use super::wmm_tables::{DECLINATION_TABLE, INCLINATION_TABLE, INTENSITY_TABLE};

const SAMPLING_RES: f64 = 10.0;
const SAMPLING_MIN_LAT: f64 = -90.0;
const SAMPLING_MAX_LAT: f64 = 90.0;
const SAMPLING_MIN_LON: f64 = -180.0;
const SAMPLING_MAX_LON: f64 = 180.0;

/// 某经纬度处的 WMM 结果。强度单位 gauss（mGauss 为其 ×1000）；角度单位度。
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct EarthField {
    pub declination_deg: f64,
    pub inclination_deg: f64,
    pub intensity_gauss: f64,
    /// 地球磁场在「地球坐标系」的向量（mGauss），x 北 / y 东 / z 下。
    pub vector: [f64; 3],
}

fn interpolate_table(table: &[[f64; 37]; 19], latitude_deg: f64, longitude_deg: f64) -> f64 {
    // 向下取整到 10° 网格；用整数下标避免浮点取整误差。
    let lat_idx = ((latitude_deg / SAMPLING_RES).floor() as i32 + 9).clamp(0, 17) as usize;
    let lon_idx = ((longitude_deg / SAMPLING_RES).floor() as i32 + 18).clamp(0, 35) as usize;
    let min_lat = lat_idx as f64 * SAMPLING_RES + SAMPLING_MIN_LAT;
    let min_lon = lon_idx as f64 * SAMPLING_RES + SAMPLING_MIN_LON;

    let data_sw = table[lat_idx][lon_idx];
    let data_se = table[lat_idx][lon_idx + 1];
    let data_ne = table[lat_idx + 1][lon_idx + 1];
    let data_nw = table[lat_idx + 1][lon_idx];

    let frac_lon = (longitude_deg - min_lon) / SAMPLING_RES;
    let frac_lat = (latitude_deg - min_lat) / SAMPLING_RES;
    let data_min = frac_lon * (data_se - data_sw) + data_sw;
    let data_max = frac_lon * (data_ne - data_nw) + data_nw;
    frac_lat * (data_max - data_min) + data_min
}

/// 查 WMM 表；范围外返回 `None`（与上游一致：lat ∈ [-90, 90)，lon ∈ [-180, 180)）。
pub(super) fn get_mag_field(lat: f64, lon: f64) -> Option<(f64, f64, f64)> {
    if !lat.is_finite() || !lon.is_finite() {
        return None;
    }
    if lat < SAMPLING_MIN_LAT || lat >= SAMPLING_MAX_LAT {
        return None;
    }
    if lon < SAMPLING_MIN_LON || lon >= SAMPLING_MAX_LON {
        return None;
    }
    let intensity = interpolate_table(&INTENSITY_TABLE, lat, lon);
    let declination = interpolate_table(&DECLINATION_TABLE, lat, lon);
    let inclination = interpolate_table(&INCLINATION_TABLE, lat, lon);
    Some((declination, inclination, intensity))
}

/// 与上游 `expected_earth_field_lat_lon` 相同：
/// `Q.from_euler(0, -inclination, declination)`，再旋转 `[intensity*1000, 0, 0]`。
pub(super) fn expected_earth_field(lat: f64, lon: f64) -> Option<EarthField> {
    let (declination, inclination, intensity) = get_mag_field(lat, lon)?;
    let mut q = super::rotation::Quat::identity();
    q.set_from_euler(
        0.0,
        -inclination * (std::f64::consts::PI / 180.0),
        declination * (std::f64::consts::PI / 180.0),
    );
    let vector = q.rotate([intensity * 1000.0, 0.0, 0.0]);
    if vector.iter().all(|v| v.is_finite()) {
        Some(EarthField {
            declination_deg: declination,
            inclination_deg: inclination,
            intensity_gauss: intensity,
            vector,
        })
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 参考值来自 WebTools 页面真实运行（apm-copter.bin / POS 末点 lat=30.2937645, lon=104.3780558）：
    /// `EF: 341.6871565734483, -15.558158484107791, 375.55758885315964`，
    /// declination=-2.607067641895396, inclination=47.67413245237203, intensity=0.5079721171559161。
    #[test]
    fn matches_reference_field_at_chengdu() {
        let f = expected_earth_field(30.2937645, 104.3780558).unwrap();
        assert!(
            (f.declination_deg + 2.607_067_641_895_396).abs() < 1e-9,
            "{}",
            f.declination_deg
        );
        assert!(
            (f.inclination_deg - 47.674_132_452_372_03).abs() < 1e-9,
            "{}",
            f.inclination_deg
        );
        assert!(
            (f.intensity_gauss - 0.507_972_117_155_916_1).abs() < 1e-12,
            "{}",
            f.intensity_gauss
        );
        assert!(
            (f.vector[0] - 341.687_156_573_448_3).abs() < 1e-9,
            "{:?}",
            f.vector
        );
        assert!(
            (f.vector[1] + 15.558_158_484_107_791).abs() < 1e-9,
            "{:?}",
            f.vector
        );
        assert!(
            (f.vector[2] - 375.557_588_853_159_64).abs() < 1e-9,
            "{:?}",
            f.vector
        );
    }

    #[test]
    fn out_of_range_is_none() {
        assert!(get_mag_field(90.0, 0.0).is_none());
        assert!(get_mag_field(-90.0, 0.0).is_some());
        assert!(get_mag_field(0.0, 180.0).is_none());
        assert!(get_mag_field(0.0, -180.0).is_some());
        assert!(get_mag_field(f64::NAN, 0.0).is_none());
    }
}

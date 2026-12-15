//! 小型线性代数：仅 MAGFit 所需的 3×3 求逆与 Householder QR 最小二乘。
//!
//! 对齐上游：WebTools 的 `MAGFit/magfit.js` 用 `ml-matrix` 的 `solve(A, B)`；
//! `ml-matrix` 对非方阵走 `QrDecomposition.solve`（Householder QR，无列主元），
//! 秩亏时抛错 → `solve()` 返回 `null` → 该 fit 标记为 invalid。
//! 这里实现同样的无主元 Householder QR 最小二乘；与上游的差异只有一处：
//! 秩判据用相对阈值（见 `least_squares`），比上游的「Rdiag 恰好为 0」更稳，
//! 避免浮点残差把秩亏问题解成巨大数值（最终同样会被参数范围判为 invalid）。

/// 3×3 矩阵求逆；奇异或非有限时返回 `None`。
pub(super) fn inverse3(m: [[f64; 3]; 3]) -> Option<[[f64; 3]; 3]> {
    let a = m[0][0];
    let b = m[0][1];
    let c = m[0][2];
    let d = m[1][0];
    let e = m[1][1];
    let f = m[1][2];
    let g = m[2][0];
    let h = m[2][1];
    let i = m[2][2];
    let det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    if !det.is_finite() || det == 0.0 {
        return None;
    }
    // 用伴随矩阵转置 / 行列式；对称矩阵的逆仍对称，但这里不假设输入对称。
    let inv = [
        [
            (e * i - f * h) / det,
            (c * h - b * i) / det,
            (b * f - c * e) / det,
        ],
        [
            (f * g - d * i) / det,
            (a * i - c * g) / det,
            (c * d - a * f) / det,
        ],
        [
            (d * h - e * g) / det,
            (b * g - a * h) / det,
            (a * e - b * d) / det,
        ],
    ];
    if inv.iter().flatten().all(|v| v.is_finite()) {
        Some(inv)
    } else {
        None
    }
}

/// 行主序 `rows × cols` 的 A、长度 `rows` 的 b，求 `min ||Ax - b||_2`。
///
/// 无列主元 Householder QR（与 ml-matrix 的 QrDecomposition 相同的反射构造）；
/// 秩亏 / 非有限 / 行数小于列数时返回 `None`。
pub(super) fn least_squares(a: &[f64], rows: usize, cols: usize, b: &[f64]) -> Option<Vec<f64>> {
    if cols == 0 || rows < cols || a.len() != rows * cols || b.len() != rows {
        return None;
    }
    let mut r = a.to_vec();
    let mut rdiag = vec![0.0f64; cols];
    for k in 0..cols {
        let mut norm_sq = 0.0;
        for i in k..rows {
            let v = r[i * cols + k];
            norm_sq += v * v;
        }
        let mut norm = norm_sq.sqrt();
        if !norm.is_finite() || norm == 0.0 {
            rdiag[k] = 0.0;
            continue;
        }
        if r[k * cols + k] < 0.0 {
            norm = -norm;
        }
        let denom = norm;
        for i in k..rows {
            r[i * cols + k] /= denom;
        }
        r[k * cols + k] += 1.0;
        let pivot = r[k * cols + k];
        for j in (k + 1)..cols {
            let mut sum = 0.0;
            for i in k..rows {
                sum += r[i * cols + k] * r[i * cols + j];
            }
            let factor = -sum / pivot;
            for i in k..rows {
                r[i * cols + j] += factor * r[i * cols + k];
            }
        }
        rdiag[k] = -norm;
    }
    let max_diag = rdiag.iter().fold(0.0f64, |m, v| m.max(v.abs()));
    if !max_diag.is_finite() || max_diag == 0.0 {
        return None;
    }
    // 相对阈值：远大于 f64 舍入噪声，又远小于真实数据的条件数。
    let tol = max_diag * 1e-11;
    if rdiag.iter().any(|v| !v.is_finite() || v.abs() <= tol) {
        return None;
    }
    // y = Q^T b（就地应用 Householder 反射）
    let mut y = b.to_vec();
    for k in 0..cols {
        let mut dot = 0.0;
        for i in k..rows {
            dot += r[i * cols + k] * y[i];
        }
        let factor = -dot / r[k * cols + k];
        for i in k..rows {
            y[i] += factor * r[i * cols + k];
        }
    }
    // 回代 R x = y
    for i in (0..cols).rev() {
        y[i] /= rdiag[i];
        let yi = y[i];
        for j in 0..i {
            y[j] -= yi * r[j * cols + i];
        }
    }
    y.truncate(cols);
    if y.iter().all(|v| v.is_finite()) {
        Some(y)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::needless_range_loop)]
    use super::*;

    #[test]
    fn inverse3_roundtrip() {
        let m = [[1.0, 0.1, -0.05], [0.1, 0.9, 0.02], [-0.05, 0.02, 1.1]];
        let inv = inverse3(m).unwrap();
        for i in 0..3 {
            for j in 0..3 {
                let mut s = 0.0;
                for k in 0..3 {
                    s += m[i][k] * inv[k][j];
                }
                let want = if i == j { 1.0 } else { 0.0 };
                assert!((s - want).abs() < 1e-12, "({i},{j}) = {s}");
            }
        }
        assert!(inverse3([[1.0, 2.0, 3.0], [2.0, 4.0, 6.0], [0.0, 1.0, 1.0]]).is_none());
    }

    #[test]
    fn least_squares_matches_normal_equations_on_full_rank() {
        // 10 个点拟合 y = a + b*x + c*x^2（与 WebTools 的 offsets/scale 结构同型）。
        let mut a = Vec::new();
        let mut b = Vec::new();
        for i in 0..10 {
            let x = i as f64 * 0.37 - 1.2;
            a.extend_from_slice(&[1.0, x, x * x]);
            b.push(2.0 - 0.5 * x + 0.25 * x * x);
        }
        let sol = least_squares(&a, 10, 3, &b).unwrap();
        assert!((sol[0] - 2.0).abs() < 1e-10, "{sol:?}");
        assert!((sol[1] + 0.5).abs() < 1e-10, "{sol:?}");
        assert!((sol[2] - 0.25).abs() < 1e-10, "{sol:?}");
    }

    #[test]
    fn least_squares_rejects_rank_deficient_and_short() {
        // 第二列与第一列线性相关 → 秩亏。
        let a = [1.0, 2.0, 1.0, 2.0, 1.0, 2.0, 1.0, 2.0];
        let b = [1.0, 2.0, 3.0, 4.0];
        assert!(least_squares(&a, 4, 2, &b).is_none());
        assert!(least_squares(&[1.0, 2.0, 3.0], 1, 2, &[1.0]).is_none());
        assert!(least_squares(&[1.0, 2.0, 3.0, 4.0], 2, 1, &[1.0]).is_none());
    }
}

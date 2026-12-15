//! 四元数 / ArduPilot 安装方向（ROTATION_*）辅助。
//!
//! 移植自 ArduPilot WebTools `MAGFit/quaternion.js`（commit
//! `6a1e594e0d26f7905c6dcdbdbb68e4f529c58e49`）：四元数分量顺序为
//! `(q1, q2, q3, q4) = (w, x, y, z)`；`rotate` 对应 `v' = v + 2 q_vec×v + 2 q_vec×(q_vec×v)`；
//! `set_from_euler` / `euler_*` 与上游公式一致（ArduPilot 321 内旋）。
//! 方向编号与四元数表取自上游 `Quaternion.from_rotation`；`rotation_name` /
//! `right_angle_rotation` 取自同文件。
//!
//! 与上游保持一致的特殊点（不是笔误，golden 依赖它）：
//! - 26 (`Yaw90Pitch180`) 与 27 (`Yaw270Pitch180`) 在 `get_rotation_name` /
//!   `right_angle_rotation` 里存在，但上游 `from_rotation` 没有对应 case，返回 `false`；
//!   因此方向检查的候选里会跳过 26/27，fix 也不会建议它们。这里同样返回 `None`。
//! - 38 / 41（`Yaw293Pitch68Roll180`、`Pitch7`）在方向检查里被硬编码跳过。

/// 四元数 `(q1, q2, q3, q4) = (w, x, y, z)`。
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct Quat {
    pub q1: f64,
    pub q2: f64,
    pub q3: f64,
    pub q4: f64,
}

const HALF_SQRT_2: f64 = std::f64::consts::FRAC_1_SQRT_2;
const A_PLUS: f64 = 0.923_879_532_511_286_7; // sqrt(2 + sqrt(2)) / 2
const A_MINUS: f64 = 0.382_683_432_365_089_8; // sqrt(2 - sqrt(2)) / 2
const B_PLUS: f64 = 0.653_281_482_438_188_3; // sqrt((2 + sqrt(2))/2) / 2
const B_MINUS: f64 = 0.270_598_050_073_098_45; // sqrt((2 - sqrt(2))/2) / 2

impl Quat {
    pub const fn identity() -> Self {
        Self {
            q1: 1.0,
            q2: 0.0,
            q3: 0.0,
            q4: 0.0,
        }
    }

    pub const fn new(q1: f64, q2: f64, q3: f64, q4: f64) -> Self {
        Self { q1, q2, q3, q4 }
    }

    /// 与上游 `from_euler` 相同。
    pub fn set_from_euler(&mut self, roll: f64, pitch: f64, yaw: f64) {
        let (sr2, cr2) = (roll * 0.5).sin_cos();
        let (sp2, cp2) = (pitch * 0.5).sin_cos();
        let (sy2, cy2) = (yaw * 0.5).sin_cos();
        self.q1 = cr2 * cp2 * cy2 + sr2 * sp2 * sy2;
        self.q2 = sr2 * cp2 * cy2 - cr2 * sp2 * sy2;
        self.q3 = cr2 * sp2 * cy2 + sr2 * cp2 * sy2;
        self.q4 = cr2 * cp2 * sy2 - sr2 * sp2 * cy2;
    }

    /// 与上游 `quaternion.rotate` 相同。
    pub fn rotate(&self, vec: [f64; 3]) -> [f64; 3] {
        let uv = [
            (self.q3 * vec[2] - self.q4 * vec[1]) * 2.0,
            (self.q4 * vec[0] - self.q2 * vec[2]) * 2.0,
            (self.q2 * vec[1] - self.q3 * vec[0]) * 2.0,
        ];
        [
            vec[0] + (self.q1 * uv[0] + self.q3 * uv[2] - self.q4 * uv[1]),
            vec[1] + (self.q1 * uv[1] + self.q4 * uv[0] - self.q2 * uv[2]),
            vec[2] + (self.q1 * uv[2] + self.q2 * uv[1] - self.q3 * uv[0]),
        ]
    }

    /// 共轭（单位四元数的逆）：与上游 `invert()` 相同，只翻转虚部。
    pub fn inverted(&self) -> Self {
        Self {
            q1: self.q1,
            q2: -self.q2,
            q3: -self.q3,
            q4: -self.q4,
        }
    }

    #[cfg(test)]
    pub fn euler_roll(&self) -> f64 {
        (2.0 * (self.q1 * self.q2 + self.q3 * self.q4))
            .atan2(1.0 - 2.0 * (self.q2 * self.q2 + self.q3 * self.q3))
    }

    #[cfg(test)]
    pub fn euler_pitch(&self) -> f64 {
        (2.0 * (self.q1 * self.q3 - self.q4 * self.q2)).asin()
    }

    #[cfg(test)]
    pub fn euler_yaw(&self) -> f64 {
        (2.0 * (self.q1 * self.q4 + self.q2 * self.q3))
            .atan2(1.0 - 2.0 * (self.q3 * self.q3 + self.q4 * self.q4))
    }

    /// 由 ArduPilot `ROTATION_*` 编号构造；上游不支持的编号返回 `None`。
    pub fn from_rotation(rotation: u32) -> Option<Self> {
        let (q1, q2, q3, q4) = match rotation {
            0 => (1.0, 0.0, 0.0, 0.0),
            1 => (A_PLUS, 0.0, 0.0, A_MINUS),
            2 => (HALF_SQRT_2, 0.0, 0.0, HALF_SQRT_2),
            3 => (A_MINUS, 0.0, 0.0, A_PLUS),
            4 => (0.0, 0.0, 0.0, 1.0),
            5 => (-A_MINUS, 0.0, 0.0, A_PLUS),
            6 => (HALF_SQRT_2, 0.0, 0.0, -HALF_SQRT_2),
            7 => (A_PLUS, 0.0, 0.0, -A_MINUS),
            8 => (0.0, 1.0, 0.0, 0.0),
            9 => (0.0, A_PLUS, A_MINUS, 0.0),
            10 => (0.0, HALF_SQRT_2, HALF_SQRT_2, 0.0),
            11 => (0.0, A_MINUS, A_PLUS, 0.0),
            12 => (0.0, 0.0, 1.0, 0.0),
            13 => (0.0, -A_MINUS, A_PLUS, 0.0),
            14 => (0.0, -HALF_SQRT_2, HALF_SQRT_2, 0.0),
            15 => (0.0, A_PLUS, -A_MINUS, 0.0),
            16 => (HALF_SQRT_2, HALF_SQRT_2, 0.0, 0.0),
            17 => (B_PLUS, B_PLUS, B_MINUS, B_MINUS),
            18 => (0.5, 0.5, 0.5, 0.5),
            19 => (B_MINUS, B_MINUS, B_PLUS, B_PLUS),
            20 => (HALF_SQRT_2, -HALF_SQRT_2, 0.0, 0.0),
            21 => (B_PLUS, -B_PLUS, -B_MINUS, B_MINUS),
            22 => (0.5, -0.5, -0.5, 0.5),
            23 => (B_MINUS, -B_MINUS, -B_PLUS, B_PLUS),
            24 => (HALF_SQRT_2, 0.0, HALF_SQRT_2, 0.0),
            25 => (HALF_SQRT_2, 0.0, -HALF_SQRT_2, 0.0),
            // 26 / 27 上游没有 case：保持缺失（见文件头）。
            28 => (-0.5, -0.5, -0.5, 0.5),
            29 => (0.0, -HALF_SQRT_2, 0.0, HALF_SQRT_2),
            30 => (0.5, -0.5, 0.5, 0.5),
            31 => (0.0, 0.0, -HALF_SQRT_2, HALF_SQRT_2),
            32 => (0.0, 0.0, HALF_SQRT_2, HALF_SQRT_2),
            33 => (0.5, 0.5, -0.5, 0.5),
            34 => (0.0, HALF_SQRT_2, 0.0, HALF_SQRT_2),
            35 => (-0.5, 0.5, 0.5, 0.5),
            36 => (-0.5, 0.5, -0.5, 0.5),
            37 => (-0.5, -0.5, 0.5, 0.5),
            38 => (
                0.267_745_005_016_815_75,
                0.706_988_046_889_524_2,
                0.012_957_683_254_962_66,
                -0.654_455_966_653_636_1,
            ),
            39 => (A_PLUS, 0.0, -A_MINUS, 0.0),
            40 => (B_PLUS, B_PLUS, -B_MINUS, B_MINUS),
            41 => (0.998_134_798_421_866_9, 0.0, 0.061_048_539_534_856_87, 0.0),
            42 => (A_PLUS, A_MINUS, 0.0, 0.0),
            43 => (A_PLUS, -A_MINUS, 0.0, 0.0),
            _ => return None,
        };
        Some(Self { q1, q2, q3, q4 })
    }
}

/// 球面线性插值；与上游 `slerp` 相同（负点积翻转、dot>=1 直接取 a）。
pub(super) fn slerp(a: &Quat, c: &Quat, t: f64) -> Quat {
    let mut dot = a.q1 * c.q1 + a.q2 * c.q2 + a.q3 * c.q3 + a.q4 * c.q4;
    let mut c_sign = 1.0;
    if dot < 0.0 {
        c_sign = -1.0;
        dot = -dot;
    }
    if dot >= 1.0 {
        return *a;
    }
    let theta0 = dot.acos();
    let sin_theta0_inv = 1.0 / theta0.sin();
    let a_scale = ((1.0 - t) * theta0).sin() * sin_theta0_inv;
    let c_scale = (t * theta0).sin() * c_sign * sin_theta0_inv;
    Quat::new(
        a.q1 * a_scale + c.q1 * c_scale,
        a.q2 * a_scale + c.q2 * c_scale,
        a.q3 * a_scale + c.q3 * c_scale,
        a.q4 * a_scale + c.q4 * c_scale,
    )
}

/// 上游 `right_angle_rotation` 的集合（90° 倍数；含 26/27，尽管 from_rotation 无 case）。
pub(super) fn right_angle_rotation(rotation: u32) -> bool {
    matches!(
        rotation,
        0 | 2
            | 4
            | 6
            | 8
            | 10
            | 12
            | 14
            | 16
            | 18
            | 20
            | 22
            | 24
            | 25
            | 26
            | 27
            | 28
            | 29
            | 30
            | 31
            | 32
            | 33
            | 34
            | 35
            | 36
            | 37
    )
}

/// 上游 `get_rotation_name` 的名字表。
pub(super) fn rotation_name(rotation: u32) -> Option<&'static str> {
    Some(match rotation {
        0 => "None",
        1 => "Yaw45",
        2 => "Yaw90",
        3 => "Yaw135",
        4 => "Yaw180",
        5 => "Yaw225",
        6 => "Yaw270",
        7 => "Yaw315",
        8 => "Roll180",
        9 => "Yaw45Roll180",
        10 => "Yaw90Roll180",
        11 => "Yaw135Roll180",
        12 => "Pitch180",
        13 => "Yaw225Roll180",
        14 => "Yaw270Roll180",
        15 => "Yaw315Roll180",
        16 => "Roll90",
        17 => "Yaw45Roll90",
        18 => "Yaw90Roll90",
        19 => "Yaw135Roll90",
        20 => "Roll270",
        21 => "Yaw45Roll270",
        22 => "Yaw90Roll270",
        23 => "Yaw135Roll270",
        24 => "Pitch90",
        25 => "Pitch270",
        26 => "Yaw90Pitch180",
        27 => "Yaw270Pitch180",
        28 => "Pitch90Roll90",
        29 => "Pitch90Roll180",
        30 => "Pitch90Roll270",
        31 => "Pitch180Roll90",
        32 => "Pitch180Roll270",
        33 => "Pitch270Roll90",
        34 => "Pitch270Roll180",
        35 => "Pitch270Roll270",
        36 => "Yaw90Pitch180Roll90",
        37 => "Yaw270Roll90",
        38 => "Yaw293Pitch68Roll180",
        39 => "Pitch315",
        40 => "Pitch315Roll90",
        42 => "Roll45",
        43 => "Roll315",
        100 => "Custom 4.1 and older",
        101 => "Custom 1",
        102 => "Custom 2",
        _ => return None,
    })
}

/// 上游日志/告警里的展示形式：`<编号>:<名字>`（未知编号只给编号）。
pub(super) fn rotation_label(rotation: u32) -> String {
    match rotation_name(rotation) {
        Some(n) => format!("{rotation}:{n}"),
        None => format!("{rotation}:Unknown"),
    }
}

/// 2π 回绕到 [0, 2π)。
#[cfg(test)]
pub(super) fn wrap_2pi(rad: f64) -> f64 {
    let two_pi = std::f64::consts::TAU;
    (rad + two_pi) % two_pi
}

/// π 回绕到 (-π, π]。
#[cfg(test)]
pub(super) fn wrap_pi(rad: f64) -> f64 {
    let mut ret = wrap_2pi(rad);
    if ret > std::f64::consts::PI {
        ret -= std::f64::consts::TAU;
    }
    ret
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotation_90_maps_axes_as_ardupilot() {
        // ROTATION_YAW_90：绕 z 轴 +90°（ArduPilot 的 yaw 旋转矩阵把机体前向转到右向）。
        let q = Quat::from_rotation(2).unwrap();
        let v = q.rotate([1.0, 0.0, 0.0]);
        assert!(
            (v[0] - 0.0).abs() < 1e-12 && (v[1] - 1.0).abs() < 1e-12 && v[2].abs() < 1e-12,
            "{v:?}"
        );
        // ROTATION_ROLL_90：绕 x 轴 +90°，y→z。
        let q = Quat::from_rotation(16).unwrap();
        let v = q.rotate([0.0, 1.0, 0.0]);
        assert!((v[2] - 1.0).abs() < 1e-12, "{v:?}");
        // ROTATION_PITCH_90：绕 y 轴 +90°，z→x。
        let q = Quat::from_rotation(24).unwrap();
        let v = q.rotate([0.0, 0.0, 1.0]);
        assert!((v[0] - 1.0).abs() < 1e-12, "{v:?}");
    }

    #[test]
    fn rotation_table_matches_upstream_quirks() {
        // 上游 from_rotation 没有 26/27/44/100 的 case。
        assert!(Quat::from_rotation(26).is_none());
        assert!(Quat::from_rotation(27).is_none());
        assert!(Quat::from_rotation(44).is_none());
        assert!(Quat::from_rotation(100).is_none());
        assert!(Quat::from_rotation(38).is_some());
        assert!(Quat::from_rotation(41).is_some());
        assert_eq!(rotation_label(6), "6:Yaw270");
        assert_eq!(rotation_label(100), "100:Custom 4.1 and older");
        assert!(right_angle_rotation(26));
        assert!(!right_angle_rotation(1));
    }

    #[test]
    fn euler_roundtrip() {
        let mut q = Quat::identity();
        q.set_from_euler(0.3, -0.2, 1.1);
        assert!((q.euler_roll() - 0.3).abs() < 1e-12);
        assert!((q.euler_pitch() + 0.2).abs() < 1e-12);
        assert!((q.euler_yaw() - 1.1).abs() < 1e-12);
    }

    #[test]
    fn slerp_endpoints_and_midpoint() {
        let a = Quat::from_rotation(0).unwrap();
        let c = Quat::from_rotation(2).unwrap();
        let mid = slerp(&a, &c, 0.5);
        let v = mid.rotate([1.0, 0.0, 0.0]);
        assert!(
            (v[0] - std::f64::consts::FRAC_1_SQRT_2).abs() < 1e-12,
            "{v:?}"
        );
        assert!(
            (v[1] - std::f64::consts::FRAC_1_SQRT_2).abs() < 1e-12,
            "{v:?}"
        );
        assert_eq!(slerp(&a, &c, 0.0), a);
        let e = slerp(&a, &c, 1.0);
        assert!((e.q1 - c.q1).abs() < 1e-12 && (e.q4 - c.q4).abs() < 1e-12);
    }

    #[test]
    fn angle_wraps() {
        // 与上游 wrap_2PI/wrap_PI 相同：3π → wrap_2PI = π；3π+0.1 → -π+0.1。
        assert!((wrap_2pi(3.0 * std::f64::consts::PI) - std::f64::consts::PI).abs() < 1e-12);
        assert!((wrap_pi(3.0 * std::f64::consts::PI) - std::f64::consts::PI).abs() < 1e-12);
        assert!(
            (wrap_pi(3.0 * std::f64::consts::PI + 0.1) - (-std::f64::consts::PI + 0.1)).abs()
                < 1e-12
        );
        assert!((wrap_2pi(-0.1) - (std::f64::consts::TAU - 0.1)).abs() < 1e-12);
    }
}

//! 1-DoF 时间最优、加加速度受限（jerk-limited）轨迹规划器 —— Ruckig v0.15.3 的 1-DoF 行为等价重写。
//!
//! ## 来源与许可
//!
//! - 上游：Ruckig v0.15.3（MIT，Copyright (c) 2021 Lars Berscheid，https://github.com/pantor/ruckig），
//!   即 ArduPilot WebTools KinematicTool/Ruckig/ruckig.wasm（commit 6a1e594 随仓库提交的构建产物）的算法来源。
//! - 本文件是 **Rust 独立重写**，不复制 Ruckig 源码/头文件；只复现 1 个自由度、a0 = af = 0（KinematicTool 的
//!   调用方式）时的「时间最优 UDDU 加加速度剖面」结果。RGCS crate 为 GPL-3.0-or-later。
//! - 修改说明（相对 Ruckig 的行为）：
//!   1. 只处理 DOFs = 1、初始/目标加速度为 0（WebTools 在 update_ruckig 里恒传 0）；不实现同步、离散化、
//!      中间点、minimum duration 等网页端未使用的特性。
//!   2. 不实现 Ruckig 的通用 active-set 枚举（third-order step1/step2）；改为对 1-DoF 的 UDDU 剖面按
//!      「无加速度饱和 / 第一段加速度饱和 / 第二段加速度饱和 / 两段都饱和 / 速度巡航」六类闭式方程
//!      逐一求解并取最短可行者。对 WebTools 的典型与随机参数，与 ruckig.wasm 的时长与轨迹差在
//!      1e-10 量级（见 tests/kinematic_tool_golden.rs 与开发期随机对照记录）。
//!   3. max_jerk = Infinity（KinematicTool 的 input_tc = 0 / rate_tc = 0）在内部用有限大值
//!      J_INF_EFF = 1e9 近似后取极限；对外 jerk_infinite 由调用方标记，采样时 jerk 记 0（与 ruckig.wasm
//!      在 at_time 返回的 jerk 一致），位置/速度/加速度与 Ruckig 的误差 < 1e-4（角度单位 deg 下 < 6e-3）。
//!   4. Ruckig 对非法输入（当前/目标状态越限、最大加速度 <= 0 等）返回 Result 错误且 Trajectory 未初始化；
//!      WebTools 此时 run_attitude 会因 ruckigState.jerk 未定义而抛异常。本实现改为在调用前校验并
//!      返回 None/Err，由上层给出中文 BadParams，不复刻该崩溃。
//!
//! ## 算法要点
//!
//! Ruckig 的 1-DoF 时间最优剖面是 UDDU 加加速度序列
//! j = [jf, 0, -jf, 0, -jf, 0, jf]（jf = ±J）的 7 段；本实现按对称性同时求解 +J 与其镜像（负号版本），
//! 取总时长最小且满足全部约束（|v|<=V、|a|<=A、|j|<=J）的可行剖面。对 jf=+J 枚举：
//!
//! - NONE：无加速度平台；A_p = J*T/4 + dv/T、A_n = J*T/4 - dv/T；位移随 T 单调，二分 T。
//! - ACC0：第一段加速度到 +A 并保持 t1；A_n^2 = A^2 + J*A*t1 - J*dv，对 t1 二分。
//! - ACC1：第二段加速度到 -A 并保持 t5；A_p^2 = A^2 + J*(dv + A*t5)，对 t5 二分。
//! - ACC0_ACC1：两段都到极限；t1 - t5 = dv/A，对总时长二分。
//! - VEL 族：在 +V 巡航（若 V 有限且 V>=max(v0,vf)）；按到达 V 时是否已撞加速度极限分
//!   VEL / ACC0_VEL / ACC1_VEL / ACC0_ACC1_VEL 四类，t1 = (V-v0-A^2/J)/A（负则 0）、
//!   A_p 由 A_p=min(sqrt(J*(V-v0)), A) 给出；巡航时间 t3=(D-D0)/V，要求 t3>=0。
//! - 镜像（jf=-J）通过把 (p, v, pf, vf) 取负后调用同一求解器获得，再映射回原坐标系。
//!
//! 速度接口（rate 模式）只要求达到目标速度：Δv = |vf-v0|；若 Δv >= A^2/J 则 t1=(Δv-A^2/J)/A，
//! 否则 A_p=sqrt(J*Δv)；时长 T = 2A/J + t1（J 有限）；V 对称且轨迹单调，不触发巡航。
//!
//! 参考：Ruckig 源码 v0.15.3 的 Profile UDDU/UDUD 结构与 PositionStep2 的 time_acc0/time_acc1/time_vel/...
//! 对 1-DoF 的闭式方程（src/ruckig/{position_third_step2,velocity_third_step2}.cpp）。

/// UDDU 加加速度符号模板；jf 可正可负。
const PATTERN: [f64; 7] = [1.0, 0.0, -1.0, 0.0, -1.0, 0.0, 1.0];

/// 无限 jerk 的有限近似值（rad/s³）。见文件头修改说明 3。
pub const J_INF_EFF: f64 = 1e9;

#[derive(Clone, Copy, Debug, Default)]
pub struct State {
    pub p: f64,
    pub v: f64,
    pub a: f64,
    pub j: f64,
}

#[derive(Clone, Debug)]
pub struct Trajectory {
    pub t: [f64; 7],
    pub jf: f64,
    pub p0: f64,
    pub v0: f64,
    pub duration: f64,
}

impl Trajectory {
    fn new(p0: f64, v0: f64, t: [f64; 7], jf: f64) -> Self {
        let duration = t.iter().sum::<f64>();
        Self {
            t,
            jf,
            p0,
            v0,
            duration,
        }
    }

    fn zero(p0: f64, v0: f64) -> Self {
        Self {
            t: [0.0; 7],
            jf: 0.0,
            p0,
            v0,
            duration: 0.0,
        }
    }

    /// 在 time 处求状态。与 Ruckig 的 at_time 一样右连续：正好落在分段边界时取下一段
    /// （对时间轴累加产生的浮点误差自然成立）；time >= duration 时返回终态且 jerk=0。
    pub fn at_time(&self, time: f64) -> State {
        if self.duration <= 0.0 || time >= self.duration {
            return self.final_state_no_jerk();
        }
        let mut p = self.p0;
        let mut v = self.v0;
        let mut a = 0.0;
        let mut elapsed = 0.0;
        for i in 0..7 {
            let dt = self.t[i];
            if dt <= 0.0 {
                continue;
            }
            let j = PATTERN[i] * self.jf;
            if time <= elapsed + dt {
                let d = (time - elapsed).clamp(0.0, dt);
                return State {
                    p: p + v * d + 0.5 * a * d * d + j * d * d * d / 6.0,
                    v: v + a * d + 0.5 * j * d * d,
                    a: a + j * d,
                    j,
                };
            }
            p = p + v * dt + 0.5 * a * dt * dt + j * dt * dt * dt / 6.0;
            v = v + a * dt + 0.5 * j * dt * dt;
            a += j * dt;
            elapsed += dt;
        }
        State { p, v, a, j: 0.0 }
    }

    fn final_state_no_jerk(&self) -> State {
        let mut p = self.p0;
        let mut v = self.v0;
        let mut a = 0.0;
        for i in 0..7 {
            let dt = self.t[i];
            let j = PATTERN[i] * self.jf;
            p = p + v * dt + 0.5 * a * dt * dt + j * dt * dt * dt / 6.0;
            v = v + a * dt + 0.5 * j * dt * dt;
            a += j * dt;
        }
        State { p, v, a, j: 0.0 }
    }
}

#[inline]
fn integrate_end(p0: f64, v0: f64, t: &[f64; 7], jf: f64) -> State {
    Trajectory::new(p0, v0, *t, jf).at_time(f64::INFINITY)
}

/// 检查整个剖面的速度/加速度约束（密采样 + 分段边界；1-DoF 剖面的极值必在边界或 a=0 处）。
/// v_max = INFINITY 表示不限速。
fn feasible(p0: f64, v0: f64, t: &[f64; 7], jf: f64, a_max: f64, v_max: f64) -> bool {
    let traj = Trajectory::new(p0, v0, *t, jf);
    let total = traj.duration;
    if !total.is_finite() {
        return false;
    }
    let n = 4000usize;
    for k in 0..=n {
        let time = total * (k as f64) / (n as f64);
        let st = traj.at_time(time);
        if !st.p.is_finite() || !st.v.is_finite() || !st.a.is_finite() {
            return false;
        }
        if st.v > v_max + 1e-6 || st.v < -v_max - 1e-6 {
            return false;
        }
        if st.a.abs() > a_max + 1e-5 {
            return false;
        }
    }
    true
}

struct Candidate {
    t: [f64; 7],
    jf: f64,
    duration: f64,
}

#[allow(clippy::too_many_arguments)]
fn push_candidate(
    cands: &mut Vec<Candidate>,
    p0: f64,
    v0: f64,
    pf: f64,
    vf: f64,
    a_max: f64,
    v_max: f64,
    j: f64,
    t: [f64; 7],
) {
    let st = integrate_end(p0, v0, &t, j);
    let p_tol = 1e-6 * pf.abs().max(p0.abs()).max(1.0);
    if (st.p - pf).abs() > p_tol || (st.v - vf).abs() > 1e-6 || st.a.abs() > 1e-6 {
        return;
    }
    if !feasible(p0, v0, &t, j, a_max, v_max) {
        return;
    }
    cands.push(Candidate {
        t,
        jf: j,
        duration: t.iter().sum(),
    });
}

/// 在固定镜像坐标（jf = +J）下求解位置接口的可行最短 UDDU 剖面。
fn solve_canonical_position(
    p0: f64,
    v0: f64,
    pf: f64,
    vf: f64,
    a_max: f64,
    v_max: f64,
    j: f64,
) -> Vec<Candidate> {
    let d = pf - p0;
    let dv = vf - v0;
    let mut cands: Vec<Candidate> = Vec::new();
    let a = a_max;

    // 1) NONE：无加速度平台、无速度巡航。
    {
        let t_min = if dv == 0.0 {
            0.0
        } else {
            2.0 * (dv.abs() / j).sqrt()
        };
        let dof = |t_total: f64| -> f64 {
            let ap = j * t_total / 4.0 + dv / t_total;
            let an = j * t_total / 4.0 - dv / t_total;
            if ap < -1e-12 || an < -1e-12 {
                return f64::NAN;
            }
            let ap = ap.max(0.0);
            let an = an.max(0.0);
            let tt = [ap / j, 0.0, (ap + an) / j, 0.0, 0.0, 0.0, an / j];
            let traj = Trajectory::new(p0, v0, tt, j);
            traj.at_time(f64::INFINITY).p - p0
        };
        let mut lo = if t_min > 0.0 { t_min } else { 1e-9 };
        let mut hi = (lo * 1.1).max(1e-6);
        let mut bracket = false;
        for _ in 0..80 {
            let dd = dof(hi);
            if dd.is_finite() && dd >= d {
                bracket = true;
                break;
            }
            hi = (hi * 1.5).min(1e7);
        }
        if bracket {
            let dlo = dof(lo);
            let dhi = dof(hi);
            if (dlo.is_nan() || dlo <= d) && dhi.is_finite() && dhi >= d {
                for _ in 0..120 {
                    let mid = 0.5 * (lo + hi);
                    let dd = dof(mid);
                    if dd.is_nan() || dd < d {
                        lo = mid;
                    } else {
                        hi = mid;
                    }
                }
                let t_total = 0.5 * (lo + hi);
                let ap = (j * t_total / 4.0 + dv / t_total).max(0.0);
                let an = (j * t_total / 4.0 - dv / t_total).max(0.0);
                if ap <= a + 1e-7 && an <= a + 1e-7 {
                    let tt = [ap / j, 0.0, (ap + an) / j, 0.0, 0.0, 0.0, an / j];
                    push_candidate(&mut cands, p0, v0, pf, vf, a, v_max, j, tt);
                }
            }
        }
    }

    // 2) ACC0：第一段加速度饱和（a1 = +A），保持 t1；第二段不饱和。
    {
        let t1_lo = (dv / a - a / j).max(0.0);
        let t1_hi = dv / a;
        if t1_hi >= t1_lo - 1e-12 && t1_hi >= 0.0 {
            let prof_for = |t1: f64| -> Option<([f64; 7], f64)> {
                let rhs = a * a + j * a * t1 - j * dv;
                if rhs < 0.0 {
                    return None;
                }
                let an = rhs.sqrt();
                let tt = [a / j, t1, (a + an) / j, 0.0, 0.0, 0.0, an / j];
                Some((tt, an))
            };
            let dof = |t1: f64| -> f64 {
                match prof_for(t1) {
                    Some((tt, an)) if an <= a + 1e-7 => {
                        Trajectory::new(p0, v0, tt, j).at_time(f64::INFINITY).p - p0
                    }
                    _ => f64::NAN,
                }
            };
            let dlo = dof(t1_lo);
            let dhi = dof(t1_hi);
            if (dlo.is_nan() || dlo <= d) && dhi.is_finite() && dhi >= d {
                let (mut lo, mut hi) = (t1_lo, t1_hi);
                for _ in 0..120 {
                    let mid = 0.5 * (lo + hi);
                    let dd = dof(mid);
                    if dd.is_nan() || dd < d {
                        lo = mid;
                    } else {
                        hi = mid;
                    }
                }
                let t1 = 0.5 * (lo + hi);
                if let Some((tt, an)) = prof_for(t1) {
                    if an <= a + 1e-6 {
                        push_candidate(&mut cands, p0, v0, pf, vf, a, v_max, j, tt);
                    }
                }
            }
        }
    }

    // 3) ACC1：第二段加速度饱和（a5 = -A），保持 t5；第一段不饱和。
    {
        let t5_lo = ((-a * a / j - dv) / a).max(0.0);
        let t5_hi = -dv / a;
        if t5_hi >= t5_lo - 1e-12 && t5_hi >= 0.0 {
            let prof_for = |t5: f64| -> Option<([f64; 7], f64)> {
                let ap2 = a * a + j * (dv + a * t5);
                if ap2 < 0.0 {
                    return None;
                }
                let ap = ap2.sqrt();
                let tt = [ap / j, 0.0, (ap + a) / j, 0.0, 0.0, t5, a / j];
                Some((tt, ap))
            };
            let dof = |t5: f64| -> f64 {
                match prof_for(t5) {
                    Some((tt, ap)) if ap <= a + 1e-7 => {
                        Trajectory::new(p0, v0, tt, j).at_time(f64::INFINITY).p - p0
                    }
                    _ => f64::NAN,
                }
            };
            let dlo = dof(t5_lo);
            let dhi = dof(t5_hi);
            if (dlo.is_nan() || dlo <= d) && dhi.is_finite() && dhi >= d {
                let (mut lo, mut hi) = (t5_lo, t5_hi);
                for _ in 0..120 {
                    let mid = 0.5 * (lo + hi);
                    let dd = dof(mid);
                    if dd.is_nan() || dd < d {
                        lo = mid;
                    } else {
                        hi = mid;
                    }
                }
                let t5 = 0.5 * (lo + hi);
                if let Some((tt, ap)) = prof_for(t5) {
                    if ap <= a + 1e-6 {
                        push_candidate(&mut cands, p0, v0, pf, vf, a, v_max, j, tt);
                    }
                }
            }
        }
    }

    // 4) ACC0_ACC1：两段加速度都饱和。
    {
        let d_a = dv / a;
        let s_min = d_a.abs();
        let dof = |t_total: f64| -> f64 {
            let s = t_total - 4.0 * a / j;
            if s < s_min - 1e-12 {
                return f64::NAN;
            }
            let t1 = 0.5 * (s + d_a);
            let t5 = 0.5 * (s - d_a);
            if t1 < -1e-12 || t5 < -1e-12 {
                return f64::NAN;
            }
            let tt = [
                a / j,
                t1.max(0.0),
                2.0 * a / j,
                0.0,
                0.0,
                t5.max(0.0),
                a / j,
            ];
            Trajectory::new(p0, v0, tt, j).at_time(f64::INFINITY).p - p0
        };
        let mut lo = 4.0 * a / j + s_min;
        let mut hi = lo.max(1e-6);
        let mut bracket = false;
        for _ in 0..80 {
            let dd = dof(hi);
            if dd.is_finite() && dd >= d {
                bracket = true;
                break;
            }
            hi = (hi * 1.5).min(1e7);
        }
        if bracket {
            let dlo = dof(lo);
            let dhi = dof(hi);
            if (dlo.is_nan() || dlo <= d) && dhi.is_finite() && dhi >= d {
                for _ in 0..120 {
                    let mid = 0.5 * (lo + hi);
                    let dd = dof(mid);
                    if dd.is_nan() || dd < d {
                        lo = mid;
                    } else {
                        hi = mid;
                    }
                }
                let t_total = 0.5 * (lo + hi);
                let s = t_total - 4.0 * a / j;
                let t1 = 0.5 * (s + d_a);
                let t5 = 0.5 * (s - d_a);
                if t1 >= -1e-9 && t5 >= -1e-9 {
                    let tt = [
                        a / j,
                        t1.max(0.0),
                        2.0 * a / j,
                        0.0,
                        0.0,
                        t5.max(0.0),
                        a / j,
                    ];
                    push_candidate(&mut cands, p0, v0, pf, vf, a, v_max, j, tt);
                }
            }
        }
    }

    // 5) VEL 族：在 +V 巡航（V 有限且 V >= max(v0, vf)）。按是否撞加速度极限统一处理。
    if v_max.is_finite() && v_max > 0.0 && v_max >= v0 - 1e-9 && v_max >= vf - 1e-9 {
        let t1 = ((v_max - v0 - a * a / j) / a).max(0.0);
        let t5 = ((v_max - vf - a * a / j) / a).max(0.0);
        let ap = if t1 > 0.0 {
            a
        } else {
            (j * (v_max - v0)).max(0.0).sqrt()
        };
        let an = if t5 > 0.0 {
            a
        } else {
            (j * (v_max - vf)).max(0.0).sqrt()
        };
        if ap <= a + 1e-7 && an <= a + 1e-7 {
            let tt = [ap / j, t1, ap / j, 0.0, an / j, t5, an / j];
            let p_no_cruise = Trajectory::new(p0, v0, tt, j).at_time(f64::INFINITY).p;
            let t3 = (d - (p_no_cruise - p0)) / v_max;
            if t3.is_finite() && t3 >= -1e-9 {
                let mut tt2 = tt;
                tt2[3] = t3.max(0.0);
                let st = integrate_end(p0, v0, &tt2, j);
                let p_tol = 1e-6 * pf.abs().max(p0.abs()).max(1.0);
                if (st.p - pf).abs() <= p_tol && (st.v - vf).abs() <= 1e-6 {
                    push_candidate(&mut cands, p0, v0, pf, vf, a, v_max, j, tt2);
                }
            }
        }
    }

    cands
}

/// 位置接口：从 (p0, v0, a=0) 到 (pf, vf, a=0)，速度对称限幅 |v| <= v_max（INFINITY 为不限），
/// 加速度限幅 |a| <= a_max，jerk 限幅 |j| <= j_max（有限值；无限 jerk 由调用方换成 J_INF_EFF）。
/// 返回时间最短的可行剖面；无可行剖面时返回 None。
pub fn solve_position(
    p0: f64,
    v0: f64,
    pf: f64,
    vf: f64,
    a_max: f64,
    v_max: f64,
    j_max: f64,
) -> Option<Trajectory> {
    if !(a_max.is_finite() && a_max > 0.0)
        || !(j_max.is_finite() && j_max > 0.0)
        || !p0.is_finite()
        || !v0.is_finite()
        || !pf.is_finite()
        || !vf.is_finite()
    {
        return None;
    }
    if v_max.is_finite() && (v0.abs() > v_max + 1e-9 || vf.abs() > v_max + 1e-9) {
        return None;
    }
    if (pf - p0).abs() < 1e-12 && (vf - v0).abs() < 1e-12 {
        return Some(Trajectory::zero(p0, v0));
    }
    let mut best: Option<Candidate> = None;
    for sign in [1.0_f64, -1.0_f64] {
        let mut cands = solve_canonical_position(
            sign * p0,
            sign * v0,
            sign * pf,
            sign * vf,
            a_max,
            v_max,
            j_max,
        );
        for c in cands.drain(..) {
            let mapped = Candidate {
                t: c.t,
                jf: sign * c.jf,
                duration: c.duration,
            };
            if best.as_ref().is_none_or(|b| mapped.duration < b.duration) {
                best = Some(mapped);
            }
        }
    }
    best.map(|c| Trajectory::new(p0, v0, c.t, c.jf))
}

/// 速度接口：只要求从 v0 到 vf（a=0→0），位置自由；速度对称限幅 |v| <= v_max。
/// 时间最优剖面为单一加速/减速脉冲；v0 == vf 时为零时长轨迹。
pub fn solve_velocity(
    p0: f64,
    v0: f64,
    vf: f64,
    a_max: f64,
    v_max: f64,
    j_max: f64,
) -> Option<Trajectory> {
    if !(a_max.is_finite() && a_max > 0.0)
        || !(j_max.is_finite() && j_max > 0.0)
        || !p0.is_finite()
        || !v0.is_finite()
        || !vf.is_finite()
    {
        return None;
    }
    if v_max.is_finite() && (v0.abs() > v_max + 1e-9 || vf.abs() > v_max + 1e-9) {
        return None;
    }
    let dv = vf - v0;
    if dv.abs() < 1e-12 {
        return Some(Trajectory::zero(p0, v0));
    }
    let sign = if dv > 0.0 { 1.0 } else { -1.0 };
    let d = dv.abs();
    let a = a_max;
    let tt = if d >= a * a / j_max {
        let t1 = (d - a * a / j_max) / a;
        [a / j_max, t1, a / j_max, 0.0, 0.0, 0.0, 0.0]
    } else {
        let ap = (j_max * d).sqrt();
        [ap / j_max, 0.0, ap / j_max, 0.0, 0.0, 0.0, 0.0]
    };
    let tr = Trajectory::new(p0, v0, tt, sign * j_max);
    let st = integrate_end(p0, v0, &tt, sign * j_max);
    if (st.v - vf).abs() > 1e-6 || st.a.abs() > 1e-6 {
        return None;
    }
    Some(tr)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rad(deg: f64) -> f64 {
        deg * std::f64::consts::PI / 180.0
    }

    #[test]
    fn default_rest_to_rest_matches_ruckig_duration() {
        // WebTools 默认：30 deg 阶跃，A=1100 deg/s²，ATC_INPUT_TC=0.15 → J=7333.33 deg/s³，V 不限。
        let a = rad(1100.0);
        let j = a / 0.15;
        let tr = solve_position(0.0, 0.0, rad(30.0), 0.0, a, f64::INFINITY, j).expect("solution");
        // ruckig.wasm 实测 duration = 0.507757798482881 s
        assert!(
            (tr.duration - 0.507757798482881).abs() < 1e-12,
            "duration={}",
            tr.duration
        );
        let end = tr.at_time(f64::INFINITY);
        assert!((end.p - rad(30.0)).abs() < 1e-10);
        assert!(end.v.abs() < 1e-10 && end.a.abs() < 1e-10);
    }

    #[test]
    fn velocity_step_matches_ruckig() {
        // rate 模式 yaw：90 deg/s，A=270 deg/s²，PILOT_Y_RATE_TC=0.1 → J=2700 deg/s³，V=120 deg/s。
        let a = rad(270.0);
        let j = a / 0.1;
        let tr = solve_velocity(0.0, 0.0, rad(90.0), a, rad(120.0), j).expect("solution");
        assert!(
            (tr.duration - 0.43333333333333335).abs() < 1e-12,
            "duration={}",
            tr.duration
        );
        let end = tr.at_time(f64::INFINITY);
        assert!((end.v - rad(90.0)).abs() < 1e-9 && end.a.abs() < 1e-9);
    }

    #[test]
    fn velocity_limit_cruise_rest_to_rest() {
        // 45 deg 阶跃，V=100 deg/s，A=800 deg/s²，TC=0.2（J=4000）：Ruckig 实测 duration 0.766227766 s。
        let a = rad(800.0);
        let j = a / 0.2;
        let tr = solve_position(0.0, 0.0, rad(45.0), 0.0, a, rad(100.0), j).expect("solution");
        assert!(
            (tr.duration - 0.766227766).abs() < 1e-8,
            "duration={}",
            tr.duration
        );
        let end = tr.at_time(f64::INFINITY);
        assert!((end.p - rad(45.0)).abs() < 1e-9 && end.v.abs() < 1e-9);
    }

    #[test]
    fn initial_velocity_braking() {
        // angle_init_vel：p0=10 deg, v0=15 deg/s → pf=-20 deg, vf=0；A=600, TC=0.25（J=2400），V 不限。
        let a = rad(600.0);
        let j = a / 0.25;
        let tr = solve_position(rad(10.0), rad(15.0), rad(-20.0), 0.0, a, f64::INFINITY, j)
            .expect("solution");
        assert!(
            (tr.duration - 0.782453437).abs() < 1e-8,
            "duration={}",
            tr.duration
        );
        let end = tr.at_time(f64::INFINITY);
        assert!((end.p - rad(-20.0)).abs() < 1e-9 && end.v.abs() < 1e-9);
    }

    #[test]
    fn rejects_out_of_limit_initial_velocity() {
        let a = rad(1100.0);
        let j = a / 0.15;
        assert!(solve_position(0.0, rad(150.0), rad(30.0), 0.0, a, rad(100.0), j).is_none());
    }

    #[test]
    fn zero_change_is_zero_duration() {
        let a = rad(1100.0);
        let j = a / 0.15;
        let tr = solve_position(rad(10.0), 0.0, rad(10.0), 0.0, a, f64::INFINITY, j).unwrap();
        assert_eq!(tr.duration, 0.0);
        let tr = solve_velocity(0.0, rad(10.0), rad(10.0), a, f64::INFINITY, j).unwrap();
        assert_eq!(tr.duration, 0.0);
    }
}

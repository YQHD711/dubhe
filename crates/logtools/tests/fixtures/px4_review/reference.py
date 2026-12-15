#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""px4_review 独立参考：用 pyulog（Flight Review 同款 ULog 解析库）重算 summary / modes / checks severity /
charts 采样，生成 tests/fixtures/px4_review/golden.json。

- 只读日志；不改原文件。
- 与 Rust 实现（crates/logtools/src/px4_review.rs）独立：本脚本只依赖 pyulog + 标准库，按 .tmp/px4_review_spec.md
  与 lead 确认的口径（modes 分源分表、failsafe 优先 vehicle_status.failsafe、actuator_motors 过滤 NaN 通道等）重算。
- 运行：python .tmp/px4_reference.py（或 python crates/logtools/tests/fixtures/px4_review/reference.py）
- 产物：crates/logtools/tests/fixtures/px4_review/golden.json；调试全量输出 .tmp/px4-ref-full.json（若 .tmp 存在）。
"""
import bisect
import hashlib
import json
import math
import os
import sys
from datetime import datetime, timezone

from pyulog import ULog

try:
    import importlib.metadata as _md
    PYULOG_VERSION = _md.version("pyulog")
except Exception:
    PYULOG_VERSION = "unknown"

HERE = os.path.dirname(os.path.abspath(__file__))
if os.path.basename(HERE) == "px4_review":
    ROOT = os.path.abspath(os.path.join(HERE, "..", "..", "..", "..", ".."))
else:
    ROOT = os.path.abspath(os.path.join(HERE, ".."))
FIX = os.path.join(ROOT, "crates", "logtools", "tests", "fixtures", "px4_review")
LOGS = os.path.join(FIX, "logs")

DEFAULT_MAX_POINTS = 1600
MIN_MAX_POINTS = 200
MAX_MAX_POINTS = 2000
ALIGN_TOL_US = 250_000

EKF_FIELDS = [
    ("pos", "pos_test_ratio"),
    ("vel", "vel_test_ratio"),
    ("hgt", "hgt_test_ratio"),
    ("hdg", "hdg_test_ratio"),
    ("mag", "mag_test_ratio"),
    ("tas", "tas_test_ratio"),
    ("hagl", "hagl_test_ratio"),
    ("beta", "beta_test_ratio"),
]

# 夹具：仓库 data/logs 中的 3 份真实 PX4 日志（均 <= 6 MB，总计约 12.7 MB）
FIXTURE_LOGS = [
    {
        "file": "sample.ulg",
        "source": "data/logs/sample.ulg",
        "description": "旧固件 PX4 样例（15 topics；无 battery/GPS/RC/land_detected/actuator_armed/IMU status；有 commander_state、estimator_status.vibe、sensor_combined；actuator_outputs 为 PWM 900us 全零百分比；含 4 个 dropout）",
    },
    {
        "file": "px4-log40.ulg",
        "source": "data/logs/px4-log40.ulg",
        "description": "2026 新固件实飞（76 topics；无 GPS；无 commander_state，走 vehicle_status.nav_state 新表：OFFBOARD -> AUTO_LAND -> POSCTL；多实例 estimator_status_0/_1、vehicle_imu_status_0/_1、actuator_outputs_0..2；EKF 未启用 ratio 为 NaN；voltage_cell_v 全 0）",
    },
    {
        "file": "px4-log11.ulg",
        "source": "data/logs/px4-log11.ulg（与 QGC log_11_2026-6-8-10-36-28.ulg 同源同大小）",
        "description": "2026 带 GPS 实飞（73 个逻辑 topic；GPS fix_type=4、21..24 sats；commander_state=POSCTL；多实例 estimator_status_0..3、vehicle_imu_status_0/_1、actuator_outputs_0/_2；旧固件 vehicle_imu_status 无 gyro_clipping 字段 -> gyro_clip_total=null；执行器饱和/不均衡/EKF mag ratio 触发 warn）",
    },
]

CASES = [
    {"name": "sample_full", "log": "sample.ulg", "params": {}},
    {"name": "sample_window_120_170", "log": "sample.ulg", "params": {"time_start_s": 120.0, "time_end_s": 170.0}},
    {"name": "sample_clipped_0_150", "log": "sample.ulg", "params": {"time_start_s": 0.0, "time_end_s": 150.0}},
    {"name": "log40_full", "log": "px4-log40.ulg", "params": {}},
    {"name": "log40_window_620_720", "log": "px4-log40.ulg", "params": {"time_start_s": 620.0, "time_end_s": 720.0}},
    {"name": "log40_window_620_720_max200", "log": "px4-log40.ulg", "params": {"time_start_s": 620.0, "time_end_s": 720.0, "max_points": 200}},
    {"name": "log40_only_end_650", "log": "px4-log40.ulg", "params": {"time_end_s": 650.0}},
    {"name": "log11_full", "log": "px4-log11.ulg", "params": {}},
    {"name": "log11_window_1435_1462", "log": "px4-log11.ulg", "params": {"time_start_s": 1435.0, "time_end_s": 1462.0}},
]


# ---------------------------------------------------------------------------
# 与 Rust 实现逐条对齐的纯函数
# ---------------------------------------------------------------------------

def jnum(v):
    return v if (v is not None and isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)) else None


def ffinite(x):
    try:
        return math.isfinite(float(x))
    except Exception:
        return False


def fmax(vals):
    xs = [float(x) for x in vals if ffinite(x)]
    return max(xs) if xs else None


def fmin(vals):
    xs = [float(x) for x in vals if ffinite(x)]
    return min(xs) if xs else None


def fmean(vals):
    xs = [float(x) for x in vals if ffinite(x)]
    return sum(xs) / len(xs) if xs else None


def first_finite(vals):
    for x in vals:
        if ffinite(x):
            return float(x)
    return None


def wrap180(x):
    r = ((x + 180.0) % 360.0) - 180.0
    if r == -180.0:
        r = 180.0
    return r


def quat_to_euler_deg(w, x, y, z):
    if not all(math.isfinite(v) for v in (w, x, y, z)):
        return None
    roll = math.atan2(2.0 * (w * x + y * z), 1.0 - 2.0 * (x * x + y * y))
    sinp = max(-1.0, min(1.0, 2.0 * (w * y - z * x)))
    pitch = math.asin(sinp)
    yaw = math.atan2(2.0 * (w * z + x * y), 1.0 - 2.0 * (y * y + z * z))
    out = [math.degrees(roll), math.degrees(pitch), math.degrees(yaw)]
    return out if all(math.isfinite(v) for v in out) else None


def pick_indices(n, m):
    if n == 0:
        return []
    if n <= m:
        return list(range(n))
    denom = max(m - 1, 1)
    return [i * (n - 1) // denom for i in range(m)]


def nearest_idx(times, t, tol=ALIGN_TOL_US):
    if not times:
        return None
    pos = bisect.bisect_left(times, t)
    best = None
    if pos < len(times):
        best = pos
    if pos > 0:
        i = pos - 1
        if best is None or abs(times[i] - t) <= abs(times[best] - t):
            best = i
    if best is not None and abs(times[best] - t) <= tol:
        return best
    return None


def zoh_intervals(times, active, win_end):
    out = []
    n = min(len(times), len(active))
    for i in range(n):
        if not active[i]:
            continue
        s = times[i]
        e = times[i + 1] if i + 1 < len(times) else win_end
        e = min(e, win_end)
        if e <= s:
            continue
        if out and s <= out[-1][1]:
            if e > out[-1][1]:
                out[-1] = (out[-1][0], e)
            continue
        out.append((s, e))
    return out


def intervals_us(iv):
    return sum(e - s for s, e in iv)


def in_intervals(iv, t):
    return any(s <= t < e for s, e in iv)


def to_us(sec):
    us = float(sec) * 1e6
    us = math.floor(us + 0.5) if us >= 0 else -math.floor(-us + 0.5)
    if us <= 0:
        return 0
    return int(us)


def pct(x):
    """取一个值：None -> None，非有限 -> None。"""
    return x if (x is not None and math.isfinite(x)) else None


# ---------------------------------------------------------------------------
# 模式名表（lead 确认：按来源分表）
# ---------------------------------------------------------------------------
COMMANDER_MODES = {
    0: "MANUAL", 1: "ALTCTL", 2: "POSCTL", 3: "MISSION", 4: "LOITER", 5: "RTL", 6: "ACRO",
    7: "OFFBOARD", 8: "STAB", 9: "RATTITUDE", 10: "AUTO_TAKEOFF", 11: "AUTO_LAND", 12: "FOLLOW",
    13: "PRECLAND", 14: "ORBIT", 15: "VTOL_TAKEOFF",
}
NAV_NEW_MODES = {
    0: "MANUAL", 1: "ALTCTL", 2: "POSCTL", 3: "AUTO_MISSION", 4: "AUTO_LOITER", 5: "AUTO_RTL",
    6: "POSITION_SLOW", 10: "ACRO", 12: "DESCEND", 13: "TERMINATION", 14: "OFFBOARD", 15: "STAB",
    17: "AUTO_TAKEOFF", 18: "AUTO_LAND", 19: "AUTO_FOLLOW_TARGET", 20: "AUTO_PRECLAND", 21: "ORBIT",
    22: "AUTO_VTOL_TAKEOFF",
}
NAV_OLD_MODES = {
    0: "MANUAL", 1: "ALTCTL", 2: "POSCTL", 3: "AUTO_MISSION", 4: "AUTO_LOITER", 5: "AUTO_RTL",
    6: "ACRO", 7: "DESCEND", 8: "TERMINATION", 9: "OFFBOARD", 10: "STAB", 11: "AUTO_TAKEOFF",
    12: "AUTO_LAND", 13: "AUTO_FOLLOW_TARGET", 14: "AUTO_PRECLAND", 15: "ORBIT", 16: "AUTO_VTOL_TAKEOFF",
}


def mode_name(kind, code):
    if kind == "commander":
        if code in COMMANDER_MODES:
            return COMMANDER_MODES[code]
    elif kind == "nav_new":
        if code in NAV_NEW_MODES:
            return NAV_NEW_MODES[code]
        if 23 <= code <= 30:
            return "EXTERNAL%d" % (code - 22)
    elif kind == "nav_old":
        if code in NAV_OLD_MODES:
            return NAV_OLD_MODES[code]
        if 17 <= code <= 24:
            return "EXTERNAL%d" % (code - 16)
    return "mode %d" % code


# ---------------------------------------------------------------------------
# 数据读取
# ---------------------------------------------------------------------------

class Topic:
    def __init__(self, name, t, d):
        self.name = name
        self.t = t
        self.d = d

    def __len__(self):
        return len(self.t)

    def has(self, f):
        return f in self.d

    def raw(self, f):
        return self.d.get(f)


def load_all(u):
    by_name = {}
    for dl in u.data_list:
        base = dl.name
        t = [int(x) for x in dl.data["timestamp"]]
        d = {}
        for k, v in dl.data.items():
            if k == "timestamp":
                continue
            d[k] = [float(x) for x in v]
        by_name.setdefault(base, []).append((int(dl.multi_id), t, d))
    topics = {}
    for base, lst in by_name.items():
        lst.sort(key=lambda x: x[0])
        multi_id, t, d = lst[0]
        # 与 logparse 实际命名对齐：仅多实例 topic 追加 _<multi_id>（单实例保持原名）。
        actual_name = base if len(lst) == 1 else "%s_%d" % (base, multi_id)
        topics[base] = Topic(actual_name, t, d)
    return topics, by_name


def clip_topic(topic, ws, we):
    if topic is None:
        return None
    idx = [i for i, t in enumerate(topic.t) if ws <= t <= we]
    if not idx:
        return None
    return Topic(topic.name, [topic.t[i] for i in idx], {k: [v[i] for i in idx] for k, v in topic.d.items()})


# ---------------------------------------------------------------------------
# 窗口
# ---------------------------------------------------------------------------

def resolve_window(ls, le, params):
    rs = params.get("time_start_s", None)
    re_ = params.get("time_end_s", None)
    log_start_s = ls / 1e6
    log_end_s = le / 1e6
    s_raw = rs if rs is not None else log_start_s
    e_raw = re_ if re_ is not None else log_end_s
    s_us = to_us(s_raw)
    e_us = to_us(e_raw)
    cs = max(s_us, ls)
    ce = min(e_us, le)
    clipped = s_us < ls or e_us > le
    whole = (cs == ls and ce == le)
    return {
        "start_us": cs,
        "end_us": ce,
        "start_s": cs / 1e6,
        "end_s": ce / 1e6,
        "duration_s": (ce - cs) / 1e6,
        "whole": whole,
        "requested_start_s": rs,
        "requested_end_s": re_,
        "clipped": clipped,
    }


# ---------------------------------------------------------------------------
# 主计算
# ---------------------------------------------------------------------------

def compute_case(u, log_meta, case, max_points, nf_box):
    params = case["params"]
    all_topics, by_name = load_all(u)
    all_ts = []
    for base, lst in by_name.items():
        for _, t, _d in lst:
            all_ts.extend(x for x in t if x > 0)
    ls, le = min(all_ts), max(all_ts)
    win = resolve_window(ls, le, params)
    ws, we = win["start_us"], win["end_us"]
    duration_s = win["duration_s"]

    def T(base):
        return clip_topic(all_topics.get(base), ws, we)

    att = T("vehicle_attitude")
    att_sp = T("vehicle_attitude_setpoint")
    lp = T("vehicle_local_position")
    lp_sp = T("vehicle_local_position_setpoint")
    batt = T("battery_status")
    motors = T("actuator_motors")
    outputs = T("actuator_outputs")
    imu = T("vehicle_imu_status")
    est = T("estimator_status")
    sensor = T("sensor_combined")
    gps = T("vehicle_gps_position")
    rc = T("input_rc")
    manual = T("manual_control_setpoint")
    cpu = T("cpuload")
    armed_t = T("actuator_armed")
    land = T("vehicle_land_detected")
    status = T("vehicle_status")
    commander = T("commander_state")
    fflags = T("failsafe_flags")

    def raw(topic, f):
        if topic is None or not topic.has(f):
            return None
        c = topic.raw(f)
        if any(not ffinite(x) for x in c):
            nf_box[0] = True
        return c

    # ---------------- armed / flight ----------------
    armed_intervals = []
    armed_s = None
    armed_src = ""
    if armed_t is not None:
        v = raw(armed_t, "armed")
        if v is not None:
            active = [ffinite(x) and x != 0.0 for x in v]
            armed_intervals = zoh_intervals(armed_t.t, active, we)
            armed_s = intervals_us(armed_intervals) / 1e6
            armed_src = "actuator_armed.armed"
    if armed_s is None and status is not None:
        v = raw(status, "arming_state")
        if v is not None:
            active = [ffinite(x) and abs(x - 2.0) < 0.5 for x in v]
            armed_intervals = zoh_intervals(status.t, active, we)
            armed_s = intervals_us(armed_intervals) / 1e6
            armed_src = "vehicle_status.arming_state"
    flight_s = None
    if land is not None:
        v = raw(land, "landed")
        if v is not None:
            active = [ffinite(x) and x < 0.5 for x in v]
            flight_s = intervals_us(zoh_intervals(land.t, active, we)) / 1e6

    # ---------------- 位置/高度/速度 ----------------
    altitude_source = None
    max_alt = min_alt = max_climb = max_sink = max_hspeed = distance = None
    if lp is not None:
        altitude_source = "vehicle_local_position"
        z = raw(lp, "z")
        if z is not None:
            alt = [-x for x in z]
            max_alt = fmax(alt)
            min_alt = fmin(alt)
        vz = raw(lp, "vz")
        if vz is not None:
            max_climb = fmax([-x for x in vz])
            max_sink = fmax(vz)
        vx = raw(lp, "vx")
        vy = raw(lp, "vy")
        if vx is not None and vy is not None:
            sp = []
            for i in range(len(lp)):
                if ffinite(vx[i]) and ffinite(vy[i]):
                    sp.append(math.hypot(vx[i], vy[i]))
                else:
                    sp.append(float("nan"))
            max_hspeed = fmax(sp)
        x = raw(lp, "x")
        y = raw(lp, "y")
        if x is not None and y is not None:
            prev = None
            d = 0.0
            anyv = False
            for i in range(len(lp)):
                if ffinite(x[i]) and ffinite(y[i]):
                    if prev is not None:
                        d += math.hypot(x[i] - prev[0], y[i] - prev[1])
                    prev = (x[i], y[i])
                    anyv = True
            if anyv and math.isfinite(d):
                distance = d

    # ---------------- 姿态欧拉角与设定 ----------------
    att_e = None
    if att is not None:
        n = len(att)
        cols = [att.raw("q[%d]" % k) for k in range(4)]
        out = []
        for i in range(n):
            q = [0.0, 0.0, 0.0, 0.0]
            ok = True
            for k in range(4):
                c = cols[k]
                if c is None or i >= len(c):
                    ok = False
                    break
                x = c[i]
                if ffinite(x):
                    q[k] = x
                else:
                    nf_box[0] = True
                    ok = False
                    break
            out.append(quat_to_euler_deg(*q) if ok else None)
        att_e = out

    sp_mode = None
    sp_e = None
    if att_sp is not None:
        qnames = ["q_d[%d]" % k for k in range(4)]
        if all(att_sp.has(x) for x in qnames):
            sp_mode = "quat"
            n = len(att_sp)
            cols = [att_sp.raw(x) for x in qnames]
            out = []
            for i in range(n):
                q = [0.0, 0.0, 0.0, 0.0]
                ok = True
                for k in range(4):
                    c = cols[k]
                    if c is None or i >= len(c):
                        ok = False
                        break
                    x = c[i]
                    if ffinite(x):
                        q[k] = x
                    else:
                        nf_box[0] = True
                        ok = False
                        break
                out.append(quat_to_euler_deg(*q) if ok else None)
            sp_e = out
        elif att_sp.has("roll_body") and att_sp.has("pitch_body") and att_sp.has("yaw_body"):
            sp_mode = "euler"
            r = raw(att_sp, "roll_body")
            p = raw(att_sp, "pitch_body")
            y = raw(att_sp, "yaw_body")
            if r is not None and p is not None and y is not None:
                out = []
                for i in range(len(att_sp)):
                    if ffinite(r[i]) and ffinite(p[i]) and ffinite(y[i]):
                        out.append([math.degrees(r[i]), math.degrees(p[i]), math.degrees(y[i])])
                    else:
                        out.append(None)
                sp_e = out

    # ---------------- 姿态跟踪（检查用全分辨率配对） ----------------
    att_check = None
    att_pairs_total = 0
    if att is not None and att_sp is not None and att_e is not None and sp_e is not None:
        att_times = att.t
        sp_times = att_sp.t
        all_pairs = []
        for i, ev in enumerate(att_e):
            if ev is None:
                continue
            j = nearest_idx(sp_times, att_times[i])
            if j is None:
                continue
            s = sp_e[j]
            if s is None:
                continue
            all_pairs.append((i, wrap180(ev[0] - s[0]), wrap180(ev[1] - s[1])))
        att_pairs_total = len(all_pairs)
        armed_pairs = [(r, p) for (i, r, p) in all_pairs if in_intervals(armed_intervals, att_times[i])]
        use_armed = bool(armed_intervals) and len(armed_pairs) >= 10
        chosen = armed_pairs if use_armed else [(r, p) for (_, r, p) in all_pairs]
        if len(chosen) >= 10:
            n = float(len(chosen))
            ms = sum((r * r + p * p) / 2.0 for r, p in chosen) / n
            rms = math.sqrt(ms)
            mx = max(max(abs(r), abs(p)) for r, p in chosen)
            if math.isfinite(rms) and math.isfinite(mx):
                att_check = {"rms": rms, "max": mx, "pairs": len(chosen), "armed": use_armed}

    # ---------------- battery ----------------
    battery = None
    batt_cells_zero = False
    if batt is not None:
        n = len(batt)
        v = raw(batt, "voltage_v")
        c = raw(batt, "current_a")
        min_v = fmin(v) if v is not None else None
        max_v = fmax(v) if v is not None else None
        max_c = fmax(c) if c is not None else None
        mean_c = fmean(c) if c is not None else None
        max_power = None
        if v is not None and c is not None:
            for i in range(n):
                a, b = v[i], c[i]
                if ffinite(a) and ffinite(b):
                    p = a * b
                    if math.isfinite(p) and (max_power is None or p > max_power):
                        max_power = p
        discharged = raw(batt, "discharged_mah")
        consumed = None
        if discharged is not None:
            lo, hi = fmin(discharged), fmax(discharged)
            if lo is not None and hi is not None:
                consumed = hi - lo
        remaining = raw(batt, "remaining")
        rem_vals = [x * 100.0 for x in remaining] if remaining is not None else None
        rem_start = None
        rem_min = None
        if rem_vals is not None:
            for x in rem_vals:
                if ffinite(x):
                    rem_start = x
                    break
            rem_min = fmin(rem_vals)
        cell_fields = sorted(
            [k for k in batt.d if k.startswith("voltage_cell_v[")],
            key=lambda s: int(s[len("voltage_cell_v["):-1]),
        )
        cells = None
        min_cell_v = None
        if cell_fields:
            active_cells = 0
            mn = None
            for f in cell_fields:
                col = raw(batt, f)
                if col is None:
                    continue
                mx = fmax(col)
                if mx is not None and mx > 0.5:
                    active_cells += 1
                    lo = fmin(col)
                    if lo is not None:
                        mn = lo if mn is None else min(mn, lo)
            cells = active_cells
            min_cell_v = mn
        if cells == 0:
            batt_cells_zero = True
        delta = fmax(raw(batt, "max_cell_voltage_delta")) if raw(batt, "max_cell_voltage_delta") is not None else None
        battery = {
            "min_voltage_v": jnum(min_v),
            "max_voltage_v": jnum(max_v),
            "min_cell_voltage_v": jnum(min_cell_v),
            "cells": cells,
            "max_cell_delta_v": jnum(delta),
            "max_current_a": jnum(max_c),
            "mean_current_a": jnum(mean_c),
            "max_power_w": jnum(max_power),
            "consumed_mah": jnum(consumed),
            "remaining_start_pct": jnum(rem_start),
            "remaining_min_pct": jnum(rem_min),
            "sample_count": n,
        }

    # ---------------- actuators ----------------
    def indexed_fields(topic, prefix):
        out = []
        for k in topic.d:
            if k.startswith(prefix) and k.endswith("]"):
                try:
                    idx = int(k[len(prefix):-1])
                except ValueError:
                    continue
                out.append((idx, k))
        out.sort()
        return out

    def actuator_stats(source, unit, labels, t, chans, n):
        chans = [ch if ch is not None else [None] * n for ch in chans]
        if not chans:
            return {
                "source": source, "unit": unit, "labels": labels, "t": t, "chans": chans, "sample_count": n,
                "max_pct": 0.0, "mean_pct": 0.0, "min_channel_mean_pct": None, "max_channel_mean_pct": None,
                "imbalance_pct": 0.0, "saturation_time_pct": 0.0,
            }
        max_pct = -float("inf")
        total = 0.0
        cnt = 0
        ch_means = []
        for ch in chans:
            s = 0.0
            c = 0
            for x in ch:
                if x is not None and ffinite(x):
                    s += x
                    c += 1
                    if x > max_pct:
                        max_pct = x
            total += s
            cnt += c
            if c > 0:
                ch_means.append(s / c)
        max_out = max_pct if math.isfinite(max_pct) else 0.0
        mean_out = total / cnt if cnt > 0 else 0.0
        min_cm = min(ch_means) if ch_means else None
        max_cm = max(ch_means) if ch_means else None
        ib_sum = 0.0
        ib_n = 0
        sat = 0
        for i in range(n):
            vals = []
            is_sat = False
            for ch in chans:
                if i < len(ch) and ch[i] is not None and ffinite(ch[i]):
                    vals.append(ch[i])
                    if ch[i] >= 95.0:
                        is_sat = True
            if vals:
                ib_sum += max(vals) - min(vals)
                ib_n += 1
            if is_sat:
                sat += 1
        return {
            "source": source, "unit": unit, "labels": labels, "t": t, "chans": chans, "sample_count": n,
            "max_pct": max_out, "mean_pct": mean_out,
            "min_channel_mean_pct": min_cm, "max_channel_mean_pct": max_cm,
            "imbalance_pct": ib_sum / ib_n if ib_n > 0 else 0.0,
            "saturation_time_pct": sat / n * 100.0 if n > 0 else 0.0,
        }

    actuator = None
    if motors is not None:
        fields = indexed_fields(motors, "control[")
        if fields:
            n = len(motors)
            cols = []
            for _, fname in fields:
                col = raw(motors, fname)
                cols.append(col if col is not None else [float("nan")] * n)
            active = [c for c in range(len(fields)) if any(ffinite(x) and abs(x) > 0.001 for x in cols[c])]
            chans = []
            for c in active:
                ch = []
                for x in cols[c]:
                    if ffinite(x):
                        p = x * 100.0
                        ch.append(p if math.isfinite(p) else None)
                    else:
                        ch.append(None)
                chans.append(ch)
            labels = ["M%d" % i for i in range(1, len(chans) + 1)]
            actuator = actuator_stats("actuator_motors", "normalized", labels, motors.t, chans, n)
    if actuator is None and outputs is not None:
        fields = indexed_fields(outputs, "output[")
        if fields:
            n = len(outputs)
            cols = []
            max_raw = -float("inf")
            for _, fname in fields:
                col = raw(outputs, fname)
                col = col if col is not None else [float("nan")] * n
                for x in col:
                    if ffinite(x) and x > max_raw:
                        max_raw = x
                cols.append(col)
            if math.isfinite(max_raw):
                pwm = max_raw > 2.0
                nout = raw(outputs, "noutputs")
                ff = first_finite(nout) if nout is not None else None
                if ff is not None:
                    channels = max(0, min(len(fields), int(math.floor(ff + 0.5) if ff >= 0 else -math.floor(-ff + 0.5))))
                else:
                    channels = sum(1 for c in range(len(fields)) if any(ffinite(x) and abs(x) > 0.001 for x in cols[c]))
                chans = []
                for c in range(channels):
                    ch = []
                    for x in cols[c]:
                        if not ffinite(x):
                            ch.append(None)
                            continue
                        p = max(0.0, min(100.0, (x - 1000.0) / 10.0)) if pwm else x * 100.0
                        ch.append(p if math.isfinite(p) else None)
                    chans.append(ch)
                labels = ["M%d" % i for i in range(1, channels + 1)]
                actuator = actuator_stats("actuator_outputs", "pwm_us" if pwm else "normalized", labels, outputs.t, chans, n)

    # ---------------- vibration ----------------
    imu_present = imu is not None
    sensor_present = sensor is not None
    est_has_vibe = est is not None and any(k.startswith("vibe[") for k in est.d)
    accel_clip_total = gyro_clip_total = accel_vm = gyro_vm = None
    if imu is not None:
        s = 0.0
        present = False
        for ax in range(3):
            f = "accel_clipping[%d]" % ax
            if imu.has(f):
                present = True
                m = fmax(raw(imu, f))
                if m is not None:
                    s += m
        if present:
            accel_clip_total = s
        s = 0.0
        present = False
        for ax in range(3):
            f = "gyro_clipping[%d]" % ax
            if imu.has(f):
                present = True
                m = fmax(raw(imu, f))
                if m is not None:
                    s += m
        if present:
            gyro_clip_total = s
        accel_vm = fmax(raw(imu, "accel_vibration_metric")) if raw(imu, "accel_vibration_metric") is not None else None
        gyro_vm = fmax(raw(imu, "gyro_vibration_metric")) if raw(imu, "gyro_vibration_metric") is not None else None
    vibe_max = None
    if est is not None:
        vf = [k for k in est.d if k.startswith("vibe[")]
        if vf:
            m = None
            for f in vf:
                col = raw(est, f)
                if col is None:
                    continue
                x = fmax(col)
                if x is not None:
                    m = x if m is None else max(m, x)
            vibe_max = m
    accel_rms = accel_max = gyro_max = None
    if sensor is not None:
        ax = raw(sensor, "accelerometer_m_s2[0]")
        ay = raw(sensor, "accelerometer_m_s2[1]")
        az = raw(sensor, "accelerometer_m_s2[2]")
        if ax is not None and ay is not None and az is not None:
            s2 = 0.0
            cnt = 0
            mx = 0.0
            anyv = False
            for i in range(len(sensor)):
                x, y, z = ax[i], ay[i], az[i]
                if ffinite(x) and ffinite(y) and ffinite(z):
                    mag = math.sqrt(x * x + y * y + z * z)
                    if math.isfinite(mag):
                        s2 += mag * mag
                        cnt += 1
                        if not anyv or mag > mx:
                            mx = mag
                            anyv = True
            if cnt > 0:
                r = math.sqrt(s2 / cnt)
                if math.isfinite(r):
                    accel_rms = r
                accel_max = mx
        gx = raw(sensor, "gyro_rad[0]")
        gy = raw(sensor, "gyro_rad[1]")
        gz = raw(sensor, "gyro_rad[2]")
        if gx is not None and gy is not None and gz is not None:
            mx = 0.0
            anyv = False
            for i in range(len(sensor)):
                x, y, z = gx[i], gy[i], gz[i]
                if ffinite(x) and ffinite(y) and ffinite(z):
                    mag = math.sqrt(x * x + y * y + z * z)
                    if math.isfinite(mag) and (not anyv or mag > mx):
                        mx = mag
                        anyv = True
            if anyv:
                gyro_max = mx
    vib_src = None
    if imu is not None:
        vib_src = imu.name
    elif est_has_vibe:
        vib_src = est.name
    elif accel_rms is not None or accel_max is not None or gyro_max is not None:
        vib_src = sensor.name
    vibration = None
    if vib_src is not None:
        imu_based = imu is not None and imu.name == vib_src

        def jint(v):
            return int(math.floor(v + 0.5)) if (v is not None and math.isfinite(v)) else None

        vibration = {
            "source": vib_src,
            "accel_clip_total": jint(accel_clip_total) if imu_based else None,
            "gyro_clip_total": jint(gyro_clip_total) if imu_based else None,
            "accel_vibration_metric_max": jnum(accel_vm) if imu_based else None,
            "gyro_vibration_metric_max": jnum(gyro_vm) if imu_based else None,
            "vibe_max": jnum(vibe_max),
            "accel_rms_mps2": jnum(accel_rms),
            "accel_max_mps2": jnum(accel_max),
            "gyro_max_rads": jnum(gyro_max),
        }

    # ---------------- EKF ----------------
    ekf = None
    if est is not None:
        ratios = {}
        cols = [raw(est, f) for _, f in EKF_FIELDS]
        max_ratio = None
        max_field = None
        over = []
        for k, (short, _f) in enumerate(EKF_FIELDS):
            col = cols[k]
            if col is not None:
                m = fmax(col)
                if m is not None:
                    ratios[short] = jnum(m)
                    if max_ratio is None or m > max_ratio:
                        max_ratio = m
                        max_field = short
                    if m > 1.0:
                        over.append(short)
                else:
                    ratios[short] = None
            else:
                ratios[short] = None
        nonfinite_samples = 0
        for i in range(len(est)):
            bad = False
            for c in cols:
                if c is not None and i < len(c) and not ffinite(c[i]):
                    bad = True
                    break
            if bad:
                nonfinite_samples += 1
        ekf = {
            "source": est.name,
            "ratios": ratios,
            "max_ratio": jnum(max_ratio),
            "max_ratio_field": max_field,
            "over_one_fields": over,
            "non_finite_samples": nonfinite_samples,
        }

    # ---------------- GPS ----------------
    gps_json = None
    if gps is not None:
        sats = raw(gps, "satellites_used")
        min_sats = fmin(sats) if sats is not None else None
        max_sats = fmax(sats) if sats is not None else None
        mean_sats = fmean(sats) if sats is not None else None
        eph = raw(gps, "eph")
        max_eph = fmax(eph) if eph is not None else None
        epv = raw(gps, "epv")
        max_epv = fmax(epv) if epv is not None else None
        ft = raw(gps, "fix_type")
        fix_types = []
        if ft is not None:
            fix_types = sorted(set(int(x) for x in ft if ffinite(x)))
        gps_json = {
            "source": gps.name,
            "min_sats": jnum(min_sats),
            "max_sats": jnum(max_sats),
            "mean_sats": jnum(mean_sats),
            "max_eph_m": jnum(max_eph),
            "max_epv_m": jnum(max_epv),
            "fix_types": fix_types,
            "has_3d_fix": any(x >= 3 for x in fix_types),
            "sample_count": len(gps),
        }

    # ---------------- RC ----------------
    rc_json = None
    rc_value_count = len(indexed_fields(rc, "values[")) if rc is not None else 0
    if rc is not None:
        cc = raw(rc, "channel_count")
        m = fmax(cc) if cc is not None else None
        channel_count = int(math.floor(m + 0.5)) if m is not None else rc_value_count
        rssi = raw(rc, "rssi")
        lost = False
        for f in ("rc_lost", "rc_failsafe"):
            v = raw(rc, f)
            if v is not None and any(ffinite(x) and x != 0.0 for x in v):
                lost = True
        rc_json = {
            "source": rc.name,
            "channel_count": channel_count,
            "rssi_min": jnum(fmin(rssi)) if rssi is not None else None,
            "rssi_max": jnum(fmax(rssi)) if rssi is not None else None,
            "rc_lost_any": lost,
            "sample_count": len(rc),
        }
    elif manual is not None:
        rc_json = {
            "source": manual.name,
            "channel_count": 4,
            "rssi_min": None,
            "rssi_max": None,
            "rc_lost_any": False,
            "sample_count": len(manual),
        }

    # ---------------- CPU ----------------
    cpu_json = None
    if cpu is not None:
        load = raw(cpu, "load")
        ram = raw(cpu, "ram_usage")
        max_load = fmax(load) * 100.0 if (load is not None and fmax(load) is not None) else None
        mean_load = fmean(load) * 100.0 if (load is not None and fmean(load) is not None) else None
        max_ram = fmax(ram) * 100.0 if (ram is not None and fmax(ram) is not None) else None
        cpu_json = {
            "max_load_pct": jnum(max_load),
            "mean_load_pct": jnum(mean_load),
            "max_ram_pct": jnum(max_ram),
            "sample_count": len(cpu),
        }

    # ---------------- events / failsafe ----------------
    LEVEL_ERR = {48, 49, 50, 51}

    def lvl_from_px4(lv):
        if lv in LEVEL_ERR:
            return "error"
        if lv == 52:
            return "warn"
        return "info"

    raw_texts = []
    for m in u.logged_messages:
        ts = int(m.timestamp)
        # logparse cstr_lossy 会 trim_end（ULog 文本常带尾部 \t/空格）；对齐之。
        raw_texts.append({"time_us": ts, "order": len(raw_texts), "level": lvl_from_px4(int(m.log_level)), "message": m.message.rstrip()})
    for d in u.dropouts:
        ts = int(d.timestamp)
        raw_texts.append({"time_us": ts, "order": len(raw_texts), "level": "warn", "message": "dropout %d ms" % int(d.duration)})
    raw_texts.sort(key=lambda e: (e["time_us"], e["order"]))
    win_text = [e for e in raw_texts if ws <= e["time_us"] <= we]
    text_total = len(win_text)
    text_errors = sum(1 for e in win_text if e["level"] == "error")
    text_warnings = sum(1 for e in win_text if e["level"] == "warn")

    fs_value = None
    if status is not None and status.has("failsafe"):
        v = raw(status, "failsafe")
        anyv = any(ffinite(x) and x != 0.0 for x in v)
        if status.has("failsafe_and_user_took_over"):
            t = raw(status, "failsafe_and_user_took_over")
            if any(ffinite(x) and x != 0.0 for x in t):
                anyv = True
        fs_value = anyv
    elif fflags is not None:
        skip = {
            "auto_mission_missing", "offboard_control_signal_lost",
            "global_position_invalid", "global_position_invalid_relaxed",
            "home_position_invalid", "home_position_invalid_relaxed",
        }
        names = [k for k in fflags.d if k != "timestamp" and not k.startswith("mode_req_") and k not in skip]
        triggered = []
        for nm in names:
            v = raw(fflags, nm)
            if v is not None and any(ffinite(x) and x != 0.0 for x in v):
                triggered.append(nm)
        fs_value = len(triggered) > 0

    events_summary = {
        "text_total": text_total,
        "text_errors": text_errors,
        "text_warnings": text_warnings,
        "failsafe_triggered": fs_value,
    }
    prio = {"error": 0, "warn": 1, "info": 2}
    ranked = sorted(enumerate(win_text), key=lambda it: (prio[it[1]["level"]], it[0]))
    chosen_idx = [i for i, _ in ranked[:50]]
    chosen_events = sorted((win_text[i] for i in chosen_idx), key=lambda e: (e["time_us"], e["order"]))
    events_text = [{"t_s": e["time_us"] / 1e6, "level": e["level"], "message": e["message"]} for e in chosen_events]

    # ---------------- modes ----------------
    mode_kind = None
    mode_times = []
    mode_codes = []
    mode_from_commander = False
    if commander is not None and commander.has("main_state"):
        v = raw(commander, "main_state")
        if v is not None:
            mode_times = commander.t
            mode_codes = v
            mode_kind = "commander"
            mode_from_commander = True
    if mode_kind is None and status is not None and status.has("nav_state"):
        v = raw(status, "nav_state")
        if v is not None:
            mode_times = status.t
            mode_codes = v
            mode_kind = "nav_new" if status.has("nav_state_timestamp") else "nav_old"
    modes = []
    if mode_kind is not None:
        segs = []
        cur = None
        for i in range(len(mode_codes)):
            c = mode_codes[i]
            if not ffinite(c):
                continue
            code = int(c)
            t = mode_times[i]
            if cur is None:
                cur = (code, t)
            elif cur[0] != code:
                if t > cur[1]:
                    segs.append((cur[0], cur[1], t))
                cur = (code, t)
        if cur is not None and we > cur[1]:
            segs.append((cur[0], cur[1], we))
        for code, s, e in segs:
            modes.append({
                "name": mode_name(mode_kind, code),
                "code": code,
                "start_s": s / 1e6,
                "end_s": e / 1e6,
                "duration_s": (e - s) / 1e6,
            })

    summary = {
        "duration_s": duration_s,
        "armed_s": jnum(armed_s),
        "flight_s": jnum(flight_s),
        "mode_count": len(modes),
        "max_altitude_m": jnum(max_alt),
        "min_altitude_m": jnum(min_alt),
        "max_horizontal_speed_mps": jnum(max_hspeed),
        "max_climb_mps": jnum(max_climb),
        "max_sink_mps": jnum(max_sink),
        "distance_m": jnum(distance),
        "altitude_source": altitude_source,
        "battery": battery,
        "actuators": None if actuator is None else {
            "source": actuator["source"],
            "unit": actuator["unit"],
            "channels": len(actuator["chans"]),
            "max_pct": jnum(actuator["max_pct"]),
            "mean_pct": jnum(actuator["mean_pct"]),
            "min_channel_mean_pct": jnum(actuator["min_channel_mean_pct"]),
            "max_channel_mean_pct": jnum(actuator["max_channel_mean_pct"]),
            "imbalance_pct": jnum(actuator["imbalance_pct"]),
            "saturation_time_pct": jnum(actuator["saturation_time_pct"]),
            "sample_count": actuator["sample_count"],
        },
        "vibration": vibration,
        "ekf": ekf,
        "gps": gps_json,
        "rc": rc_json,
        "cpu": cpu_json,
        "events": events_summary,
    }

    # ---------------- checks severity（与 Rust 同规则；log_integrity 由 Rust 侧按 logparse 统计断言 ok） ----------------
    checks = []
    # 1 log_integrity: fixtures 均为干净日志（pyulog 成功完整解析；Rust 侧断言 parse 全 0）
    checks.append({"id": "log_integrity", "severity": "ok"})
    # 2 arming
    if armed_s is None:
        checks.append({"id": "arming", "severity": "info"})
    elif armed_s < 0.5:
        checks.append({"id": "arming", "severity": "info"})
    else:
        checks.append({"id": "arming", "severity": "ok"})
    # 3 attitude_tracking
    if att_check is None:
        checks.append({"id": "attitude_tracking", "severity": "info"})
    else:
        rms, mx = att_check["rms"], att_check["max"]
        if rms <= 2.0 and mx <= 10.0:
            sev = "ok"
        elif rms <= 5.0 and mx <= 25.0:
            sev = "warn"
        else:
            sev = "error"
        checks.append({"id": "attitude_tracking", "severity": sev})
    # 4 battery
    if battery is None:
        checks.append({"id": "battery", "severity": "info"})
    else:
        cells = battery["cells"]
        min_cell_reported = battery["min_cell_voltage_v"]
        min_v = battery["min_voltage_v"]
        max_v = battery["max_voltage_v"]
        if cells is not None and cells > 0 and min_cell_reported is not None:
            min_cell = min_cell_reported
        elif min_v is not None and max_v is not None:
            est_cells = int(math.floor(max_v / 4.2 + 0.5))
            est_cells = max(1, min(14, est_cells))
            min_cell = min_v / est_cells
        else:
            min_cell = None
        rem = battery["remaining_min_pct"]
        if min_cell is None and rem is None:
            sev = "info"
        else:
            sev = "ok"
            if min_cell is not None:
                if min_cell < 3.2:
                    sev = "error"
                elif min_cell < 3.5 and sev != "error":
                    sev = "warn"
            if rem is not None:
                if rem < 10.0:
                    sev = "error"
                elif rem < 20.0 and sev != "error":
                    sev = "warn"
        checks.append({"id": "battery", "severity": sev})
    # 5 vibration
    if vibration is None:
        checks.append({"id": "vibration", "severity": "info"})
    else:
        aclip = vibration["accel_clip_total"]
        gclip = vibration["gyro_clip_total"]
        avm = vibration["accel_vibration_metric_max"]
        vibe = vibration["vibe_max"]
        if (aclip or 0.0) > 0.0 or (gclip or 0.0) > 0.0:
            sev = "warn"
        elif (avm is not None and avm > 30.0) or (vibe is not None and vibe > 30.0):
            sev = "warn"
        else:
            sev = "ok"
        checks.append({"id": "vibration", "severity": sev})
    # 6 actuators
    a = summary["actuators"]
    if a is None:
        checks.append({"id": "actuators", "severity": "info"})
    elif a["channels"] == 0:
        checks.append({"id": "actuators", "severity": "info"})
    else:
        sat = a["saturation_time_pct"] or 0.0
        imb = a["imbalance_pct"] or 0.0
        if sat >= 20.0 or imb >= 30.0:
            sev = "error"
        elif sat >= 5.0 or imb >= 15.0:
            sev = "warn"
        else:
            sev = "ok"
        checks.append({"id": "actuators", "severity": sev})
    # 7 ekf
    if ekf is None or ekf["max_ratio"] is None:
        checks.append({"id": "ekf_innovation", "severity": "info"})
    else:
        m = ekf["max_ratio"]
        sev = "error" if m > 5.0 else ("warn" if m > 1.0 else "ok")
        checks.append({"id": "ekf_innovation", "severity": sev})
    # 8 gps
    if gps_json is None:
        checks.append({"id": "gps", "severity": "info"})
    else:
        mn = gps_json["min_sats"]
        eph = gps_json["max_eph_m"]
        bad = (not gps_json["has_3d_fix"]) or (mn is not None and mn < 6.0) or (eph is not None and eph > 5.0)
        checks.append({"id": "gps", "severity": "warn" if bad else "ok"})
    # 9 cpu
    if cpu_json is None or cpu_json["max_load_pct"] is None:
        checks.append({"id": "cpu", "severity": "info"})
    else:
        m = cpu_json["max_load_pct"]
        sev = "error" if m >= 95.0 else ("warn" if m >= 80.0 else "ok")
        checks.append({"id": "cpu", "severity": sev})
    # 10 text_events
    if text_total == 0:
        sev = "info"
    elif text_errors > 0:
        sev = "warn"
    elif text_warnings > 0:
        sev = "info"
    else:
        sev = "ok"
    checks.append({"id": "text_events", "severity": sev})
    # 11 failsafe
    if fs_value is None:
        sev = "info"
    elif fs_value:
        sev = "warn"
    else:
        sev = "ok"
    checks.append({"id": "failsafe", "severity": sev})
    # 12 modes
    checks.append({"id": "modes", "severity": "info"})

    # ---------------- charts（全量 -> 采样） ----------------
    def reduce_chart(chart_full):
        """把 full chart 转成 golden 采样结构：{len,t_first,t_last,indices,series,null_series,labels}"""
        if chart_full is None:
            return None
        n = len(chart_full["t_s"])
        idx = pick_indices(n, max_points)
        out = {
            "len": len(idx),
            "t_first": chart_full["t_s"][0] if n else None,
            "t_last": chart_full["t_s"][-1] if n else None,
            "indices": idx,
            "series": {},
            "null_series": [],
            "labels": None,
        }
        for k, v in chart_full.items():
            if k == "t_s":
                continue
            if k == "labels":
                out["labels"] = v
                continue
            if k == "unit":
                out["unit"] = v
                continue
            if k == "ratios":
                for sk, sv in v.items():
                    if sv is None:
                        out["null_series"].append("ratios." + sk)
                    else:
                        out["series"]["ratios." + sk] = [sv[i] for i in idx]
                continue
            if k == "channels":
                if v is None:
                    out["null_series"].append(k)
                else:
                    out["series"][k] = [[ch[i] for i in idx] for ch in v]
                continue
            if v is None:
                out["null_series"].append(k)
            else:
                out["series"][k] = [v[i] for i in idx]
        return out

    # ---- attitude full ----
    att_full = None
    if att is not None and att_e is not None:
        n = len(att)
        m = max_points
        idx = pick_indices(n, m)
        roll = [None] * n
        pitch = [None] * n
        yaw = [None] * n
        for i in range(n):
            e = att_e[i]
            if e is not None:
                roll[i], pitch[i], yaw[i] = e
        full = {"t_s": [t / 1e6 for t in att.t], "roll_deg": roll, "pitch_deg": pitch, "yaw_deg": yaw}
        if att_sp is not None and sp_e is not None:
            r = []
            p = []
            y = []
            for i in idx:
                j = nearest_idx(att_sp.t, att.t[i])
                e = sp_e[j] if j is not None else None
                r.append(e[0] if e else None)
                p.append(e[1] if e else None)
                y.append(e[2] if e else None)
            # 对齐列只按采样点定义（reduce 需要全量索引）；直接构造采样结构
            att_full = {"t_s": [t / 1e6 for t in att.t], "roll_deg": roll, "pitch_deg": pitch, "yaw_deg": yaw}
            reduced = reduce_chart(att_full)
            reduced["series"]["roll_sp_deg"] = r
            reduced["series"]["pitch_sp_deg"] = p
            reduced["series"]["yaw_sp_deg"] = y
        else:
            att_full = full
            reduced = reduce_chart(att_full)
            reduced["null_series"] += ["roll_sp_deg", "pitch_sp_deg", "yaw_sp_deg"]
    else:
        reduced = None

    def att_reduced(att, att_sp):
        if att is None or att_e is None:
            return None
        n = len(att)
        idx = pick_indices(n, max_points)
        roll = [None] * n
        pitch = [None] * n
        yaw = [None] * n
        for i in range(n):
            e = att_e[i]
            if e is not None:
                roll[i], pitch[i], yaw[i] = e
        reduced = reduce_chart({"t_s": [t / 1e6 for t in att.t], "roll_deg": roll, "pitch_deg": pitch, "yaw_deg": yaw})
        if att_sp is not None and sp_e is not None:
            r = []
            p = []
            y = []
            for i in idx:
                j = nearest_idx(att_sp.t, att.t[i])
                e = sp_e[j] if j is not None else None
                r.append(e[0] if e else None)
                p.append(e[1] if e else None)
                y.append(e[2] if e else None)
            reduced["series"]["roll_sp_deg"] = r
            reduced["series"]["pitch_sp_deg"] = p
            reduced["series"]["yaw_sp_deg"] = y
        else:
            reduced["null_series"] += ["roll_sp_deg", "pitch_sp_deg", "yaw_sp_deg"]
        return reduced

    attitude_g = att_reduced(att, att_sp)

    # ---- altitude ----
    altitude_g = None
    if lp is not None:
        n = len(lp)
        idx = pick_indices(n, max_points)
        z = raw(lp, "z")
        vz = raw(lp, "vz")
        alt = [(-z[i]) if (z is not None and i < len(z) and ffinite(z[i])) else None for i in range(n)]
        vzm = [(-vz[i]) if (vz is not None and i < len(vz) and ffinite(vz[i])) else None for i in range(n)]
        reduced = reduce_chart({"t_s": [t / 1e6 for t in lp.t], "alt_m": alt, "vz_mps": vzm})
        if lp_sp is not None:
            zs = raw(lp_sp, "z_sp") if lp_sp.has("z_sp") else raw(lp_sp, "z")
            vzs = raw(lp_sp, "vz_sp") if lp_sp.has("vz_sp") else raw(lp_sp, "vz")
            if zs is not None:
                arr = []
                for i in idx:
                    j = nearest_idx(lp_sp.t, lp.t[i])
                    if j is not None and ffinite(zs[j]):
                        arr.append(-zs[j])
                    else:
                        arr.append(None)
                reduced["series"]["alt_sp_m"] = arr
            else:
                reduced["null_series"].append("alt_sp_m")
            if vzs is not None:
                arr = []
                for i in idx:
                    j = nearest_idx(lp_sp.t, lp.t[i])
                    if j is not None and ffinite(vzs[j]):
                        arr.append(-vzs[j])
                    else:
                        arr.append(None)
                reduced["series"]["vz_sp_mps"] = arr
            else:
                reduced["null_series"].append("vz_sp_mps")
        else:
            reduced["null_series"] += ["alt_sp_m", "vz_sp_mps"]
        altitude_g = reduced

    # ---- velocity ----
    velocity_g = None
    if lp is not None:
        n = len(lp)
        idx = pick_indices(n, max_points)
        vx = raw(lp, "vx")
        vy = raw(lp, "vy")
        vx_o = [(vx[i] if (vx is not None and i < len(vx) and ffinite(vx[i])) else None) for i in range(n)]
        vy_o = [(vy[i] if (vy is not None and i < len(vy) and ffinite(vy[i])) else None) for i in range(n)]
        sp = []
        for i in range(n):
            if vx_o[i] is not None and vy_o[i] is not None:
                s = math.hypot(vx_o[i], vy_o[i])
                sp.append(s if math.isfinite(s) else None)
            else:
                sp.append(None)
        reduced = reduce_chart({"t_s": [t / 1e6 for t in lp.t], "speed_mps": sp, "vx_mps": vx_o, "vy_mps": vy_o})
        if lp_sp is not None:
            sx = raw(lp_sp, "vx_sp") if lp_sp.has("vx_sp") else raw(lp_sp, "vx")
            sy = raw(lp_sp, "vy_sp") if lp_sp.has("vy_sp") else raw(lp_sp, "vy")
            if sx is not None and sy is not None:
                arr = []
                for i in idx:
                    j = nearest_idx(lp_sp.t, lp.t[i])
                    if j is not None and ffinite(sx[j]) and ffinite(sy[j]):
                        s = math.hypot(sx[j], sy[j])
                        arr.append(s if math.isfinite(s) else None)
                    else:
                        arr.append(None)
                reduced["series"]["speed_sp_mps"] = arr
            else:
                reduced["null_series"].append("speed_sp_mps")
        else:
            reduced["null_series"].append("speed_sp_mps")
        velocity_g = reduced

    # ---- battery ----
    battery_g = None
    if batt is not None:
        n = len(batt)
        v = raw(batt, "voltage_v")
        c = raw(batt, "current_a")
        dis = raw(batt, "discharged_mah")
        rem = raw(batt, "remaining")
        v_o = [(v[i] if (v is not None and i < len(v) and ffinite(v[i])) else None) for i in range(n)]
        c_o = [(c[i] if (c is not None and i < len(c) and ffinite(c[i])) else None) for i in range(n)]
        d_o = [(dis[i] if (dis is not None and i < len(dis) and ffinite(dis[i])) else None) for i in range(n)]
        p_o = []
        for i in range(n):
            if v_o[i] is not None and c_o[i] is not None:
                p = v_o[i] * c_o[i]
                p_o.append(p if math.isfinite(p) else None)
            else:
                p_o.append(None)
        full = {"t_s": [t / 1e6 for t in batt.t], "voltage_v": v_o, "current_a": c_o, "consumed_mah": d_o, "power_w": p_o}
        reduced = reduce_chart(full)
        if rem is not None:
            r = []
            for x in rem:
                if ffinite(x):
                    y = x * 100.0
                    r.append(y if math.isfinite(y) else None)
                else:
                    r.append(None)
            reduced["series"]["remaining_pct"] = [r[i] for i in pick_indices(n, max_points)]
        else:
            reduced["null_series"].append("remaining_pct")
        battery_g = reduced

    # ---- actuators ----
    actuators_g = None
    if actuator is not None and actuator["chans"]:
        n = actuator["sample_count"]
        idx = pick_indices(n, max_points)
        actuators_g = {
            "len": len(idx),
            "t_first": actuator["t"][0] / 1e6,
            "t_last": actuator["t"][-1] / 1e6,
            "indices": idx,
            "series": {"channels": [[ch[i] for i in idx] for ch in actuator["chans"]]},
            "null_series": [],
            "labels": actuator["labels"],
            "unit": actuator["unit"],
        }

    # ---- vibration chart ----
    vibration_g = None
    if sensor is not None:
        n = len(sensor)
        idx = pick_indices(n, max_points)
        cols = {}
        for name, f in [
            ("accel_x_mps2", "accelerometer_m_s2[0]"), ("accel_y_mps2", "accelerometer_m_s2[1]"), ("accel_z_mps2", "accelerometer_m_s2[2]"),
        ]:
            col = raw(sensor, f)
            cols[name] = [(col[i] if (col is not None and i < len(col) and ffinite(col[i])) else None) for i in range(n)]
        reduced = reduce_chart({"t_s": [t / 1e6 for t in sensor.t], **cols})
        gcols = {}
        okg = True
        for name, f in [("gyro_x_rads", "gyro_rad[0]"), ("gyro_y_rads", "gyro_rad[1]"), ("gyro_z_rads", "gyro_rad[2]")]:
            col = raw(sensor, f)
            if col is None:
                okg = False
                break
            gcols[name] = [(col[i] if (col is not None and i < len(col) and ffinite(col[i])) else None) for i in range(n)]
        if okg:
            for name in ("gyro_x_rads", "gyro_y_rads", "gyro_z_rads"):
                reduced["series"][name] = [gcols[name][i] for i in idx]
        else:
            reduced["null_series"] += ["gyro_x_rads", "gyro_y_rads", "gyro_z_rads"]
        vibration_g = reduced

    # ---- ekf chart ----
    ekf_g = None
    if est is not None:
        n = len(est)
        idx = pick_indices(n, max_points)
        ratios = {}
        any_ratio_col = False
        over_full = [0] * n
        for short, f in EKF_FIELDS:
            col = raw(est, f)
            if col is None:
                ratios[short] = None
                continue
            any_ratio_col = True
            for i in range(n):
                if ffinite(col[i]) and col[i] > 1.0:
                    over_full[i] = 1
            ratios[short] = [col[i] if ffinite(col[i]) else None for i in range(n)]
        ekf_g = {
            "len": len(idx),
            "t_first": est.t[0] / 1e6,
            "t_last": est.t[-1] / 1e6,
            "indices": idx,
            "series": {},
            "null_series": [],
            "labels": None,
        }
        for short, _f in EKF_FIELDS:
            if ratios[short] is None:
                ekf_g["null_series"].append("ratios." + short)
            else:
                ekf_g["series"]["ratios." + short] = [ratios[short][i] for i in idx]
        if any_ratio_col:
            ekf_g["series"]["over_one"] = [over_full[i] for i in idx]
        else:
            ekf_g["null_series"].append("over_one")

    # ---- gps chart ----
    gps_g = None
    if gps is not None:
        n = len(gps)
        idx = pick_indices(n, max_points)
        sats = raw(gps, "satellites_used")
        eph = raw(gps, "eph")
        ft = raw(gps, "fix_type")
        epv = raw(gps, "epv")
        s_o = [(sats[i] if (sats is not None and i < len(sats) and ffinite(sats[i])) else None) for i in range(n)]
        e_o = [(eph[i] if (eph is not None and i < len(eph) and ffinite(eph[i])) else None) for i in range(n)]
        f_o = [(ft[i] if (ft is not None and i < len(ft) and ffinite(ft[i])) else None) for i in range(n)]
        reduced = reduce_chart({"t_s": [t / 1e6 for t in gps.t], "sats": s_o, "eph_m": e_o, "fix_type": f_o})
        if epv is not None:
            reduced["series"]["epv_m"] = [(epv[i] if ffinite(epv[i]) else None) for i in idx]
        else:
            reduced["null_series"].append("epv_m")
        gps_g = reduced

    # ---- rc chart ----
    rc_g = None
    if rc is not None:
        n = len(rc)
        idx = pick_indices(n, max_points)
        cc = raw(rc, "channel_count")
        m = fmax(cc) if cc is not None else None
        if m is not None:
            ccv = int(math.floor(max(0.0, m) + 0.5))
        else:
            ccv = rc_value_count
        vfields = indexed_fields(rc, "values[")
        nch = min(ccv, 8, len(vfields))
        chans = []
        for _, fname in vfields[:nch]:
            col = raw(rc, fname)
            chans.append([(col[i] if (col is not None and i < len(col) and ffinite(col[i])) else None) for i in range(n)])
        rssi = raw(rc, "rssi")
        rc_g = {
            "len": n,
            "t_first": rc.t[0] / 1e6,
            "t_last": rc.t[-1] / 1e6,
            "indices": idx,
            "series": {"channels": [[ch[i] for i in idx] for ch in chans]},
            "null_series": [],
            "labels": ["CH%d" % i for i in range(1, nch + 1)],
        }
        if rssi is not None:
            rc_g["series"]["rssi"] = [(rssi[i] if ffinite(rssi[i]) else None) for i in idx]
        else:
            rc_g["null_series"].append("rssi")
    elif manual is not None:
        n = len(manual)
        idx = pick_indices(n, max_points)
        chans = []
        for f in ("roll", "pitch", "yaw", "throttle"):
            col = raw(manual, f)
            chans.append([(col[i] if (col is not None and i < len(col) and ffinite(col[i])) else None) for i in range(n)])
        rc_g = {
            "len": n,
            "t_first": manual.t[0] / 1e6,
            "t_last": manual.t[-1] / 1e6,
            "indices": idx,
            "series": {"channels": [[ch[i] for i in idx] for ch in chans]},
            "null_series": ["rssi"],
            "labels": ["Roll", "Pitch", "Yaw", "Throttle"],
        }

    # ---- cpu chart ----
    cpu_g = None
    if cpu is not None:
        n = len(cpu)
        idx = pick_indices(n, max_points)
        load = raw(cpu, "load")
        ram = raw(cpu, "ram_usage")
        l_o = []
        r_o = []
        for i in range(n):
            if load is not None and i < len(load) and ffinite(load[i]):
                y = load[i] * 100.0
                l_o.append(y if math.isfinite(y) else None)
            else:
                l_o.append(None)
            if ram is not None and i < len(ram) and ffinite(ram[i]):
                y = ram[i] * 100.0
                r_o.append(y if math.isfinite(y) else None)
            else:
                r_o.append(None)
        cpu_g = reduce_chart({"t_s": [t / 1e6 for t in cpu.t], "load_pct": l_o, "ram_pct": r_o})

    charts_g = {
        "attitude": attitude_g,
        "altitude": altitude_g,
        "velocity": velocity_g,
        "battery": battery_g,
        "actuators": actuators_g,
        "vibration": vibration_g,
        "ekf": ekf_g,
        "gps": gps_g,
        "rc": rc_g,
        "cpu": cpu_g,
    }

    info_keys = {}
    mid = u.msg_info_dict
    for k in ("sys_name", "ver_hw", "ver_sw"):
        val = mid.get(k)
        if isinstance(val, list):
            val = val[-1] if val else ""
        info_keys[k] = str(val) if val is not None else None

    expected = {
        "log": {
            "kind": "ulog",
            "start_s": ls / 1e6,
            "end_s": le / 1e6,
            "duration_s": (le - ls) / 1e6,
            "info": info_keys,
            "topics": len(by_name),
            "param_count": len(u.initial_parameters),
        },
        "window": {
            "start_s": win["start_s"],
            "end_s": win["end_s"],
            "duration_s": win["duration_s"],
            "whole": win["whole"],
            "requested_start_s": win["requested_start_s"],
            "requested_end_s": win["requested_end_s"],
            "clipped": win["clipped"],
        },
        "summary": summary,
        "modes": modes,
        "checks": checks,
        "events": {"text": events_text, "summary": events_summary},
        "charts": charts_g,
    }
    return expected


def main():
    with open(os.path.join(LOGS, "sample.ulg"), "rb"):
        pass
    logs_meta = {}
    ulogs = {}
    for meta in FIXTURE_LOGS:
        path = os.path.join(LOGS, meta["file"])
        with open(path, "rb") as f:
            data = f.read()
        sha = hashlib.sha256(data).hexdigest()
        u = ULog(path)
        ulogs[meta["file"]] = u
        all_ts = []
        for dl in u.data_list:
            all_ts.extend(int(x) for x in dl.data["timestamp"] if int(x) > 0)
        logs_meta[meta["file"]] = {
            "sha256": sha,
            "size": len(data),
            "source": meta["source"],
            "description": meta["description"],
            "pyulog_start_timestamp_s": int(u.start_timestamp) / 1e6,
            "time_range_start_s": min(all_ts) / 1e6,
            "time_range_end_s": max(all_ts) / 1e6,
            "unique_topics": len(set(dl.name for dl in u.data_list)),
            "instances": len(u.data_list),
            "logged_messages": len(u.logged_messages),
            "dropouts": len(u.dropouts),
        }

    out_cases = []
    full_debug = {}
    for case in CASES:
        u = ulogs[case["log"]]
        max_points = case["params"].get("max_points", DEFAULT_MAX_POINTS)
        if max_points is None:
            max_points = DEFAULT_MAX_POINTS
        max_points = max(MIN_MAX_POINTS, min(MAX_MAX_POINTS, int(round(max_points))))
        nf_box = [False]
        expected = compute_case(u, logs_meta[case["log"]], case, max_points, nf_box)
        out_cases.append({
            "name": case["name"],
            "log": case["log"],
            "params": case["params"],
            "max_points": max_points,
            "expected": expected,
        })
        full_debug[case["name"]] = expected

    golden = {
        "schema": 1,
        "kind": "px4_review_golden",
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "reference": {
            "library": "pyulog",
            "library_version": PYULOG_VERSION,
            "script": "reference.py（与仓库 .tmp/px4_reference.py 相同）",
            "method": "独立 pyulog 解析 + 按 spec/lead 口径重算；Rust 实现不复制 pyulog 输出。",
            "tolerances": {"abs": 1e-6, "rel": 1e-9},
            "notes": [
                "golden 的 log.start_s/end_s 用全部 data_list timestamp>0 的 min/max（= logparse time_range_us()/1e6）；不等同于 ULog 文件头 start_timestamp（见 logs[*].pyulog_start_timestamp_s）。",
                "log.records / log.parse 由 Rust 侧按 logparse 统计断言（pyulog 无法给出同一计数）；fixtures 均为干净日志（parse 五项全 0）。",
                "checks 的 severity 按同一阈值独立计算；message/detail 文本由 Rust 侧生成，golden 只断言 id/顺序/severity 与关键数值 token。",
                "events.text 计入 pyulog dropouts（warn，文本 'dropout <ms> ms'，与 logparse 一致）；sample.ulg 有 4 个 dropout。",
                "modes 按 lead 确认分源分表：commander_state.main_state 用 commander 表；vehicle_status.nav_state 按 nav_state_timestamp 判新/旧表。",
                "actuator_motors 只统计有任意有限 |v|>0.001 的通道（log40/log11 = 4）；NaN 通道/样本被过滤。",
                "voltage_cell_v 字段存在但全 0 时 cells=0、min_cell_voltage_v=null；battery 检查回退 min_voltage_v/估计串数(round(max_v/4.2), clamp 1..14)。",
                "failsafe_triggered：优先 vehicle_status.failsafe(+failsafe_and_user_took_over)；仅缺失时回退 failsafe_flags 并排除 mode_req_* 及常真位。",
                "抽稀：n>max_points 时 idx_i=i*(n-1)/(max_points-1)（整数 floor，保留首末）；设定值按最近邻 ≤0.25s 对齐（等距取较早）。",
            ],
        },
        "logs": logs_meta,
        "cases": out_cases,
    }
    os.makedirs(FIX, exist_ok=True)
    with open(os.path.join(FIX, "golden.json"), "w", encoding="utf-8") as f:
        json.dump(golden, f, ensure_ascii=False, indent=1)
    tmpdir = os.path.join(ROOT, ".tmp")
    if os.path.isdir(tmpdir):
        with open(os.path.join(tmpdir, "px4-ref-full.json"), "w", encoding="utf-8") as f:
            json.dump(full_debug, f, ensure_ascii=False)
    print("wrote", os.path.join(FIX, "golden.json"), "cases", len(out_cases))
    for c in out_cases:
        e = c["expected"]
        print(c["name"], "log", e["log"]["start_s"], e["log"]["end_s"], "topics", e["log"]["topics"],
              "modes", [m["name"] for m in e["modes"]], "checks", [x["severity"] for x in e["checks"]])


if __name__ == "__main__":
    main()

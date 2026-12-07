"""Forecaster features: Python mirror of target/include/qs_features.h + target/dsp/{features,onsite,stalta}.c.

Every float operation of the C code is replayed in float32 (numpy scalars, same operation order) so the
two agree to ~1e-6; test_c_parity enforces 1e-4. Features, for t = 1, 2, 3 s after the trigger:
log10(Pd cm), log10(Pv cm/s), log10(Pa cm/s^2), tau_c s, log10(CAV cm/s)  -> 15 floats, t-major.
"""
import math

import numpy as np

f32 = np.float32
RATE_HZ = 100
N_FEAT = 15
FEATURE_NAMES = [f"{n}_t{t}" for t in (1, 2, 3) for n in ("log10_pd", "log10_pv", "log10_pa", "tau_c", "log10_cav")]
IDX = {n: [FEATURE_NAMES.index(f"{n}_t{t}") for t in (1, 2, 3)]
       for n in ("log10_pd", "log10_pv", "log10_pa", "tau_c", "log10_cav")}
FLOOR = 1e-9
STA_S, LTA_S, TRIG_RATIO = 0.2, 10.0, 5.0
ONSITE_HP_HZ, STALTA_HP_HZ = 0.075, 0.1
WARMUP_S, WINDOW_S = 20.0, 3.0
TWO_PI_F = f32(6.2831853)


def _lg(x):
    x = float(x)
    return float(f32(math.log10(x if x > FLOOR else FLOOR)))


def features_at(z, trig_idx=None, rate_hz=RATE_HZ):
    """z: vertical acceleration (m/s^2), float32-castable, from the start of the record.
    trig_idx None: detect with STA/LTA (first ratio > 5.0 accepted after the 20 s warm-up gate), else force
    the trigger at that sample (still subject to the warm-up gate). Returns (trigger_index, float32[15]) or
    None (no trigger / window not complete / trigger too early)."""
    z = np.asarray(z, dtype=np.float32)
    rate = f32(rate_hz)
    dt = f32(1.0) / rate
    # --- stalta init
    rc = f32(1.0) / (TWO_PI_F * f32(STALTA_HP_HZ))
    s_hp_a = rc / (rc + dt)
    a_sta = f32(1.0) / (f32(STA_S) * rate)
    a_lta = f32(1.0) / (f32(LTA_S) * rate)
    s_warm = int(f32(LTA_S) * rate)
    sta = lta = f32(0.0)
    s_hx = s_hy = f32(0.0)
    s_started, s_n = False, 0
    # --- onsite init
    rc = f32(1.0) / (TWO_PI_F * f32(ONSITE_HP_HZ))
    hp_a = rc / (rc + dt)
    half_dt = f32(0.5) * dt
    n_win = int(WINDOW_S * float(rate) + 0.5)
    warm_n = int(WARMUP_S * float(rate) + 0.5)
    per_s = int(float(rate) + 0.5)
    hx = [f32(0.0)] * 3
    hy = [f32(0.0)] * 3
    prev_a = prev_v = v_int = u_int = f32(0.0)
    seen = 0
    # window state
    open_, n = False, 0
    sum_u2 = sum_v2 = 0.0
    pd_m = pa = pv = f32(0.0)
    cav = 0.0
    out = np.zeros(N_FEAT, dtype=np.float32)
    triggered, trig = False, -1
    for i in range(len(z)):
        x = z[i]
        # stalta
        if not s_started:
            s_hx, s_hy, s_started = x, f32(0.0), True
        y = s_hp_a * (s_hy + x - s_hx)
        s_hx, s_hy = x, y
        a_ = np.abs(y)
        sta = sta + a_sta * (a_ - sta)
        lta = lta + a_lta * (a_ - lta)
        if s_n < s_warm:
            s_n += 1
            ratio = f32(0.0)
        else:
            ratio = sta / lta if lta > f32(1e-30) else f32(0.0)
        # onsite chain
        a = hp_a * (hy[0] + x - hx[0]); hx[0], hy[0] = x, a
        v_int = v_int + half_dt * (a + prev_a); prev_a = a
        v = hp_a * (hy[1] + v_int - hx[1]); hx[1], hy[1] = v_int, v
        u_int = u_int + half_dt * (v + prev_v); prev_v = v
        u = hp_a * (hy[2] + u_int - hx[2]); hx[2], hy[2] = u_int, u
        if seen < warm_n:
            seen += 1
        win_sample = False
        if open_ and n < n_win:
            n += 1
            win_sample = True
            fu, fv = float(u), float(v)
            sum_u2 += fu * fu
            sum_v2 += fv * fv
            if np.abs(u) > pd_m:
                pd_m = np.abs(u)
        # features (qs_feat_push)
        if win_sample:
            fa = np.abs(a)
            cav += float(fa) * float(dt)
            if fa > pa:
                pa = fa
            fv_ = np.abs(v)
            if fv_ > pv:
                pv = fv_
            if n % per_s == 0 and n // per_s <= 3:
                k = (n // per_s - 1) * 5
                out[k] = _lg(float(pd_m) * 100.0)
                out[k + 1] = _lg(float(pv) * 100.0)
                out[k + 2] = _lg(float(pa) * 100.0)
                out[k + 3] = f32(6.283185307179586 * math.sqrt(sum_u2 / sum_v2)) if sum_v2 > 1e-30 else f32(0.0)
                out[k + 4] = _lg(cav * 100.0)
            if n >= n_win:
                return trig, out
        if triggered:
            continue
        if (i == trig_idx) if trig_idx is not None and trig_idx >= 0 else (ratio > f32(TRIG_RATIO)):
            if seen >= warm_n:                      # qs_onsite_trigger gate
                open_, n = True, 0
                sum_u2 = sum_v2 = 0.0
                pd_m = pa = pv = f32(0.0)
                cav = 0.0
                triggered, trig = True, i
    return None

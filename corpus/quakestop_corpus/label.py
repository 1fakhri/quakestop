"""Intensity labelling: Worden et al. (2012) PGA -> MMI, BART MMI 4.0 stop rule."""
import math

import numpy as np

STOP_MMI = 4.0


def worden_mmi(pga_cm_s2):
    lp = math.log10(pga_cm_s2)
    return 1.78 + 1.55 * lp if lp <= 1.57 else -1.60 + 3.70 * lp


def pga_for_mmi(mmi):
    """Inverse of worden_mmi, in cm/s^2."""
    lp = (mmi - 1.78) / 1.55
    if lp > 1.57:
        lp = (mmi + 1.60) / 3.70
    return 10 ** lp


def label_record(zne_ms2, rate_hz=100):
    """Label from the site station's horizontal PGA. Input (3, n) in m/s^2, rows Z,N,E."""
    horiz = np.abs(np.nan_to_num(np.asarray(zne_ms2, dtype=float)[1:3])) * 100.0  # cm/s^2
    pga = float(horiz.max()) if horiz.size else 0.0
    mmi = worden_mmi(pga) if pga > 0 else 0.0
    thr = pga_for_mmi(STOP_MMI)
    hit = np.flatnonzero(horiz.max(axis=0) >= thr)
    stop = len(hit) > 0
    return {"pga_cm_s2": pga, "site_mmi": mmi, "expected": "stop" if stop else "no_stop",
            "t_strong_s": float(hit[0]) / rate_hz if stop else None}

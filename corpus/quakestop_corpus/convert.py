"""Signal conversion and the .qsr replay format.

.qsr layout (little endian, no padding), header 38 bytes:
  magic "QSR1" (4s) | net (8s, NUL padded) | sta (8s) | rate_hz u16 = 100 |
  n_samples u32 | t0_ns u64 (UTC epoch ns of sample 0) | link_delay_ms u32
followed by n_samples * 3 float32, interleaved Z,N,E (m/s^2).
NaN samples mark an injected data gap (glitch class only).
"""
import struct
from fractions import Fraction
from pathlib import Path

import numpy as np
from scipy import signal

RATE_HZ = 100
QSR_MAGIC = b"QSR1"
_HDR = struct.Struct("<4s8s8sHIQI")
QSR_HEADER_SIZE = _HDR.size


def velocity_to_acceleration_100hz(v, fs):
    """Differentiate a velocity series and resample to exactly 100 Hz."""
    a = np.gradient(np.asarray(v, dtype=float), 1.0 / fs)
    return resample_to_100(a, fs)


def resample_to_100(x, fs):
    """Resample to 100 Hz with a polyphase anti-alias/anti-image filter."""
    x = np.asarray(x, dtype=float)
    if abs(fs - RATE_HZ) < 1e-6:
        return x.copy()
    frac = Fraction(RATE_HZ / fs).limit_denominator(1000)
    return signal.resample_poly(x, frac.numerator, frac.denominator, padtype="line")


def regrid(y, t_start_s, t0_s, n):
    """Linearly interpolate a 100 Hz series starting at t_start_s onto the grid t0_s + j/100."""
    y = np.asarray(y, dtype=float)
    t_end = t_start_s + (len(y) - 1) / RATE_HZ
    grid = t0_s + np.arange(n) / RATE_HZ
    if grid[0] < t_start_s - 0.5 / RATE_HZ or grid[-1] > t_end + 0.5 / RATE_HZ:
        raise ValueError("trace does not cover the requested window")
    return np.interp(grid, t_start_s + np.arange(len(y)) / RATE_HZ, y)


def write_qsr(path, net, sta, zne, t0_ns, link_delay_ms=0):
    zne = np.asarray(zne, dtype="<f4")
    if zne.ndim != 2 or zne.shape[0] != 3:
        raise ValueError("zne must have shape (3, n)")
    hdr = _HDR.pack(QSR_MAGIC, net.encode(), sta.encode(), RATE_HZ, zne.shape[1], int(t0_ns), int(link_delay_ms))
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    with open(path, "wb") as f:
        f.write(hdr)
        f.write(np.ascontiguousarray(zne.T).tobytes())


def read_qsr(path):
    raw = Path(path).read_bytes()
    magic, net, sta, rate, n, t0, delay = _HDR.unpack_from(raw)
    if magic != QSR_MAGIC:
        raise ValueError("bad magic")
    data = np.frombuffer(raw, dtype="<f4", offset=QSR_HEADER_SIZE, count=3 * n).reshape(n, 3).T
    return {"net": net.rstrip(b"\0").decode(), "sta": sta.rstrip(b"\0").decode(), "rate_hz": rate,
            "n_samples": n, "t0_ns": t0, "link_delay_ms": delay, "zne": data}

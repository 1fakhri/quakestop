import numpy as np

from quakestop_corpus import convert, manifest


def test_velocity_to_acceleration_100hz():
    fs = 200.0
    t = np.arange(0, 20, 1 / fs)
    v = 1.0 * np.sin(2 * np.pi * 1.0 * t)  # 1 cm/s amplitude, 1 Hz
    a = manifest.to_acc_100hz(v, fs, "HH")  # production path for velocity (broadband) channels
    assert len(a) == 2000  # 20 s at exactly 100 Hz
    amp = np.max(np.abs(a[300:-300]))  # skip filter edges
    assert abs(amp - 2 * np.pi) / (2 * np.pi) < 0.01


def test_resample_upsamples_to_100hz():
    fs = 20.0
    t = np.arange(0, 10, 1 / fs)
    y = convert.resample_to_100(np.sin(2 * np.pi * 1.0 * t), fs)
    assert len(y) == 1000
    assert abs(np.max(np.abs(y[100:-100])) - 1.0) < 0.02


def test_qsr_roundtrip(tmp_path):
    zne = np.random.default_rng(0).normal(size=(3, 500)).astype(np.float32)
    p = tmp_path / "BK.BKS.qsr"
    convert.write_qsr(p, "BK", "BKS", zne, t0_ns=1_700_000_000_000_000_000, link_delay_ms=7)
    assert p.stat().st_size == convert.QSR_HEADER_SIZE + 3 * 500 * 4
    r = convert.read_qsr(p)
    assert (r["net"], r["sta"], r["rate_hz"], r["n_samples"], r["link_delay_ms"]) == ("BK", "BKS", 100, 500, 7)
    assert r["t0_ns"] == 1_700_000_000_000_000_000
    assert np.array_equal(r["zne"], zne)
    assert p.read_bytes()[:4] == b"QSR1"


def test_regrid_aligns_to_common_grid():
    y = np.arange(0, 1000, dtype=float)  # value == sample index, starts at t=100.003 s
    out = convert.regrid(y, 100.003, 100.0 + 1.0, 500)
    # grid sample j is at 101.0 + j/100 -> index (101.0 - 100.003)*100 + j
    assert np.allclose(out, 99.7 + np.arange(500))


def test_accelerometer_band_is_resampled_not_differentiated():
    fs = 200.0
    t = np.arange(0, 10, 1 / fs)
    a = manifest.to_acc_100hz(np.sin(2 * np.pi * t), fs, "HN")
    assert len(a) == 1000 and abs(np.max(np.abs(a[100:-100])) - 1.0) < 0.02

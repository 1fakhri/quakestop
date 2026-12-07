import numpy as np

import features as F

RATE = 100


def _pulse(pre_s=30, win_s=3.5):
    """Task 2's synthetic pulse: 1 Hz sinusoidal displacement, 1 cm amplitude (a = -(2 pi)^2 d, m/s^2),
    pre-rolled 30 s (past the 20 s filter warm-up) before the trigger at sample index pre_s*100 - 1."""
    w, A = 2 * np.pi, 0.01
    k = np.arange(-pre_s * RATE, int(win_s * RATE))
    return (-w * w * A * np.sin(w * k / RATE)).astype(np.float32), pre_s * RATE - 1


def test_known_pulse():
    z, trig = _pulse()
    res = F.features_at(z, trig_idx=trig)
    assert res is not None
    f = res[1]
    tau = f[F.IDX["tau_c"][2]]
    assert abs(tau - 1.0) <= 0.1, tau
    pd_cm = 10 ** f[F.IDX["log10_pd"][2]]
    assert abs(pd_cm - 1.0) <= 0.1, pd_cm


def test_trigger_ignored_before_warmup():
    z, _ = _pulse()
    assert F.features_at(z, trig_idx=1000) is None   # 10 s: filters not warm


def _fixture_record():
    """Deterministic synthetic 'quake': 40 s of noise, then a decaying chirp burst from sample 4000."""
    rng = np.random.default_rng(7)
    n = 4000 + 1000
    z = 2e-3 * rng.standard_normal(n)
    t = np.arange(1000) / RATE
    z[4000:] += 1.5 * np.exp(-t / 2.0) * np.sin(2 * np.pi * (1.0 + 1.5 * t) * t) * (1 - np.exp(-t / 0.05))
    z += 0.02            # DC offset the filters must reject
    return z.astype(np.float32)


def test_c_parity(c_helper, tmp_path):
    z = _fixture_record()
    p = tmp_path / "fixture.f32"
    z.tofile(p)
    # trigger detected by STA/LTA in both implementations
    ctrig, cf = c_helper.features(p)
    res = F.features_at(z)
    assert res is not None
    ptrig, pf = res
    assert ctrig == ptrig and 4000 <= ptrig < 4100
    np.testing.assert_allclose(pf, cf, atol=1e-4, rtol=0)
    # forced trigger index
    ctrig, cf = c_helper.features(p, 4200)
    ptrig, pf = F.features_at(z, trig_idx=4200)
    assert ctrig == ptrig == 4200
    np.testing.assert_allclose(pf, cf, atol=1e-4, rtol=0)


def test_c_parity_real_qsr_records(c_helper):
    """Real corpus records (validation set, .qsr read by the C helper itself) when the corpus has been built."""
    from pathlib import Path
    import pytest
    from quakestop_corpus.convert import read_qsr
    root = Path(__file__).resolve().parents[2] / "corpus" / "out"
    files = sorted(root.glob("hero-napa-72282711/*.qsr")) + sorted(root.glob("hero-ridgecrest-38457511/*.qsr"))[:2]
    if not files:
        pytest.skip("corpus/out not built (qs-corpus build --set sets/validation.json)")
    checked = 0
    for p in files:
        res = F.features_at(read_qsr(p)["zne"][0])
        if res is None:
            continue
        ctrig, cf = c_helper.features(p)
        assert ctrig == res[0]
        np.testing.assert_allclose(res[1], cf, atol=1e-4, rtol=0)
        checked += 1
    assert checked >= 1

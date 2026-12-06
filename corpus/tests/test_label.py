import numpy as np

from quakestop_corpus import label


def test_worden_mmi():
    assert abs(label.worden_mmi(27.1) - 4.00) < 0.02
    assert abs(label.worden_mmi(100.0) - 5.80) < 0.02


def test_mmi4_threshold_is_computed_not_hardcoded():
    thr = label.pga_for_mmi(4.0)  # cm/s^2
    assert abs(thr - 27.1) < 0.1
    assert abs(label.worden_mmi(thr) - 4.0) < 1e-9


def test_expected_and_strong_onset():
    rate = 100
    acc = np.zeros((3, 3000))
    acc[1, 1234:] = 0.30  # 30 cm/s^2 in m/s^2 on N from t = 12.34 s
    r = label.label_record(acc, rate)
    assert r["expected"] == "stop"
    assert abs(r["t_strong_s"] - 12.34) < 1e-9
    assert r["site_mmi"] >= 4.0


def test_no_stop_below_threshold():
    acc = np.zeros((3, 1000))
    acc[2, 500] = 0.10  # 10 cm/s^2
    r = label.label_record(acc, 100)
    assert r["expected"] == "no_stop"
    assert r["t_strong_s"] is None
    assert r["site_mmi"] < 4.0

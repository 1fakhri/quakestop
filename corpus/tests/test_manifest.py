import numpy as np
import pytest

from quakestop_corpus.manifest import NoData, _inject_fault, build_event


def _acc():
    return np.random.default_rng(1).normal(size=(3, 1500))


def test_spike_gap_flatline_shapes():
    base = _acc()
    sp = _inject_fault(base, {"kind": "spike", "t_start_s": 3.0, "duration_s": 0.03, "amplitude_ms2": 50.0})
    assert np.all(sp[:, 300:303] == 50.0) and np.array_equal(sp[:, :300], base[:, :300]) and sp.shape == base.shape
    gp = _inject_fault(base, {"kind": "gap", "t_start_s": 2.0, "duration_s": 2.0})
    assert np.isnan(gp[:, 200:400]).all() and not np.isnan(gp[:, :200]).any() and not np.isnan(gp[:, 400:]).any()
    fl = _inject_fault(base, {"kind": "flatline", "t_start_s": 5.0, "duration_s": 5.0})
    assert np.all(fl[:, 500:1000] == base[:, 499:500]) and np.array_equal(fl[:, 1000:], base[:, 1000:])
    assert not np.array_equal(base, sp)  # input untouched (copy)


def test_fault_never_silently_skipped():
    with pytest.raises(ValueError):
        _inject_fault(_acc(), {"kind": "gap", "t_start_s": 14.0, "duration_s": 5.0})  # past end
    with pytest.raises(ValueError):
        _inject_fault(_acc(), {"kind": "bogus", "t_start_s": 1.0, "duration_s": 1.0})
    with pytest.raises(ValueError):
        _inject_fault(_acc(), {"kind": "spike", "t_start_s": 1.0, "duration_s": 0.0, "amplitude_ms2": 1})


def test_fault_station_index_out_of_range_is_an_error(monkeypatch, tmp_path):
    from quakestop_corpus import manifest
    sts = [{"acc": _acc(), "net": "BK", "sta": "A", "dist_km": 1.0, "site_dist_km": 1.0, "band": "HN",
            "loc": "", "source_url": "u"}]
    monkeypatch.setattr(manifest, "process_event", lambda e, f, **kw: (__import__("obspy").UTCDateTime(0), 1500, sts))
    entry = {"event_id": "g", "class": "glitch", "site": {}, "data_centre": "NCEDC",
             "fault": {"kind": "gap", "t_start_s": 1, "duration_s": 1, "station_index": 2}}
    with pytest.raises(NoData):
        build_event(entry, None, tmp_path, "2026-01-01")

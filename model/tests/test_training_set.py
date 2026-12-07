import json
from pathlib import Path

from quakestop_corpus.select_train import _reference_events, conflict, same_event, windows_overlap

SETS = Path(__file__).resolve().parents[2] / "corpus" / "sets"


def _ev(t, lat=35.0, lon=-117.0, i="x"):
    return {"event_id": i, "origin_time": t, "lat": lat, "lon": lon}


def test_same_event_and_overlap_rules():
    a = _ev("2019-07-06T03:19:53.040Z", 35.7695, -117.5993)
    assert same_event(a, _ev("2019-07-06T03:19:53.100Z", 35.77, -117.60))
    assert not same_event(a, _ev("2019-07-06T03:20:53.000Z", 35.77, -117.60))
    assert windows_overlap(a, _ev("2019-07-06T03:20:35.000Z", 36.0068, -117.6))   # 42 s later: inside the window
    assert not windows_overlap(a, _ev("2019-07-06T04:20:35.000Z", 36.0068, -117.6))
    assert not windows_overlap(a, _ev("2019-07-06T03:20:35.000Z", 45.0, -100.0))  # other region


def test_train_events_disjoint_from_validation_and_hero_and_unique():
    train = json.loads((SETS / "train.json").read_text())["events"]
    ref, kept = _reference_events(SETS), []
    for e in train:
        assert conflict(e, kept, ref) is None, e["event_id"]
        kept.append(e)
    assert len(train) >= 100

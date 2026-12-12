from quakestop_corpus.dedupe import dedupe_events, duplicate_pairs, is_duplicate


def _ev(cid, t="2010-06-15T04:26:58.000Z", lat=33.0, lon=-116.0, mag=5.7, **kw):
    return {"event_id": f"strong-scedc-{cid}", "catalog_id": cid, "origin_time": t, "lat": lat, "lon": lon,
            "mag": mag, **kw}


def test_near_identical_rows_are_duplicates():
    a, b = _ev("14745580"), _ev("10159042", t="2010-06-15T04:26:58.160Z", lat=33.001, mag=5.65)
    assert is_duplicate(a, b) and is_duplicate(b, a)


def test_each_threshold_separates():
    base = _ev("1")
    assert not is_duplicate(base, _ev("2", t="2010-06-15T04:27:00.500Z"))   # 2.5 s apart
    assert not is_duplicate(base, _ev("2", lat=33.12))                       # ~13 km
    assert not is_duplicate(base, _ev("2", mag=6.1))                         # 0.4 mag
    assert is_duplicate(base, _ev("2", t="2010-06-15T04:27:00.000Z", lat=33.08, mag=5.99))  # inside all three


def test_rows_without_origin_never_duplicate():
    g = {"event_id": "glitch-spike-01", "origin_time": None, "lat": None, "lon": None, "mag": None}
    assert not is_duplicate(g, dict(g))


def test_dedupe_keeps_earlier_id_and_reports_pairs():
    a, b, c = _ev("14745580"), _ev("10159042", t="2010-06-15T04:26:58.160Z"), _ev("3", t="2012-01-01T00:00:00.000Z")
    kept, removed = dedupe_events([a, b, c])
    assert [e["catalog_id"] for e in kept] == ["10159042", "3"]
    assert [(k["catalog_id"], r["catalog_id"]) for k, r in removed] == [("10159042", "14745580")]


def test_preferred_id_wins_when_visible():
    a = _ev("14745580", preferred_id="14745580")
    b = _ev("10159042", t="2010-06-15T04:26:58.160Z")
    kept, removed = dedupe_events([b, a])
    assert [e["catalog_id"] for e in kept] == ["14745580"]


def test_duplicate_pairs_across_sets():
    sets = {"validation": [_ev("10159042")], "train": [_ev("14745580", t="2010-06-15T04:26:58.160Z")]}
    pairs = duplicate_pairs(sets)
    assert pairs == [(("validation", "strong-scedc-10159042"), ("train", "strong-scedc-14745580"))]  # train loses

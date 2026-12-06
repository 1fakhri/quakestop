import pytest

from quakestop_corpus.fetch import BadResponse, Fetcher, _valid_mseed, _valid_quakeml


def test_help_page_is_not_quakeml(tmp_path):
    p = tmp_path / "x.xml"
    p.write_text("pg-qml.pl version 1.0\nusage: ...")
    with pytest.raises(BadResponse):
        _valid_quakeml(str(p))
    with pytest.raises(BadResponse):
        _valid_mseed(str(p))


def test_bad_body_never_cached_and_is_empty(tmp_path):
    f = Fetcher(tmp_path, delay=0)
    p = f._cached("k", "xml", lambda fn: open(fn, "w").write("usage page"), _valid_quakeml)
    assert p is None and not list(tmp_path.glob("*.xml"))
    assert f._cached("k", "xml", lambda fn: 1 / 0, _valid_quakeml) is None  # remembered, no refetch

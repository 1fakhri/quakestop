"""event.conf: the per-event key=value file statusd reads at replay start (target/statusd/state.h)."""
import json

from quakestop_corpus.event_conf import event_conf_text, write_event_confs

EV = {"event_id": "hero-ridgecrest-38457511", "origin_time": "2019-07-06T03:19:53.040Z", "mag": 7.1,
      "site": {"name": "Ridgecrest", "lat": 35.6, "lon": -117.7},
      "stations": [{"net": "CI", "sta": "SRT", "file": "hero-ridgecrest-38457511/CI.SRT.qsr"},
                   {"net": "CI", "sta": "LRL"}],
      "expected": "stop", "t_strong_ns": 39500000000, "class": "local_stop",
      "t0_ns": 1562383163040000000, "site_mode": "fixed"}


def parse(text):
    out = {}
    for line in text.splitlines():
        if line and not line.startswith("#"):
            k, v = line.split("=", 1)
            assert k not in out
            out[k] = v
    return out


def test_fields_relative_to_t0():
    c = parse(event_conf_text(EV, link_delay_ms=120))
    assert c == {"origin_ns": "30000000000", "t_strong_ns": "39500000000", "site_station": "CI.SRT",
                 "label": "stop", "mag": "7.1", "name": "Ridgecrest", "site_mode": "fixed", "link_delay_ms": "120"}


def test_none_values_and_sanitised_name():
    ev = dict(EV, t_strong_ns=None, mag=None, origin_time=None, expected="no_stop",
              site={"name": 'Bad, "name"\\ with\ttab and a very long tail that goes on and on and on'})
    c = parse(event_conf_text(ev))
    assert c["t_strong_ns"] == "none" and c["mag"] == "none" and c["origin_ns"] == "none"
    assert c["label"] == "no_stop" and c["link_delay_ms"] == "0"
    assert len(c["name"]) <= 47 and not any(ch in c["name"] for ch in ',"\\\t')


def test_origin_before_window_is_none():
    ev = dict(EV, origin_time="2019-07-06T03:00:00Z", **{"class": "teleseism"})
    assert parse(event_conf_text(ev))["origin_ns"] == "none"


def test_bad_site_mode_or_station_is_left_out():
    ev = dict(EV, site_mode="Fixed-1", stations=[{"net": "ci", "sta": "srt"}])
    c = parse(event_conf_text(ev))
    assert "site_mode" not in c and "site_station" not in c


def test_write_event_confs_from_manifest_and_set(tmp_path):
    (tmp_path / EV["event_id"]).mkdir()
    (tmp_path / "manifest.json").write_text(json.dumps({"events": [EV, dict(EV, event_id="gone")]}))
    set_path = tmp_path / "set.json"
    set_path.write_text(json.dumps({"events": [{"event_id": EV["event_id"], "link_delay_ms": 250}]}))
    n = write_event_confs(tmp_path, set_path)
    assert n == 1                                    # events without a directory are skipped
    c = parse((tmp_path / EV["event_id"] / "event.conf").read_text())
    assert c["link_delay_ms"] == "250" and c["origin_ns"] == "30000000000"

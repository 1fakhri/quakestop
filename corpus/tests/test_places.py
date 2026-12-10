"""places.py: catalogue place names, with no network (the HTTP getter is a stub)."""
import json
import socket
import threading
import time
from datetime import date
from urllib.error import HTTPError, URLError

import pytest

from quakestop_corpus.places import (build_places, clean_place, comcat_id, comcat_url, http_get, parse_comcat,
                                     parse_geofon, place_for)

RIDGE = {"event_id": "hero-ridgecrest-38457511", "catalog": "SCEDC", "catalog_id": "38457511", "data_centre": "SCEDC",
         "origin_time": "2019-07-06T03:19:53.040Z", "mag": 7.1}
NAPA = {"event_id": "hero-napa-72282711", "catalog": "NCEDC", "catalog_id": "72282711", "data_centre": "NCEDC"}
TELE = {"event_id": "tele-usc000nzvd", "catalog": "USGS", "catalog_id": "usc000nzvd"}
GLITCH = {"event_id": "glitch-spike-01", "catalog": "NCEDC", "catalog_id": None, "data_centre": "NCEDC"}
CIANJUR = {"event_id": "hero-cianjur-20221121", "catalog": "manual: ...", "data_centre": "GEOFON",
           "origin_time": "2022-11-21T06:21:11.000Z", "mag": 5.49}
DAY = date(2026, 12, 10)

GEOFON_TEXT = """#EventID|Time|Latitude|Longitude|Depth/km|Author|Catalog|Contributor|ContributorID|MagType|Magnitude|MagAuthor|EventLocationName|EventType
gfz2022wxbb|2022-11-21T06:20:30.00|-7.0|107.0|10.0||GEOFON|GFZ|gfz2022wxbb|M|4.1||Java, Indonesia|earthquake
gfz2022wxbc|2022-11-21T06:21:10.51|-6.86|107.08|10.0||GEOFON|GFZ|gfz2022wxbc|Mw|5.6||Java, Indonesia|earthquake
"""


def feature(place):
    return json.dumps({"type": "Feature", "properties": {"place": place, "mag": 7.1}, "id": "ci38457511"})


def test_comcat_ids_follow_the_issuing_network():
    assert comcat_id(RIDGE) == "ci38457511"
    assert comcat_id(NAPA) == "nc72282711"
    assert comcat_id(TELE) == "usc000nzvd"
    assert comcat_id(GLITCH) is None and comcat_id(CIANJUR) is None


def named(place, origins):
    return json.dumps({"type": "Feature", "properties": {"place": place, "net": "ci", "code": "38457511", "products": {"origin": [
        {"source": src, "code": code, "preferredWeight": w, "properties": {"title": title}} for src, code, w, title in origins]}}})


def test_named_events_use_a_location_style_origin_title_not_the_name():
    # Ridgecrest M7.1: the network's own origin has the location
    body = named("Ridgecrest Earthquake Sequence", [("us", "us70004bn0", 8, "17 km NNE of Ridgecrest, California"),
                                                     ("ci", "ci38457511", 157, "18km W of Searles Valley, CA")])
    assert parse_comcat(body) == "18km W of Searles Valley, CA"
    # Ridgecrest M6.4 / Napa: the own origin carries the name too, so the most preferred location-style origin
    body = named("The 2014 South Napa, California Earthquake", [("ci", "ci38457511", 157, "South Napa"),
                                                                 ("at", "at1", 6, "6 km WSW of American Canyon, California"),
                                                                 ("us", "us1", 8, "6 km NW of American Canyon, California")])
    assert parse_comcat(body) == "6 km NW of American Canyon, California"


def test_plain_places_and_region_names_stay_as_comcat_gives_them():
    assert parse_comcat(named("12 km SW of Somewhere, CA", [("us", "us1", 8, "9 km S of Elsewhere, CA")])) == "12 km SW of Somewhere, CA"
    assert parse_comcat(named("Rat Islands, Aleutian Islands, Alaska", [("us", "us1", 8, "Rat Islands, Aleutian Islands, Alaska")])) \
        == "Rat Islands, Aleutian Islands, Alaska"


def test_parse_comcat_reads_place_and_rejects_junk():
    assert parse_comcat(feature("16 km NE of Ridgecrest, CA")) == "16 km NE of Ridgecrest, CA"
    coll = json.dumps({"type": "FeatureCollection", "features": [json.loads(feature("South Napa"))]})
    assert parse_comcat(coll) == "South Napa"
    assert parse_comcat("<html>error</html>") is None
    assert parse_comcat(json.dumps({"type": "Feature", "properties": {}})) is None
    assert clean_place("a\nb") == "a b" and clean_place("x" * 200) is None and clean_place("") is None


def test_geofon_picks_the_row_closest_in_time_with_a_matching_magnitude():
    place, gid = parse_geofon(GEOFON_TEXT, CIANJUR["origin_time"], CIANJUR["mag"])
    assert (place, gid) == ("Java, Indonesia", "gfz2022wxbc")
    # nothing within the window or magnitude: no place
    assert parse_geofon(GEOFON_TEXT, "2022-11-21T08:00:00Z", 5.49) == (None, None)
    assert parse_geofon(GEOFON_TEXT, CIANJUR["origin_time"], 7.5) == (None, None)


def test_place_for_cites_the_source_url():
    e = place_for(RIDGE, get=lambda url: feature("16 km NE of Ridgecrest, CA"), today=DAY)
    assert e == {"place": "16 km NE of Ridgecrest, CA", "source_url": comcat_url("ci38457511"), "retrieved": "2026-12-10",
                 "catalog_event_id": "ci38457511"}
    g = place_for(CIANJUR, get=lambda url: GEOFON_TEXT, today=DAY)
    assert g["place"] == "Java, Indonesia" and g["source_url"].startswith("https://geofon.gfz.de/fdsnws/event/1/query?")
    assert place_for(GLITCH, get=lambda url: 1 / 0) is None   # never asked


def test_build_places_keeps_existing_skips_glitches_and_falls_back_on_failure():
    asked, slept, logs = [], [], []

    def get(url):
        asked.append(url)
        if "nc72282711" in url:
            raise URLError("down")
        return feature("Place for " + url.rsplit("eventid=", 1)[1].split("&")[0])

    existing = {"tele-usc000nzvd": {"place": "kept", "source_url": "u", "retrieved": "2026-12-01"}}
    out = build_places([RIDGE, NAPA, TELE, GLITCH], existing, get=get, delay=1.5, sleep=slept.append, log=logs.append, today=DAY)
    assert out["tele-usc000nzvd"]["place"] == "kept"           # not asked again
    assert out["hero-ridgecrest-38457511"]["place"] == "Place for ci38457511"
    assert "hero-napa-72282711" not in out                      # failed: the title falls back, nothing invented
    assert "glitch-spike-01" not in out
    assert len(asked) == 2 and slept == [1.5]                   # polite: one delay between the two requests
    assert any("lookup failed" in l for l in logs)
    assert list(out) == sorted(out)


def test_refresh_drops_a_place_the_catalogue_no_longer_has():
    existing = {"hero-ridgecrest-38457511": {"place": "old", "source_url": "u", "retrieved": "2026-12-01"}}
    out = build_places([RIDGE], existing, get=lambda url: json.dumps({"type": "Feature", "properties": {"place": None}}),
                       refresh=True, sleep=lambda s: None, log=lambda m: None)
    assert out == {}


def test_clean_place_refuses_c1_controls_and_bidi_format_characters():
    """KL-4: C1 controls and bidi / format characters could spoof a third-party label on screen."""
    refused = (list(range(0x80, 0xA0)) + [0x061C, 0x200E, 0x200F, 0xFEFF] + list(range(0x202A, 0x202F))
               + list(range(0x2066, 0x206A)))
    for cp in refused:
        assert clean_place(f"Ab{chr(cp)}cd") is None, hex(cp)
    for ok in ("18km W of Searles Valley, CA", "Jawa, Indonesia", "Sulawesi \u2013 Utara", "S\u00e3o Paulo", "\u6771\u4eac"):
        assert clean_place(ok) == ok


class _Server:
    """A local HTTP server whose handler is a function (sock) -> None, so a test controls every byte and delay."""

    def __init__(self, handler):
        self.srv = socket.socket()
        self.srv.bind(("127.0.0.1", 0))
        self.srv.listen(4)
        self.url = f"http://127.0.0.1:{self.srv.getsockname()[1]}/q?a=1"
        self.handler = handler
        self.t = threading.Thread(target=self._run, daemon=True)
        self.t.start()

    def _run(self):
        while True:
            try:
                c, _ = self.srv.accept()
            except OSError:
                return
            threading.Thread(target=self._one, args=(c,), daemon=True).start()

    def _one(self, c):
        try:
            c.settimeout(10)
            buf = b""
            while b"\r\n\r\n" not in buf:
                buf += c.recv(4096)
            self.handler(c)
        except OSError:
            pass
        finally:
            c.close()

    def close(self):
        self.srv.close()


def _ok(body):
    return lambda c: c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: %d\r\nConnection: close\r\n\r\n" % len(body) + body)


def test_http_get_reads_the_body_and_caps_its_size():
    """L5: the 2 MiB cap (here a small one); a non-200 status is an HTTPError, a redirect is refused."""
    srv = _Server(_ok(b"x" * 1000))
    try:
        assert http_get(srv.url) == "x" * 1000
        assert len(http_get(srv.url, max_bytes=1000)) == 1000
        with pytest.raises(OSError):
            http_get(srv.url, max_bytes=999)
    finally:
        srv.close()
    srv = _Server(lambda c: c.sendall(b"HTTP/1.1 302 Found\r\nLocation: http://elsewhere/\r\nContent-Length: 0\r\n\r\n"))
    try:
        with pytest.raises(HTTPError):
            http_get(srv.url)
    finally:
        srv.close()


def _drip(c, data, gap=0.1):
    for i in range(len(data)):
        c.sendall(data[i:i + 1])
        time.sleep(gap)


@pytest.mark.parametrize("what", ["body", "chunk-size line", "header line"])
def test_http_get_total_deadline_binds_a_slow_drip_in_any_framing(what):
    """N1: one byte at a time under a short deadline must fail by the deadline: a timer shuts the socket down,
    so a blocked readline (chunk-size line, header) cannot outlive it either."""
    def handler(c):
        if what == "body":
            c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 100000\r\nConnection: close\r\n\r\n")
            _drip(c, b"z" * 1000)
        elif what == "chunk-size line":
            c.sendall(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n")
            _drip(c, b"0000000000000000000000000000000000000000000000000000000000000000000000000000")
        else:
            c.sendall(b"HTTP/1.1 200 OK\r\n")
            _drip(c, b"X-Slow: " + b"a" * 1000)
    srv = _Server(handler)
    t0 = time.monotonic()
    try:
        with pytest.raises(TimeoutError):
            http_get(srv.url, deadline_s=0.5, timeout=30)
    finally:
        srv.close()
    assert time.monotonic() - t0 < 3.0


def test_http_get_chunked_response_reads_normally():
    srv = _Server(lambda c: c.sendall(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
                                      b"5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n"))
    try:
        assert http_get(srv.url) == "hello world"
    finally:
        srv.close()

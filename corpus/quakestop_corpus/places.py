"""Epicentre place names for the console's event titles, from the catalogue that issued each event.

- NCEDC / SCEDC / USGS events: USGS ComCat (`fdsnws/event/1/query?eventid=<nc|ci|us...>&format=geojson`): the
  location-style place (e.g. "18km W of Searles Valley, CA"), from an origin product's title, since ComCat's
  `properties.place` turns into an event or sequence name for named events (see parse_comcat).
- GEOFON events (the Cianjur hero has no catalogue id in the set): GEOFON fdsnws-event, text format, the event
  closest in time to the set's origin (within 60 s and 0.5 magnitude units); its `EventLocationName` is the
  Flinn-Engdahl region (e.g. "Java, Indonesia").
- Anything else (injected glitches, no id, a request that fails): no entry. The console then keeps its current
  title (magnitude and protected-site name). A place is never invented.

Writes `out/places.json` as `{event_id: {place, source_url, retrieved, catalog_event_id}}`. One request at a time,
`delay` seconds apart, a generic User-Agent and no other identifying data. Existing entries are kept unless
`refresh` is set, so a re-run only asks for what is missing.

Usage: python -m quakestop_corpus.places [--sets-dir sets] [--out out/places.json] [--refresh]
"""
import argparse
import http.client
import json
import re
import socket
import sys
import threading
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit

COMCAT = "https://earthquake.usgs.gov/fdsnws/event/1/query"
GEOFON = "https://geofon.gfz.de/fdsnws/event/1/query"
USER_AGENT = "quakestop-corpus/0.1"
SETS = ("hero", "validation")
MAX_PLACE = 96


def comcat_id(ev):
    """ComCat event id for a set entry, or None: NCEDC -> nc<id>, SCEDC -> ci<id>, USGS -> <id>."""
    cid = ev.get("catalog_id")
    if not isinstance(cid, str) or not cid.strip():
        return None
    cid = cid.strip()
    cat = ev.get("catalog")
    if cat == "NCEDC":
        return cid if cid.startswith("nc") else f"nc{cid}"
    if cat == "SCEDC":
        return cid if cid.startswith("ci") else f"ci{cid}"
    if cat == "USGS":
        return cid
    return None


def comcat_url(eid):
    return f"{COMCAT}?{urlencode({'eventid': eid, 'format': 'geojson'})}"


LOCATION_RE = re.compile(r"^\d+(\.\d+)? ?km [NSEW]{1,3} of \S")


def parse_comcat(body):
    """The location-style place of a ComCat geojson Feature (or one-feature FeatureCollection), else None.

    ComCat replaces `properties.place` with an event or sequence name when an `earthquake-name` product exists
    ("Ridgecrest Earthquake Sequence"), and a network's own origin can carry a name too ("South Napa"). The location
    string ("18km W of Searles Valley, CA") is an origin product's `title`. So: the event's own origin (code = net +
    code) if its title is location-style ("<d> km <dir> of <place>"), else the most preferred origin whose title is;
    with none, `properties.place` when it is itself location-style, else the place as ComCat gives it (a region name
    for remote events, e.g. "Rat Islands, Aleutian Islands, Alaska").
    """
    try:
        doc = json.loads(body)
    except (ValueError, TypeError):
        return None
    if isinstance(doc, dict) and doc.get("type") == "FeatureCollection":
        feats = doc.get("features") or []
        doc = feats[0] if len(feats) == 1 else None
    if not isinstance(doc, dict):
        return None
    props = doc.get("properties") or {}
    products = props.get("products") if isinstance(props.get("products"), dict) else {}
    origins = [o for o in (products.get("origin") or []) if isinstance(o, dict)]
    own = f"{props.get('net') or ''}{props.get('code') or ''}"

    def weight(o):
        try:
            return float(o.get("preferredWeight") or 0)
        except (TypeError, ValueError):
            return 0.0

    ranked = sorted(origins, key=lambda o: (o.get("code") != own, -weight(o)))
    place = clean_place(props.get("place"))
    if place and LOCATION_RE.match(place):
        ranked = [o for o in ranked if o.get("code") == own]   # the event's own place is already a location
    for o in ranked:
        t = clean_place((o.get("properties") or {}).get("title"))
        if t and LOCATION_RE.match(t):
            return t
    return place


def geofon_url(origin_time, window_s=60):
    t = parse_time(origin_time)
    fmt = "%Y-%m-%dT%H:%M:%S"
    q = {"starttime": (t - timedelta(seconds=window_s)).strftime(fmt), "endtime": (t + timedelta(seconds=window_s)).strftime(fmt),
         "format": "text"}
    return f"{GEOFON}?{urlencode(q)}"


def parse_geofon(body, origin_time, mag=None, window_s=60, max_dmag=0.5):
    """(EventLocationName, EventID) of the text-format row closest in time to origin_time, or (None, None)."""
    t0 = parse_time(origin_time)
    best = None
    for line in (body or "").splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        f = [x.strip() for x in line.split("|")]
        if len(f) < 13:
            continue
        try:
            dt = abs((parse_time(f[1]) - t0).total_seconds())
            m = float(f[10]) if f[10] else None
        except ValueError:
            continue
        if dt > window_s or (mag is not None and m is not None and abs(m - mag) > max_dmag):
            continue
        if best is None or dt < best[0]:
            best = (dt, clean_place(f[12]), f[0] or None)
    return (best[1], best[2]) if best else (None, None)


def parse_time(s):
    s = s.strip().replace("Z", "")
    if "." in s:
        head, frac = s.split(".", 1)
        s = f"{head}.{frac[:6]}"
    return datetime.fromisoformat(s).replace(tzinfo=timezone.utc)


# KL-4: C1 controls and bidi / format characters would let a third-party label spoof what the console shows
_REFUSED = frozenset([0x7F, 0x061C, 0x200E, 0x200F, 0xFEFF] + list(range(0x80, 0xA0)) + list(range(0x202A, 0x202F))
                     + list(range(0x2066, 0x206A)))


def clean_place(p):
    """A printable single-line place of at most MAX_PLACE characters, or None."""
    if not isinstance(p, str):
        return None
    if any(ord(c) in _REFUSED for c in p):   # on the raw string: split() would turn U+0085 into a space
        return None
    p = " ".join(p.split())
    if not p or len(p) > MAX_PLACE or any(ord(c) < 32 for c in p):
        return None
    return p


MAX_BODY = 2 * 1024 * 1024   # S2 L5: a catalogue answer larger than this is refused
TOTAL_DEADLINE_S = 60.0      # ... and so is one that takes longer than this in total (timeout alone is per read)


def _connect(url, timeout):
    """(connection, request path) for a fixed catalogue URL; the TCP/TLS connect is bounded by `timeout`."""
    u = urlsplit(url)
    cls = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
    conn = cls(u.hostname, u.port, timeout=timeout)
    conn.connect()
    return conn, (u.path or "/") + (f"?{u.query}" if u.query else "")


def http_get(url, timeout=30, max_bytes=MAX_BODY, deadline_s=TOTAL_DEADLINE_S, clock=time.monotonic):
    """GET `url`: at most `max_bytes`, and done within `deadline_s` in total, whatever the transfer encoding.
    A timer shuts the socket down at the deadline, so no recv (status line, headers, a chunk-size line, a body
    read) can outlive it. Redirects are refused: the catalogue URLs are fixed."""
    end = clock() + deadline_s
    conn, path = _connect(url, timeout)
    sock = conn.sock          # kept: http.client sets conn.sock to None once a `Connection: close` response arrives
    fired = threading.Event()

    def _expire():
        fired.set()
        try:
            sock.shutdown(socket.SHUT_RDWR)   # a blocked recv returns at once
        except (OSError, AttributeError):
            pass

    timer = threading.Timer(deadline_s, _expire)
    timer.daemon = True
    timer.start()
    chunks, total = [], 0
    try:
        conn.request("GET", path, headers={"User-Agent": USER_AGENT, "Accept": "application/json, text/plain"})
        r = conn.getresponse()
        if r.status != 200:
            raise HTTPError(url, r.status, r.reason, r.msg, None)
        while True:
            if fired.is_set() or clock() > end:
                raise TimeoutError(f"response from {url} took over {deadline_s:g} s")
            c = r.read1(min(65536, max_bytes + 1 - total))
            if not c:
                if fired.is_set():          # a shutdown looks like an end of stream
                    raise TimeoutError(f"response from {url} took over {deadline_s:g} s")
                break
            total += len(c)
            if total > max_bytes:
                raise OSError(f"response from {url} is over {max_bytes} bytes")
            chunks.append(c)
    except (OSError, http.client.HTTPException) as e:
        if fired.is_set() and not isinstance(e, TimeoutError):
            raise TimeoutError(f"response from {url} took over {deadline_s:g} s") from e
        raise
    finally:
        timer.cancel()
        conn.close()
    return b"".join(chunks).decode("utf-8", "replace")


def set_events(sets_dir, sets=SETS):
    """Set entries of the console's replayable sets, deduped by event_id (first set wins)."""
    out = {}
    for name in sets:
        p = Path(sets_dir) / f"{name}.json"
        if not p.exists():
            continue
        for ev in json.loads(p.read_text(encoding="utf-8")).get("events", []):
            if isinstance(ev, dict) and isinstance(ev.get("event_id"), str) and ev["event_id"] not in out:
                out[ev["event_id"]] = ev
    return list(out.values())


def place_for(ev, get=http_get, today=None):
    """One event's entry {place, source_url, retrieved, catalog_event_id}, or None (no source or not found)."""
    retrieved = (today or date.today()).isoformat()
    cid = comcat_id(ev)
    if cid:
        url = comcat_url(cid)
        place = parse_comcat(get(url))
        return {"place": place, "source_url": url, "retrieved": retrieved, "catalog_event_id": cid} if place else None
    if ev.get("data_centre") == "GEOFON" and isinstance(ev.get("origin_time"), str):
        url = geofon_url(ev["origin_time"])
        place, gid = parse_geofon(get(url), ev["origin_time"], ev.get("mag"))
        return {"place": place, "source_url": url, "retrieved": retrieved, "catalog_event_id": gid} if place else None
    return None


def build_places(events, existing=None, get=http_get, delay=1.0, refresh=False, sleep=time.sleep, log=print, today=None):
    """Merge places for `events` into a copy of `existing`. A failed or empty lookup leaves the event out."""
    out = dict(existing or {})
    asked = 0
    for ev in events:
        eid = ev["event_id"]
        if eid in out and not refresh:
            continue
        if comcat_id(ev) is None and ev.get("data_centre") != "GEOFON":
            continue
        if asked:
            sleep(delay)
        asked += 1
        try:
            entry = place_for(ev, get=get, today=today)
        except (HTTPError, URLError, TimeoutError, OSError) as e:
            log(f"  {eid}: lookup failed ({e.__class__.__name__}); title falls back")
            continue
        if entry:
            out[eid] = entry
            log(f"  {eid}: {entry['place']}")
        else:
            out.pop(eid, None)
            log(f"  {eid}: no place in the catalogue answer; title falls back")
    return dict(sorted(out.items()))


def main(argv=None):
    ap = argparse.ArgumentParser(prog="python -m quakestop_corpus.places")
    ap.add_argument("--sets-dir", default="sets")
    ap.add_argument("--out", default="out/places.json")
    ap.add_argument("--delay", type=float, default=1.0, help="seconds between requests (default 1)")
    ap.add_argument("--refresh", action="store_true", help="ask again for events that already have a place")
    a = ap.parse_args(argv)
    out = Path(a.out)
    existing = json.loads(out.read_text(encoding="utf-8")) if out.exists() else {}
    places = build_places(set_events(a.sets_dir), existing, delay=a.delay, refresh=a.refresh)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(places, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"{len(places)} places -> {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

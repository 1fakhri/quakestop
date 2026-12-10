"""Epicentre place names for the console's event titles, from the catalogue that issued each event.

- NCEDC / SCEDC / USGS events: USGS ComCat (`fdsnws/event/1/query?eventid=<nc|ci|us...>&format=geojson`),
  its `properties.place` (e.g. "16 km NE of Ridgecrest, CA").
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
import json
import sys
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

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


def parse_comcat(body):
    """`properties.place` of a ComCat geojson Feature (or a one-feature FeatureCollection), else None."""
    try:
        doc = json.loads(body)
    except (ValueError, TypeError):
        return None
    if isinstance(doc, dict) and doc.get("type") == "FeatureCollection":
        feats = doc.get("features") or []
        doc = feats[0] if len(feats) == 1 else None
    if not isinstance(doc, dict):
        return None
    return clean_place((doc.get("properties") or {}).get("place"))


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


def clean_place(p):
    """A printable single-line place of at most MAX_PLACE characters, or None."""
    if not isinstance(p, str):
        return None
    p = " ".join(p.split())
    if not p or len(p) > MAX_PLACE or any(ord(c) < 32 for c in p):
        return None
    return p


def http_get(url, timeout=30):
    req = Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json, text/plain"})
    with urlopen(req, timeout=timeout) as r:  # noqa: S310 (fixed https catalogue hosts)
        return r.read().decode("utf-8", "replace")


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

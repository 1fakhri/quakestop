"""Programmatic event selection from public FDSN catalogs; writes the fixed sets/*.json."""
import json
import random
import re
from pathlib import Path

from obspy import UTCDateTime
from obspy.geodetics import gps2dist_azimuth, kilometers2degrees
from obspy.taup import TauPyModel

from . import label
from .dedupe import dedupe_events, is_duplicate
from .manifest import NoData, process_event

OAKLAND = {"name": "Oakland", "lat": 37.80, "lon": -122.27}
RIDGECREST = {"name": "Ridgecrest", "lat": 35.62, "lon": -117.67}
CIANJUR = {"name": "Cianjur", "lat": -6.82, "lon": 107.14}
CATALOG_OF = {"NCEDC": "NCEDC", "SCEDC": "SCEDC"}


def _iso(t):
    return t.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _eid(prefix, cid):
    return re.sub(r"[^a-z0-9_-]", "", f"{prefix}-{cid}".lower())[:64]


def _local_entry(ev, centre, site, networks, radius=1.5, prefix=None):
    return {"event_id": _eid(prefix or centre.lower(), ev["catalog_id"]), "class": "local", "catalog": centre,
            "catalog_id": ev["catalog_id"], "data_centre": centre, "networks": networks,
            "origin_time": _iso(ev["origin_time"]), "mag": round(ev["mag"], 2), "lat": round(ev["lat"], 4),
            "lon": round(ev["lon"], 4), "depth_km": round(ev["depth_km"], 1), "site": site,
            "search_radius_deg": radius, "site_mode": "fixed"}


def _largest(fetcher, centre, t1, t2, minmag, site, radius=1.5):
    evs = fetcher.events(centre, starttime=t1, endtime=t2, minmagnitude=minmag, latitude=site["lat"],
                         longitude=site["lon"], maxradius=radius)
    return max(evs, key=lambda e: e["mag"])


def hero_entries(fetcher):
    napa = _largest(fetcher, "NCEDC", UTCDateTime("2014-08-24T10:00:00"), UTCDateTime("2014-08-24T11:00:00"),
                    5.5, {"lat": 38.2, "lon": -122.3}, 1.0)
    rc71 = _largest(fetcher, "SCEDC", UTCDateTime("2019-07-06T03:00:00"), UTCDateTime("2019-07-06T04:00:00"),
                    7.0, RIDGECREST, 1.0)
    rc64 = _largest(fetcher, "SCEDC", UTCDateTime("2019-07-04T17:00:00"), UTCDateTime("2019-07-04T18:00:00"),
                    6.0, RIDGECREST, 1.0)
    out = [
        _local_entry(napa, "NCEDC", OAKLAND, "BK,NC", prefix="hero-napa"),
        _local_entry(rc71, "SCEDC", RIDGECREST, "CI", prefix="hero-ridgecrest"),
        _local_entry(rc64, "SCEDC", RIDGECREST, "CI", prefix="hero-ridgecrest"),
        {"event_id": "hero-cianjur-20221121", "class": "local", "catalog": "manual: origin time/Mw from task brief "
         "(GEOFON, 2022-11-21 06:21:11 UTC, Mw 5.49); epicentre approximate", "data_centre": "GEOFON",
         "networks": "GE", "origin_time": "2022-11-21T06:21:11.000Z", "mag": 5.49, "lat": -6.84, "lon": 107.05,
         "site": CIANJUR, "search_radius_deg": 6.0, "link_delay_ms": 40},
    ]
    return out


def _try(entry, fetcher, log):
    try:
        process_event(entry, fetcher)
        log(f"  keep {entry['event_id']} M{entry['mag']}")
        return True
    except NoData as e:
        log(f"  skip {entry['event_id']} M{entry['mag']}: {e}")
        return False


def select_local(fetcher, heroes, log, n_rc=24, n_bay=18):
    rng = random.Random(42)
    hero_ids = {h["catalog_id"] for h in heroes if h["catalog"] in ("NCEDC", "SCEDC")}
    # Ridgecrest-area aftershock sequence (SCEDC) near the Ridgecrest site
    rc = fetcher.events("SCEDC", starttime=UTCDateTime("2019-07-04"), endtime=UTCDateTime("2019-12-31"),
                        minmagnitude=3.5, latitude=RIDGECREST["lat"], longitude=RIDGECREST["lon"], maxradius=1.0)
    rc = [e for e in rc if e["catalog_id"] not in hero_ids]
    # Bay Area (NCEDC), 2010-2025 within 1.5 deg of Oakland (widened from the 1.3x1.2 deg box)
    bay = fetcher.events("NCEDC", starttime=UTCDateTime("2010-01-01"), endtime=UTCDateTime("2025-12-31"),
                         minmagnitude=3.5, latitude=OAKLAND["lat"], longitude=OAKLAND["lon"], maxradius=1.5)
    bay = [e for e in bay if e["catalog_id"] not in hero_ids]
    log(f"candidates: Ridgecrest {len(rc)}, Bay {len(bay)}")
    chosen = []
    for evs, centre, site, nets, quota in ((rc, "SCEDC", RIDGECREST, "CI", n_rc),
                                           (bay, "NCEDC", OAKLAND, "BK,NC", n_bay)):
        evs = sorted(evs, key=lambda e: -e["mag"])[:6] + rng.sample(evs, len(evs))  # biggest first, then random
        seen, got = set(), 0
        for ev in evs:
            if got >= quota:
                break
            if ev["catalog_id"] in seen:
                continue
            seen.add(ev["catalog_id"])
            ent = _local_entry(ev, centre, site, nets)
            if _try(ent, fetcher, log):
                chosen.append(ent)
                got += 1
    return chosen


def select_strong(fetcher, heroes, log, want=14, exclude=(), exclude_events=()):
    """Stronger local events with the metro-line site placed at the epicentral region, so that enough
    cases genuinely cross MMI 4.0 (Oakland/Ridgecrest-anchored events rarely do). Kept only if the
    labelled record says "stop" (balance: the site-anchored events above supply the no_stop cases)."""
    hero_ids = {h["catalog_id"] for h in heroes if h.get("catalog_id")} | set(exclude)
    taken = [h for h in heroes if h.get("origin_time")] + list(exclude_events)
    pools = (("SCEDC", "CI", 34.3, -117.8, 3.0), ("NCEDC", "BK,NC", 37.5, -122.0, 2.5))
    out = []
    for centre, nets, lat, lon, rad in pools:
        evs = fetcher.events(centre, starttime=UTCDateTime("2010-01-01"), endtime=UTCDateTime("2025-12-31"),
                             minmagnitude=4.3, latitude=lat, longitude=lon, maxradius=rad)
        evs = [e for e in sorted(evs, key=lambda e: -e["mag"]) if e["catalog_id"] not in hero_ids]
        evs = [e for e in evs if not any(is_duplicate(e, t) for t in taken)]  # same quake under another id
        log(f"strong candidates {centre}: {len(evs)}")
        got = 0
        for ev in evs:
            if got >= want // 2:
                break
            site = {"name": f"epicentral-{ev['catalog_id']}", "lat": round(ev["lat"], 3), "lon": round(ev["lon"], 3)}
            ent = _local_entry(ev, centre, site, nets, radius=0.4, prefix=f"strong-{centre.lower()}")
            ent["site_mode"] = "epicentral"
            try:
                t0, n, sts = process_event(ent, fetcher, max_tries=6)
            except NoData as e:
                log(f"  skip {ent['event_id']} M{ent['mag']}: {e}")
                continue
            if label.label_record(sts[0]["acc"])["expected"] != "stop":
                log(f"  skip {ent['event_id']} M{ent['mag']}: below MMI 4 at site station")
                continue
            twin = next((o for o in out if is_duplicate(ent, o)), None)
            if twin:
                log(f"  skip {ent['event_id']} M{ent['mag']}: duplicate of {twin['event_id']}")
                continue
            log(f"  keep {ent['event_id']} M{ent['mag']} (stop)")
            out.append(ent)
            got += 1
    return out


def select_teleseisms(fetcher, log, want=10):
    evs = fetcher.events("USGS", starttime=UTCDateTime("2014-01-01"), endtime=UTCDateTime("2024-12-31"),
                         minmagnitude=7.5)
    model = TauPyModel("iasp91")
    out = []
    for ev in evs:
        if len(out) >= want:
            break
        d = gps2dist_azimuth(OAKLAND["lat"], OAKLAND["lon"], ev["lat"], ev["lon"])[0] / 1000.0
        deg = kilometers2degrees(d)
        if deg < 25:
            continue  # not a teleseism
        arr = model.get_travel_times(max(ev["depth_km"], 0.0), deg, phase_list=["P", "p"])
        if not arr:
            continue
        p_arr = ev["origin_time"] + arr[0].time
        ent = {"event_id": _eid("tele", ev["catalog_id"]), "class": "teleseism", "catalog": "USGS",
               "catalog_id": ev["catalog_id"], "data_centre": "NCEDC", "networks": "BK",
               "origin_time": _iso(ev["origin_time"]), "mag": round(ev["mag"], 2), "lat": round(ev["lat"], 4),
               "lon": round(ev["lon"], 4), "depth_km": round(ev["depth_km"], 1), "site": OAKLAND,
               "distance_deg": round(deg, 1), "p_arrival": _iso(p_arr), "t_start": _iso(p_arr - 30.0),
               "search_radius_deg": 0.8}
        if _try(ent, fetcher, log):
            out.append(ent)
    return out


def select_glitches(fetcher, log):
    """Quiet windows at the Oakland BK stations (no M>=2 within 3 deg within +-10 min) with injected faults."""
    kinds = [("spike", 3.0, 0.03, {"amplitude_ms2": 50.0}), ("gap", 2.0, 2.0, {}), ("flatline", 20.0, 20.0, {})]
    out, day = [], UTCDateTime("2023-03-07T10:00:00")
    i = 0
    while len(out) < 6 and i < 40:
        t = day + 86400 * 3 * i
        i += 1
        evs = fetcher.events("NCEDC", starttime=t - 600, endtime=t + 900, minmagnitude=2.0,
                             latitude=OAKLAND["lat"], longitude=OAKLAND["lon"], maxradius=3.0)
        if evs:
            continue
        kind, t_start, dur, extra = kinds[len(out) % 3]
        ent = {"event_id": f"glitch-{kind}-{len(out) // 3 + 1:02d}", "class": "glitch", "catalog": "NCEDC",
               "data_centre": "NCEDC", "networks": "BK", "origin_time": None, "mag": None, "lat": None,
               "lon": None, "t_start": _iso(t), "duration_s": 150.0, "site": OAKLAND, "search_radius_deg": 0.8,
               "fault": {"kind": kind, "t_start_s": 60.0 if kind != "flatline" else 50.0, "duration_s": dur,
                         "station_index": len(out) % 3, **extra, "note": "injected fault"}}
        if _try({**ent, "mag": 0}, fetcher, log):
            out.append(ent)
    return out


def run_select(fetcher, sets_dir, log=print):
    sets_dir.mkdir(parents=True, exist_ok=True)
    heroes = hero_entries(fetcher)
    (sets_dir / "hero.json").write_text(json.dumps({"set_id": "hero", "events": heroes}, indent=1))
    log("hero set written")
    local = select_local(fetcher, heroes, log)
    strong = select_strong(fetcher, heroes, log, exclude={e["catalog_id"] for e in local}, exclude_events=local)
    local = local + strong
    tele = select_teleseisms(fetcher, log)
    gl = select_glitches(fetcher, log)
    events = [h for h in heroes if h["data_centre"] != "GEOFON"] + local + tele + gl
    events, dups = dedupe_events(events)  # final guard: same quake under two catalogue ids
    for k, d in dups:
        log(f"  duplicate dropped: {d['event_id']} (same quake as {k['event_id']})")
    (sets_dir / "validation.json").write_text(json.dumps({"set_id": "validation", "events": events}, indent=1))
    log(f"validation: {len(events)} events (local {len(local) + 3}, teleseism {len(tele)}, glitch {len(gl)})")

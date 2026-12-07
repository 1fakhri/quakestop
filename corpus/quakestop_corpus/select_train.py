"""Training-event selection for the forecaster (sets/train.json).

Events: NCEDC / SCEDC M3.0-6.5, 2012-2024, stratified by magnitude, disjoint by catalog event ID from
sets/validation.json and sets/hero.json. The "site" is placed at the epicentre (every other event offset
~25 km in a fixed pseudo-random direction) so that the nearest stations give both weak and strong
records; every station record of an event is one training sample (its own horizontal PGA is the target).
"""
import datetime
import json
import math
import random
from pathlib import Path

from obspy import UTCDateTime

from .manifest import NoData, process_event
from .select import _local_entry
from .fetch import FetchError

REGIONS = (("SCEDC", "CI", 34.3, -117.8, 3.0), ("NCEDC", "BK,NC", 37.5, -122.0, 2.5))
# (min mag, max mag, events per region); the strong bin is filled from whatever exists
BINS = ((3.0, 4.0, {"SCEDC": 36, "NCEDC": 26}), (4.0, 4.8, {"SCEDC": 30, "NCEDC": 22}),
        (4.8, 6.5, {"SCEDC": 24, "NCEDC": 12}))
RC_BOX = (35.4, 36.0, -118.0, -117.3)  # Ridgecrest sequence: cap its share
RC_CAP = 14
STATIONS_PER_EVENT = 4
MAX_TRIES = 8


def _excluded_ids(sets_dir):
    ids = set()
    for name in ("validation.json", "hero.json"):
        p = Path(sets_dir) / name
        if p.exists():
            for e in json.loads(p.read_text())["events"]:
                if e.get("catalog_id"):
                    ids.add(str(e["catalog_id"]))
    return ids


def _ts(iso):
    return datetime.datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()


def _reference_events(sets_dir):
    """Validation + hero events that have an origin (teleseisms/glitches included: windows must not overlap)."""
    out = []
    for name in ("validation.json", "hero.json"):
        p = Path(sets_dir) / name
        if p.exists():
            out += [e for e in json.loads(p.read_text())["events"] if e.get("origin_time") and e.get("lat") is not None]
    return out


def same_event(a, b, dt_s=2.0, deg=0.1):
    """The same earthquake listed under two catalog IDs (SCEDC lists some events twice)."""
    return (abs(_ts(a["origin_time"]) - _ts(b["origin_time"])) <= dt_s and abs(a["lat"] - b["lat"]) <= deg
            and abs(a["lon"] - b["lon"]) <= deg)


PRE_S, DUR_S = 30.0, 150.0  # replay window of an event = [origin - 30 s, origin + 120 s] (manifest.window)


def windows_overlap(a, b, max_deg=5.0):
    """Record windows overlap in time and the events are in the same region (< max_deg)."""
    ta, tb = _ts(a["origin_time"]), _ts(b["origin_time"])
    if ta - PRE_S >= tb - PRE_S + DUR_S or tb - PRE_S >= ta - PRE_S + DUR_S:
        return False
    dlat, dlon = a["lat"] - b["lat"], (a["lon"] - b["lon"]) * math.cos(math.radians(a["lat"]))
    return math.hypot(dlat, dlon) < max_deg


def conflict(ent, kept, reference):
    """Reason string if the training event must be rejected, else None."""
    for r in reference:
        if same_event(ent, r):
            return f"same earthquake as validation/hero event {r['event_id']}"
        if windows_overlap(ent, r):
            return f"record window overlaps validation/hero event {r['event_id']}"
    for k in kept:
        if same_event(ent, k):
            return f"duplicate of training event {k['event_id']}"
    return None


def filter_train_set(sets_dir, log=print):
    """Re-apply the dedupe / window-overlap rules to an existing sets/train.json (first occurrence wins)."""
    sets_dir = Path(sets_dir)
    spec = json.loads((sets_dir / "train.json").read_text())
    ref, kept, removed = _reference_events(sets_dir), [], []
    for e in spec["events"]:
        why = conflict(e, kept, ref)
        if why:
            removed.append({"event_id": e["event_id"], "reason": why})
            log(f"  remove {e['event_id']} M{e['mag']}: {why}")
        else:
            kept.append(e)
    spec["events"] = kept
    spec["filtered_out"] = removed
    (sets_dir / "train.json").write_text(json.dumps(spec, indent=1))
    log(f"train: kept {len(kept)}, removed {len(removed)}")
    return removed


def _candidates(fetcher, centre, lat, lon, rad):
    evs = []
    for yr in range(2012, 2025):
        evs += fetcher.events(centre, starttime=UTCDateTime(f"{yr}-01-01"), endtime=UTCDateTime(f"{yr + 1}-01-01"),
                              minmagnitude=3.0, maxmagnitude=6.5, latitude=lat, longitude=lon, maxradius=rad)
    seen, out = set(), []
    for e in evs:
        if e["catalog_id"] not in seen:
            seen.add(e["catalog_id"])
            out.append(e)
    return out


def _offset(lat, lon, km, bearing_deg):
    b = math.radians(bearing_deg)
    return (lat + km * math.cos(b) / 111.0, lon + km * math.sin(b) / (111.0 * math.cos(math.radians(lat))))


def run_select_train(fetcher, sets_dir, max_events=150, log=print):
    sets_dir = Path(sets_dir)
    excl = _excluded_ids(sets_dir)
    reference = _reference_events(sets_dir)
    rng = random.Random(2024)
    chosen, k = [], 0
    out_path = sets_dir / "train.json"
    for centre, nets, lat, lon, rad in REGIONS:
        pool = [e for e in _candidates(fetcher, centre, lat, lon, rad) if e["catalog_id"] not in excl]
        log(f"{centre}: {len(pool)} candidate events after exclusion of {len(excl)} validation/hero ids")
        rc = 0
        for lo, hi, quota in BINS:
            evs = [e for e in pool if lo <= e["mag"] < hi]
            rng.shuffle(evs)
            if lo >= 4.8:
                evs.sort(key=lambda e: -e["mag"])
            got = 0
            for ev in evs:
                if got >= quota[centre] or len(chosen) >= max_events:
                    break
                if RC_BOX[0] <= ev["lat"] <= RC_BOX[1] and RC_BOX[2] <= ev["lon"] <= RC_BOX[3]:
                    if rc >= RC_CAP:
                        continue
                k += 1
                slat, slon = (ev["lat"], ev["lon"]) if k % 2 else _offset(ev["lat"], ev["lon"], 25.0, rng.uniform(0, 360))
                site = {"name": f"train-{ev['catalog_id']}", "lat": round(slat, 4), "lon": round(slon, 4)}
                ent = _local_entry(ev, centre, site, nets, radius=0.5, prefix=f"train-{centre.lower()}")
                ent["site_mode"] = "epicentral" if k % 2 else "offset25km"
                why = conflict(ent, chosen, reference)
                if why:
                    log(f"  reject {ent['event_id']} M{ent['mag']}: {why}")
                    continue
                ent["stations_per_event"], ent["max_tries"] = STATIONS_PER_EVENT, MAX_TRIES
                try:
                    _, _, sts = process_event(ent, fetcher, want=STATIONS_PER_EVENT, max_tries=MAX_TRIES)
                except (NoData, FetchError) as e:
                    log(f"  skip {ent['event_id']} M{ent['mag']}: {e}")
                    continue
                if RC_BOX[0] <= ev["lat"] <= RC_BOX[1] and RC_BOX[2] <= ev["lon"] <= RC_BOX[3]:
                    rc += 1
                chosen.append(ent)
                got += 1
                log(f"  keep {ent['event_id']} M{ent['mag']} ({len(sts)} stations) [{len(chosen)}]")
                out_path.write_text(json.dumps({"set_id": "train", "events": chosen}, indent=1))
    out_path.write_text(json.dumps({"set_id": "train", "events": chosen}, indent=1))
    log(f"train: {len(chosen)} events")

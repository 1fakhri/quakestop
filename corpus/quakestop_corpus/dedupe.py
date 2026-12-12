"""Catalogue duplicate detection: one earthquake listed under two catalogue ids (SCEDC does this).

Two events are the same earthquake when they are within DT_S of origin time AND KM of epicentre AND DMAG of
magnitude. Of a pair we keep the id the network marks as preferred (an entry's "preferred_id", if the
catalogue exposes it) or else the earlier id.
"""
import datetime
import math

DT_S, KM, DMAG = 2.0, 10.0, 0.3


def _ts(iso):
    return datetime.datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()


def _km(a, b):
    p1, p2 = math.radians(a["lat"]), math.radians(b["lat"])
    h = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(b["lon"] - a["lon"]) / 2) ** 2
    return 2 * 6371.0 * math.asin(math.sqrt(h))


def has_origin(e):
    return bool(e.get("origin_time")) and e.get("lat") is not None and e.get("lon") is not None \
        and e.get("mag") is not None


def is_duplicate(a, b):
    if not (has_origin(a) and has_origin(b)):
        return False
    return (abs(_ts(a["origin_time"]) - _ts(b["origin_time"])) <= DT_S and _km(a, b) <= KM
            and abs(a["mag"] - b["mag"]) <= DMAG)


def _id_key(e):
    cid = str(e.get("catalog_id", ""))
    return (0, int(cid), cid) if cid.isdigit() else (1, 0, cid)


def preferred(a, b):
    """The member of a duplicate pair to keep."""
    for e, o in ((a, b), (b, a)):
        pid = e.get("preferred_id")
        if pid and str(pid) == str(e.get("catalog_id")) and str(pid) != str(o.get("catalog_id")):
            return e
    return a if _id_key(a) <= _id_key(b) else b


def dedupe_events(events):
    """(kept, removed): kept in input order; removed is a list of (kept_event, dropped_event) pairs."""
    kept, removed = [], []
    for e in events:
        dup = next((k for k in kept if is_duplicate(e, k)), None)
        if dup is None:
            kept.append(e)
        elif preferred(e, dup) is e:
            kept[kept.index(dup)] = e
            removed.append((e, dup))
        else:
            removed.append((dup, e))
    return kept, removed


def duplicate_pairs(sets):
    """sets: {name: [events]} in priority order. Every duplicate pair, within or across sets, as
    ((set, event), (set, event)) with the first member the one to keep."""
    flat = [(n, e) for n, evs in sets.items() for e in evs]
    out = []
    for i, (na, a) in enumerate(flat):
        for nb, b in flat[i + 1:]:
            if a["event_id"] == b["event_id"]:
                continue  # the hero events are deliberately listed in validation too: same row, not a twin
            if is_duplicate(a, b):
                if na != nb:  # across sets the earlier-listed set (hero > validation > train) keeps it
                    ka, kb = (na, a), (nb, b)
                else:
                    ka, kb = ((na, a), (nb, b)) if preferred(a, b) is a else ((nb, b), (na, a))
                out.append(((ka[0], ka[1]["event_id"]), (kb[0], kb[1]["event_id"])))
    return out


SET_ORDER = ("hero", "validation", "train")  # priority: an earlier set keeps the event


def dedupe_sets(sets_dir, apply=False, log=print):
    """Print every duplicate pair in sets/{hero,validation,train}.json; with apply, drop the losers in place
    (no network, no waveform re-download: the remaining entries are untouched). Returns the pairs."""
    import json
    from pathlib import Path
    sets_dir = Path(sets_dir)
    specs = {n: json.loads((sets_dir / f"{n}.json").read_text()) for n in SET_ORDER if (sets_dir / f"{n}.json").exists()}
    pairs = duplicate_pairs({n: s["events"] for n, s in specs.items()})
    for (ks, ke), (ds, de) in pairs:
        log(f"duplicate: keep {ks}:{ke}  drop {ds}:{de}")
    if not pairs:
        log("no duplicates")
    if apply and pairs:
        drop = {(ds, de) for _, (ds, de) in pairs}
        for n, s in specs.items():
            s["events"] = [e for e in s["events"] if (n, e["event_id"]) not in drop]
            (sets_dir / f"{n}.json").write_text(json.dumps(s, indent=1))
    return pairs

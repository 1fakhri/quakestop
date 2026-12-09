"""Event -> stations -> processed 100 Hz m/s^2 records -> .qsr files + manifest entries."""
import datetime
import json
from pathlib import Path

import numpy as np
from obspy import UTCDateTime
from obspy.geodetics import gps2dist_azimuth

from . import convert, label
from .event_conf import write_event_conf
from .fetch import FetchError

LICENCES = {
    "BK": "Berkeley Digital Seismic Network (BDSN), UC Berkeley Seismological Laboratory, doi:10.7932/BDSN; open data via NCEDC FDSN",
    "NC": "USGS Northern California Seismic Network (NCSN); citation: see NCEDC network page (https://ncedc.org/ncsn/); open data via NCEDC FDSN",
    "CI": "Caltech/USGS Southern California Seismic Network (SCSN), doi:10.7914/SN/CI; open data via SCEDC FDSN",
    "GE": "GEOFON Data Centre, GFZ Potsdam, doi:10.14470/TR560404; open data via GEOFON FDSN",
}
BANDS = ["HN", "HH", "BH"]  # accelerometer preferred, else broadband velocity
PAD_S = 30.0


class NoData(Exception):
    pass


def window(entry):
    """(start UTCDateTime, duration s) of the replay window."""
    if entry["class"] == "teleseism":
        return UTCDateTime(entry["t_start"]), 360.0
    if entry["class"] == "glitch":
        return UTCDateTime(entry["t_start"]), float(entry.get("duration_s", 150.0))
    return UTCDateTime(entry["origin_time"]) - 30.0, 150.0


def _candidates(inv, site, t1, t2):
    """Stations sorted by distance to the site with the usable (band, loc) options."""
    out = []
    for net in inv:
        for sta in net:
            opts = {}
            for ch in sta:
                if ch.start_date and ch.start_date > t1:
                    continue
                if ch.end_date and ch.end_date < t2:
                    continue
                band = ch.code[:2]
                if band not in BANDS or ch.sample_rate < 20:
                    continue
                opts.setdefault((band, ch.location_code), set()).add(ch.code[2])
            good = [(band, loc) for (band, loc), comps in opts.items() if "Z" in comps and len(comps) >= 3]
            if not good:
                continue
            good.sort(key=lambda bl: (BANDS.index(bl[0]), bl[1]))
            d = gps2dist_azimuth(site["lat"], site["lon"], sta.latitude, sta.longitude)[0] / 1000.0
            out.append({"net": net.code, "sta": sta.code, "lat": sta.latitude, "lon": sta.longitude,
                        "site_dist_km": d, "opts": good})
    return sorted(out, key=lambda c: c["site_dist_km"])


def to_acc_100hz(data, fs, band):
    """Production conversion of a response-corrected trace to m/s^2 at 100 Hz: accelerometer (HN) data is
    already acceleration and is resampled; broadband (HH/BH) data is velocity and is differentiated."""
    if band == "HN":
        return convert.resample_to_100(data, fs)
    return convert.velocity_to_acceleration_100hz(data, fs)


def _process(fetcher, catalog, cand, band, loc, t0, n):
    """Download + response removal + 100 Hz regrid for one station/band. Returns (3,n) array, url."""
    pt1, pt2 = t0 - PAD_S, t0 + n / convert.RATE_HZ + PAD_S
    cha = f"{band}?"
    st, url = fetcher.waveforms(catalog, cand["net"], cand["sta"], loc, cha, pt1, pt2)
    if st is None:
        raise NoData("no waveform data")
    try:
        st.merge(method=1)
    except Exception as e:  # inconsistent sampling rate / dtype: one bad record must not abort the build
        raise NoData(f"merge failed: {e}")
    if len(st) != 3 or any(np.ma.isMaskedArray(tr.data) for tr in st):
        raise NoData("data gaps or incomplete components")
    if any(tr.stats.starttime > t0 - 5 or tr.stats.endtime < t0 + n / 100.0 + 5 for tr in st):
        raise NoData("record does not cover window")
    inv = fetcher.response(catalog, cand["net"], cand["sta"], cha, t0)
    if inv is None:
        raise NoData("no instrument response")
    st.detrend("demean")
    st.detrend("linear")
    st.taper(0.05)
    nyq = min(tr.stats.sampling_rate for tr in st) / 2
    try:
        st.remove_response(inventory=inv, output="ACC" if band == "HN" else "VEL",
                           pre_filt=(0.02, 0.05, min(40.0, 0.8 * nyq), min(48.0, 0.95 * nyq)))
        if {tr.stats.channel[2] for tr in st} != {"Z", "N", "E"}:
            st.rotate("->ZNE", inventory=inv)
    except Exception as e:
        raise NoData(f"response/rotation failed: {e}")
    by = {tr.stats.channel[2]: tr for tr in st}
    if not all(c in by for c in "ZNE"):
        raise NoData(f"missing component after rotation: {sorted(by)}")
    rows = []
    for c in "ZNE":
        tr = by[c]
        y = to_acc_100hz(tr.data, tr.stats.sampling_rate, band)
        rows.append(convert.regrid(y, tr.stats.starttime.timestamp, t0.timestamp, n))
    arr = np.vstack(rows)
    if not np.isfinite(arr).all():
        raise NoData("non-finite samples")
    return arr, url


def process_event(entry, fetcher, want=3, max_tries=30):
    """Returns (t0, n, [station dicts with 'acc' (3,n)])."""
    catalog = entry["data_centre"]
    t_start, dur = window(entry)
    t0 = UTCDateTime(round(t_start.timestamp * 1000) / 1000.0)
    n = int(round(dur * convert.RATE_HZ))
    site = entry["site"]
    inv = fetcher.channels(catalog, entry["networks"], site["lat"], site["lon"],
                           entry.get("search_radius_deg", 1.5), t0 - PAD_S, t0 + dur + PAD_S)
    if inv is None:
        raise NoData("no stations in search radius")
    got, tries = [], 0
    for cand in _candidates(inv, site, t0, t0 + dur):
        if len(got) >= want or tries >= max_tries:
            break
        tries += 1
        for band, loc in cand["opts"]:
            try:
                acc, url = _process(fetcher, catalog, cand, band, loc, t0, n)
            except (NoData, FetchError, ValueError):
                continue
            dist = None
            if entry.get("lat") is not None:
                dist = gps2dist_azimuth(entry["lat"], entry["lon"], cand["lat"], cand["lon"])[0] / 1000.0
            got.append({**cand, "band": band, "loc": loc, "acc": acc, "source_url": url, "dist_km": dist})
            break
    if not got:
        raise NoData("no station with usable data")
    return t0, n, got


def _inject_fault(acc, fault):
    a, rate = acc.copy(), convert.RATE_HZ
    i, k = int(fault["t_start_s"] * rate), int(fault["duration_s"] * rate)
    if i < 1 or k < 1 or i + k > a.shape[1]:
        raise ValueError(f"fault window [{i}, {i + k}) outside record of {a.shape[1]} samples: {fault}")
    if fault["kind"] == "spike":
        a[:, i:i + k] = fault["amplitude_ms2"]
    elif fault["kind"] == "gap":
        a[:, i:i + k] = np.nan
    elif fault["kind"] == "flatline":
        a[:, i:i + k] = a[:, i - 1:i]
    else:
        raise ValueError(fault["kind"])
    return a


def build_event(entry, fetcher, out_dir, retrieved):
    t0, n, sts = process_event(entry, fetcher, want=entry.get("stations_per_event", 3),
                               max_tries=entry.get("max_tries", 30))
    site_rec = label.label_record(sts[0]["acc"], convert.RATE_HZ)
    fault = entry.get("fault")
    if fault and fault.get("station_index", 0) >= len(sts):
        raise NoData(f"fault station_index {fault['station_index']} but only {len(sts)} stations")
    delay = int(entry.get("link_delay_ms", 0))
    t0_ns = int(round(t0.timestamp * 1e9))
    stations = []
    for i, s in enumerate(sts):
        acc, f = s["acc"], None
        if fault and i == fault.get("station_index", 0) and i < len(sts):
            acc, f = _inject_fault(acc, fault), fault
        rel = f"{entry['event_id']}/{s['net']}.{s['sta']}.qsr"
        convert.write_qsr(Path(out_dir) / rel, s["net"], s["sta"], acc, t0_ns, delay)
        rec = label.label_record(s["acc"], convert.RATE_HZ)
        stations.append({
            "net": s["net"], "sta": s["sta"], "dist_km": None if s["dist_km"] is None else round(s["dist_km"], 1),
            "site_dist_km": round(s["site_dist_km"], 1), "channels": f"{s['band']}?", "location": s["loc"],
            "file": rel, "source_url": s["source_url"], "retrieved": retrieved,
            "licence": LICENCES.get(s["net"], f"citation: see FDSN network page for {s['net']}"),
            "pga_cm_s2": round(rec["pga_cm_s2"], 3), **({"fault": f} if f else {})})
    cls = entry["class"]
    if cls == "local":
        cls = f"local_{site_rec['expected']}"
    return {
        "event_id": entry["event_id"], "origin_time": entry.get("origin_time"), "mag": entry.get("mag"),
        "lat": entry.get("lat"), "lon": entry.get("lon"), "site": entry["site"], "stations": stations,
        "expected": site_rec["expected"], "site_mmi": round(site_rec["site_mmi"], 2),
        "t_strong_ns": None if site_rec["t_strong_s"] is None else int(round(site_rec["t_strong_s"] * 1e9)),
        "class": cls, "t0_ns": t0_ns, "n_samples": n, "catalog": entry.get("catalog"),
        "data_centre": entry["data_centre"], "site_mode": entry.get("site_mode", "fixed"),
        **({"label_note": "injected fault"} if cls == "glitch" else {}),
    }


def build_set(set_path, fetcher, out_dir, log=print):
    spec = json.loads(Path(set_path).read_text())
    retrieved = datetime.date.today().isoformat()
    events, dropped = [], []
    for e in spec["events"]:
        try:
            events.append(build_event(e, fetcher, out_dir, retrieved))
            write_event_conf(out_dir, events[-1], int(e.get("link_delay_ms", 0)))   # statusd's metadata
            log(f"ok   {e['event_id']} -> {events[-1]['expected']} mmi {events[-1]['site_mmi']}")
        except (NoData, FetchError) as ex:
            dropped.append({"event_id": e["event_id"], "reason": str(ex)})
            log(f"drop {e['event_id']}: {ex}")
    manifest = {
        "set_id": spec.get("set_id"), "retrieved": retrieved, "format": "QSR1 100 Hz Z,N,E float32 m/s^2",
        "t_strong_ns_reference": "nanoseconds after t0_ns (the start of every station file of the event)",
        "labelling": "Worden et al. 2012 PGA->MMI on the site (first-listed) station's horizontal PGA; stop iff MMI >= 4.0. "
        "BIASES: (1) site_mode 'epicentral' events (strong-*) were kept only if they labelled 'stop' "
        "(outcome-selected), so they must not be used to estimate stop base rates; (2) for those the site "
        "station is ~4-24 km from the epicentre whereas 'fixed'-site no_stop cases are ~10-100 km, so "
        "distance correlates with label: stratify evaluation by site_mode.",
        "events": events, "dropped": dropped}
    Path(out_dir).mkdir(parents=True, exist_ok=True)
    (Path(out_dir) / "manifest.json").write_text(json.dumps(manifest, indent=1))
    return manifest

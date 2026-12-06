"""Polite, cached access to public FDSN web services (sequential, small windows)."""
import hashlib
import re
import time
from pathlib import Path
from urllib.parse import urlencode

from obspy import read, read_events, read_inventory
from obspy.clients.fdsn import Client
from obspy.geodetics import gps2dist_azimuth, kilometers2degrees
from obspy.clients.fdsn.header import FDSNNoDataException

BASES = {
    "NCEDC": "https://service.ncedc.org",
    "SCEDC": "https://service.scedc.caltech.edu",
    "GEOFON": "https://geofon.gfz.de",
    "EARTHSCOPE": "https://service.iris.edu",
    "USGS": "https://earthquake.usgs.gov",
}


class FetchError(Exception):
    pass


class BadResponse(Exception):
    """Server answered 200 but the body is not the requested data (help/usage/error page)."""


def _valid_quakeml(path):
    try:
        read_events(path)
    except Exception as e:
        raise BadResponse(f"not QuakeML: {e}")


def _valid_stationxml(path):
    try:
        read_inventory(path)
    except Exception as e:
        raise BadResponse(f"not StationXML: {e}")


def _valid_mseed(path):
    try:
        st = read(path, format="MSEED", headonly=True)
    except Exception as e:
        raise BadResponse(f"not miniSEED: {e}")
    if not len(st):
        raise BadResponse("empty miniSEED")


def dataselect_url(catalog, net, sta, loc, cha, t1, t2):
    q = urlencode({"net": net, "sta": sta, "loc": loc or "--", "cha": cha,
                   "starttime": t1.strftime("%Y-%m-%dT%H:%M:%S"), "endtime": t2.strftime("%Y-%m-%dT%H:%M:%S")})
    return f"{BASES[catalog]}/fdsnws/dataselect/1/query?{q}"


class Fetcher:
    def __init__(self, cache_dir, delay=0.3):
        self.cache = Path(cache_dir)
        self.cache.mkdir(parents=True, exist_ok=True)
        self.delay = delay
        self._clients = {}

    def _client(self, catalog):
        if catalog not in self._clients:
            base = BASES[catalog]
            self._clients[catalog] = Client(base_url=base, timeout=120)
        return self._clients[catalog]

    def _cached(self, key, ext, fn, validate=None):
        h = hashlib.sha1(key.encode()).hexdigest()[:20]
        p, nd = self.cache / f"{h}.{ext}", self.cache / f"{h}.nodata"
        if p.exists():
            try:
                if validate:
                    validate(str(p))
                return p
            except BadResponse as e:  # poisoned by an earlier run: never trust, drop it
                print(f"  [fetch] dropping invalid cached {p.name}: {e}")
                p.unlink()
        if nd.exists():
            return None
        err = None
        for attempt in range(4):
            try:
                fn(str(p))
                if validate:
                    validate(str(p))
                time.sleep(self.delay)
                return p
            except BadResponse as e:  # deterministic bad body: record as no data, with the reason
                print(f"  [fetch] bad response treated as no data ({key[:90]}): {e}")
                if p.exists():
                    p.unlink()
                nd.write_text(str(e))
                time.sleep(self.delay)
                return None
            except FDSNNoDataException:
                nd.touch()
                time.sleep(self.delay)
                return None
            except Exception as e:  # network hiccup, 5xx, timeout
                err = e
                if p.exists():
                    p.unlink()
                time.sleep(2 * 2 ** attempt)
        raise FetchError(f"{key}: {err}")

    # --- events -------------------------------------------------------------
    def events(self, catalog, **kw):
        key = f"events|{catalog}|{sorted((k, str(v)) for k, v in kw.items())}"
        p = self._cached(key, "xml", lambda f: self._client(catalog).get_events(filename=f, **kw),
                         _valid_quakeml)
        if p is None:
            return []
        out = []
        for ev in read_events(str(p)):
            o, m = ev.preferred_origin() or ev.origins[0], ev.preferred_magnitude() or (ev.magnitudes or [None])[0]
            rid = str(ev.resource_id)
            cid = re.search(r"eventid=([^&]+)", rid)
            cid = cid.group(1) if cid else rid.rstrip("/").split("/")[-1]
            if o.latitude is None or m is None:
                continue
            out.append({"catalog_id": cid, "origin_time": o.time, "lat": o.latitude, "lon": o.longitude,
                        "depth_km": (o.depth or 0) / 1000.0, "mag": m.mag, "mag_type": m.magnitude_type})
        if kw.get("maxradius") is not None and kw.get("latitude") is not None:
            # some servers (SCEDC) silently ignore the circle filter for larger radii: enforce it here
            out = [e for e in out if kilometers2degrees(gps2dist_azimuth(
                kw["latitude"], kw["longitude"], e["lat"], e["lon"])[0] / 1000.0) <= kw["maxradius"] + 1e-6]
        return sorted(out, key=lambda e: e["origin_time"])

    # --- stations -----------------------------------------------------------
    def channels(self, catalog, network, lat, lon, maxradius, t1, t2):
        kw = dict(network=network, latitude=lat, longitude=lon, maxradius=maxradius, starttime=t1, endtime=t2,
                  channel="HN?,HH?,BH?", level="channel")
        key = f"chan|{catalog}|{sorted((k, str(v)) for k, v in kw.items())}"
        p = self._cached(key, "xml", lambda f: self._client(catalog).get_stations(filename=f, **kw),
                         _valid_stationxml)
        return read_inventory(str(p)) if p else None

    def response(self, catalog, net, sta, cha, t):
        day = t.strftime("%Y-%m-%d")
        kw = dict(network=net, station=sta, channel=cha, starttime=t - 3600, endtime=t + 3600, level="response")
        key = f"resp|{catalog}|{net}|{sta}|{cha}|{day}"
        p = self._cached(key, "xml", lambda f: self._client(catalog).get_stations(filename=f, **kw),
                         _valid_stationxml)
        return read_inventory(str(p)) if p else None

    # --- waveforms ----------------------------------------------------------
    def waveforms(self, catalog, net, sta, loc, cha, t1, t2):
        """Returns (Stream|None, source_url)."""
        url = dataselect_url(catalog, net, sta, loc, cha, t1, t2)
        p = self._cached(url, "mseed", lambda f: self._client(catalog).get_waveforms(
            net, sta, loc or "--", cha, t1, t2, filename=f), _valid_mseed)
        return (read(str(p)) if p else None), url

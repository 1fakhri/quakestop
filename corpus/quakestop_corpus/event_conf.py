"""event.conf: per-event metadata for statusd (no JSON parser for the manifest on the target).

One `key=value` per line, read by statusd when a replay of that event starts
(qs_event_meta_parse in target/statusd/state.c, strict: unknown keys and bad values reject the file):
  origin_ns      origin time, ns after t0_ns (the first sample of every .qsr of the event) | none
  t_strong_ns    strong shaking at the site, ns after t0_ns                              | none
  site_station   NET.STA of the site (first-listed) station
  label          stop | no_stop (the manifest's `expected`)
  mag            magnitude | none
  name           display name (the site's name; printable ASCII, no , " \\, <= 47 chars)
  site_mode      fixed | epicentral | ...  ([a-z_]{1,15})
  link_delay_ms  the station files' simulated link delay (0..60000)
statusd turns them into wave_s / warning_s / link_ms (fallback) and the event's label/mag/name/site_mode.
"""
import json
import re
from pathlib import Path

import datetime

def _iso_ns(s):
    """'2019-07-06T03:19:53.040Z' -> ns since the epoch (exact, no float)."""
    m = re.match(r"^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(?:Z|\+00:00)?$", s)
    if not m:
        raise ValueError(f"bad origin_time {s!r}")
    base = datetime.datetime.strptime(m.group(1), "%Y-%m-%dT%H:%M:%S").replace(tzinfo=datetime.timezone.utc)
    frac = (m.group(2) or "").ljust(9, "0")
    return int(base.timestamp()) * 1000000000 + int(frac or 0)


_STA = re.compile(r"^[A-Z0-9]{1,8}\.[A-Z0-9]{1,8}$")
_MODE = re.compile(r"^[a-z_]{1,15}$")


def _clean_name(s):
    s = "".join(ch if 0x20 <= ord(ch) <= 0x7E and ch not in ',"\\' else " " for ch in str(s))
    return " ".join(s.split())[:47].strip()


def event_conf_text(ev, link_delay_ms=0):
    lines = [f"# {ev['event_id']}: written by qs-corpus (event_conf.py); read by statusd at replay start"]
    t0 = int(ev["t0_ns"])
    origin = "none"
    if ev.get("origin_time"):
        off = _iso_ns(ev["origin_time"]) - t0
        off = int(round(off / 1e6)) * 1000000            # t0_ns went through a float: keep whole ms
        if off >= 0:
            origin = str(off)
    lines.append(f"origin_ns={origin}")
    ts = ev.get("t_strong_ns")
    lines.append(f"t_strong_ns={'none' if ts is None or ts < 0 else int(ts)}")
    st = ev.get("stations") or []
    if st:
        sid = f"{st[0].get('net', '')}.{st[0].get('sta', '')}"
        if _STA.match(sid):
            lines.append(f"site_station={sid}")
    if ev.get("expected") in ("stop", "no_stop"):
        lines.append(f"label={ev['expected']}")
    mag = ev.get("mag")
    lines.append(f"mag={'none' if mag is None or not -2 <= float(mag) <= 10 else format(float(mag), 'g')}")
    name = _clean_name((ev.get("site") or {}).get("name", ""))
    if name:
        lines.append(f"name={name}")
    mode = ev.get("site_mode")
    if isinstance(mode, str) and _MODE.match(mode):
        lines.append(f"site_mode={mode}")
    d = int(link_delay_ms or 0)
    if not 0 <= d <= 60000:
        raise ValueError(f"{ev['event_id']}: link_delay_ms {d} out of range")
    lines.append(f"link_delay_ms={d}")
    return "\n".join(lines) + "\n"


def write_event_conf(out_dir, ev, link_delay_ms=0):
    d = Path(out_dir) / ev["event_id"]
    tmp = d / "event.conf.tmp"
    tmp.write_text(event_conf_text(ev, link_delay_ms), newline="\n")
    tmp.replace(d / "event.conf")


def write_event_confs(out_dir, set_path=None):
    """(Re)write event.conf for every event of out_dir/manifest.json that has a directory there.
    link_delay_ms comes from the set file (the manifest does not keep it). Returns how many."""
    out_dir = Path(out_dir)
    manifest = json.loads((out_dir / "manifest.json").read_text())
    delays = {}
    if set_path:
        for e in json.loads(Path(set_path).read_text()).get("events", []):
            delays[e["event_id"]] = int(e.get("link_delay_ms", 0))
    n = 0
    for ev in manifest["events"]:
        if (out_dir / ev["event_id"]).is_dir():
            write_event_conf(out_dir, ev, delays.get(ev["event_id"], 0))
            n += 1
    return n

import argparse
import sys
from collections import Counter
from pathlib import Path

from .fetch import Fetcher
from .manifest import build_set


def main(argv=None):
    ap = argparse.ArgumentParser(prog="qs-corpus")
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build", help="fetch, convert, label and write .qsr files + manifest.json")
    b.add_argument("--set", required=True)
    b.add_argument("--out", default="out/")
    b.add_argument("--cache", default=None, help="default: <out>/cache")
    s = sub.add_parser("select", help="pick events from FDSN catalogs and write sets/*.json")
    s.add_argument("--sets-dir", default="sets")
    s.add_argument("--cache", default="out/cache")
    t = sub.add_parser("select-train", help="pick the forecaster training events (disjoint from validation/hero)")
    t.add_argument("--sets-dir", default="sets")
    t.add_argument("--cache", default="out/cache")
    t.add_argument("--max-events", type=int, default=150)
    f = sub.add_parser("filter-train", help="drop duplicate / validation-overlapping events from sets/train.json")
    f.add_argument("--sets-dir", default="sets")
    d = sub.add_parser("dedupe-sets", help="list (and with --apply remove) catalogue-duplicate events in hero/validation/train")
    d.add_argument("--sets-dir", default="sets")
    d.add_argument("--apply", action="store_true", help="drop the losing event from its sets/*.json")
    ec = sub.add_parser("event-conf", help="(re)write <out>/<event_id>/event.conf from <out>/manifest.json")
    ec.add_argument("--out", default="out/")
    ec.add_argument("--set", default=None, help="the set file the manifest was built from (link_delay_ms)")
    a = ap.parse_args(argv)
    if a.cmd == "build":
        out = Path(a.out)
        m = build_set(a.set, Fetcher(a.cache or out / "cache"), out)
        c = Counter(e["class"] for e in m["events"])
        stops = sum(1 for e in m["events"] if e["class"].startswith("local") and e["expected"] == "stop")
        print(f"events {len(m['events'])} {dict(c)}; local expected stop: {stops}; dropped {len(m['dropped'])}")
    elif a.cmd == "event-conf":
        from .event_conf import write_event_confs
        print(f"event.conf written for {write_event_confs(Path(a.out), a.set)} event(s) in {a.out}")
    elif a.cmd == "dedupe-sets":
        from .dedupe import dedupe_sets
        dedupe_sets(Path(a.sets_dir), apply=a.apply)
    elif a.cmd == "filter-train":
        from .select_train import filter_train_set
        filter_train_set(Path(a.sets_dir))
    elif a.cmd == "select-train":
        from .select_train import run_select_train
        run_select_train(Fetcher(a.cache), Path(a.sets_dir), max_events=a.max_events)
    else:
        from .select import run_select
        run_select(Fetcher(a.cache), Path(a.sets_dir))
    return 0


if __name__ == "__main__":
    sys.exit(main())

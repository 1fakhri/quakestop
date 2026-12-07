"""Train the escalation-only forecaster (xgboost) on the corpus training set and evaluate it.

Sample = one station record (the first 3 s after that station's own STA/LTA trigger -> 15 features);
target = log10 of THAT station's own horizontal PGA (cm/s^2) over the whole record, i.e. an on-site
prediction of the shaking at the triggering station. Training events are disjoint, by catalog event ID,
from sets/validation.json and sets/hero.json (asserted). Validation = local-class records of the
validation manifest, reported overall and stratified by site_mode.

    uv run python train.py [--train-manifest ../corpus/out/train/manifest.json]
"""
import argparse
import hashlib
import json
import math
from pathlib import Path

import numpy as np
import xgboost as xgb
from sklearn.model_selection import GroupKFold, GroupShuffleSplit

import features as F
from quakestop_corpus.convert import read_qsr
from quakestop_corpus.select_train import _reference_events, conflict

HERE = Path(__file__).resolve().parent
CORPUS = HERE.parent / "corpus"
OUT = HERE / "out"
SEED = 20241
MODEL_VERSION = "1"
PARAM_GRID = [dict(max_depth=d, n_estimators=n, learning_rate=lr) for d in (2, 3, 4) for n, lr in ((100, 0.05), (200, 0.05), (200, 0.1))]
STOP_MMI = 4.0
# The features must describe the same window as the label (the record's PGA): the trigger has to be the
# event's own P onset, not a coda / earlier-sequence trigger. Replay records start 30 s before origin.
PRE_S, VP_KMS = 30.0, 6.0
P_GATE_S = (-2.0, 10.0)   # accepted trigger time relative to the predicted P arrival (30 s + dist/6 km/s)


def worden_mmi(log10_pga):
    return 1.78 + 1.55 * log10_pga if log10_pga <= 1.57 else -1.60 + 3.70 * log10_pga


def load_records(manifest_path, classes=("local_stop", "local_no_stop")):
    """Features + labels for every station record of the manifest's local events.
    Returns (records, excluded); each excluded item has a reason: no_trigger, trigger_outside_p_window,
    no_distance (cannot gate), missing_file_or_pga (file missing or PGA <= 0)."""
    mp = Path(manifest_path)
    man = json.loads(mp.read_text())
    recs, excluded = [], []
    for ev in man["events"]:
        if ev["class"] not in classes:
            continue
        for st in ev["stations"]:
            who = {"event_id": ev["event_id"], "station": f"{st['net']}.{st['sta']}"}
            try:
                z = read_qsr(mp.parent / st["file"])["zne"][0]
            except FileNotFoundError:
                excluded.append({**who, "reason": "missing_file_or_pga"})
                continue
            if st["pga_cm_s2"] <= 0:
                excluded.append({**who, "reason": "missing_file_or_pga"})
                continue
            res = F.features_at(z)
            if res is None:
                excluded.append({**who, "reason": "no_trigger"})
                continue
            if st.get("dist_km") is None:
                excluded.append({**who, "reason": "no_distance"})
                continue
            t_trig = (res[0] + 1) / 100.0
            dt_p = t_trig - (PRE_S + st["dist_km"] / VP_KMS)
            if not P_GATE_S[0] <= dt_p <= P_GATE_S[1]:
                excluded.append({**who, "reason": "trigger_outside_p_window", "trigger_minus_p_s": round(dt_p, 1)})
                continue
            recs.append({**who, "site_mode": ev["site_mode"], "mag": ev["mag"], "trigger_idx": res[0],
                         "x": res[1], "pga": st["pga_cm_s2"], "y": math.log10(st["pga_cm_s2"])})
    return recs, excluded


def count_reasons(excluded):
    out = {}
    for e in excluded:
        out[e["reason"]] = out.get(e["reason"], 0) + 1
    return out


def _arr(recs):
    return (np.array([r["x"] for r in recs], dtype=np.float32), np.array([r["y"] for r in recs], dtype=np.float64))


def rmse(a, b):
    return float(np.sqrt(np.mean((np.asarray(a) - np.asarray(b)) ** 2)))


def mmi_agreement(y_true, y_pred):
    t = np.array([worden_mmi(v) >= STOP_MMI for v in y_true])
    p = np.array([worden_mmi(v) >= STOP_MMI for v in y_pred])
    n = len(t)
    return {"n": n, "label_stop": int(t.sum()), "pred_stop": int(p.sum()), "agree": float((t == p).mean()) if n else None,
            "tp": int((t & p).sum()), "fn": int((t & ~p).sum()), "fp": int((~t & p).sum()), "tn": int((~t & ~p).sum())}


def metrics(recs, model):
    X, y = _arr(recs)
    p = model.predict(X)
    return {"n": len(recs), "rmse_log10_pga": rmse(y, p), "mmi_ge4": mmi_agreement(y, p)}


def make(params):
    return xgb.XGBRegressor(objective="reg:squarederror", random_state=SEED, n_jobs=1, tree_method="hist",
                            subsample=1.0, colsample_bytree=1.0, min_child_weight=3, reg_lambda=1.0, **params)


def select_params(X, y, groups):
    """Group-k-fold CV on the given rows only (never sees the held-out split or the validation set)."""
    best = None
    for params in PARAM_GRID:
        errs = []
        for tr, te in GroupKFold(n_splits=5).split(X, y, groups):
            m = make(params).fit(X[tr], y[tr])
            errs.append(np.mean((m.predict(X[te]) - y[te]) ** 2))
        score = math.sqrt(float(np.mean(errs)))
        if best is None or score < best[0]:
            best = (score, params)
    return best


def training_hash(recs):
    h = hashlib.sha256()
    for r in sorted(recs, key=lambda r: (r["event_id"], r["station"])):
        h.update(f"{r['event_id']}|{r['station']}|{r['pga']:.3f}|".encode())
        h.update(np.round(r["x"], 5).astype(np.float32).tobytes())
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--train-manifest", default=str(CORPUS / "out" / "train" / "manifest.json"))
    ap.add_argument("--val-manifest", default=str(CORPUS / "out" / "manifest.json"))
    a = ap.parse_args()
    OUT.mkdir(exist_ok=True)

    tr_recs, tr_excl = load_records(a.train_manifest)
    va_recs, va_excl = load_records(a.val_manifest)
    # disjointness: not the same earthquake (origin +-2 s, +-0.1 deg), no overlapping record windows, no duplicates
    sets = CORPUS / "sets"
    train_events = json.loads((sets / "train.json").read_text())["events"]
    ref = _reference_events(sets)
    kept = []
    for e in train_events:
        why = conflict(e, kept, ref)
        assert why is None, f"training event {e['event_id']}: {why}"
        kept.append(e)
    assert not {r["event_id"] for r in tr_recs} & {r["event_id"] for r in va_recs}

    X, y = _arr(tr_recs)
    groups = np.array([r["event_id"] for r in tr_recs])
    # 1) held-out split of the training set (by event), model selection by CV inside the 80%
    gss = GroupShuffleSplit(n_splits=1, test_size=0.2, random_state=SEED)
    i_tr, i_ho = next(gss.split(X, y, groups))
    cv, params = select_params(X[i_tr], y[i_tr], groups[i_tr])
    m_split = make(params).fit(X[i_tr], y[i_tr])
    ho = [tr_recs[i] for i in i_ho]
    held_out = metrics(ho, m_split)
    base_ho = rmse(y[i_ho], np.full(len(i_ho), y[i_tr].mean()))
    # 2) final model: same hyper-parameters, refit on the whole training set
    model = make(params).fit(X, y)
    model.get_booster().save_model(str(OUT / "forecaster.xgb.json"))
    val = {"all": metrics(va_recs, model)}
    for mode in sorted({r["site_mode"] for r in va_recs}):
        val[mode] = metrics([r for r in va_recs if r["site_mode"] == mode], model)
    m_all = {"rmse_train_fit": rmse(y, model.predict(X))}
    trig = len(tr_recs)
    result = {
        "model_version": MODEL_VERSION, "seed": SEED, "params": params, "cv_rmse_inside_split": cv,
        "training_set": {"events": len({r["event_id"] for r in tr_recs}), "records": trig, "excluded": count_reasons(tr_excl), "p_gate_s": list(P_GATE_S),
                         "strong_records_pga_ge_27": int(sum(r["pga"] >= 27.0 for r in tr_recs)),
                         "mmi_ge4_records_pga_ge_27cms2": int(sum(worden_mmi(r["y"]) >= STOP_MMI for r in tr_recs)),
                         "by_site_mode": {m: sum(r["site_mode"] == m for r in tr_recs) for m in sorted({r["site_mode"] for r in tr_recs})},
                         "hash_sha256": training_hash(tr_recs)},
        "held_out_split": {**held_out, "events": len({r["event_id"] for r in ho}), "baseline_mean_rmse": base_ho},
        "validation": {**val, "excluded": count_reasons(va_excl), "excluded_records": va_excl},
        **m_all,
        "feature_names": F.FEATURE_NAMES,
        "feature_importance_gain": {k: float(v) for k, v in zip(F.FEATURE_NAMES, model.feature_importances_)},
    }
    (OUT / "train_result.json").write_text(json.dumps(result, indent=1))
    np.savez(OUT / "validation_features.npz", X=_arr(va_recs)[0], y=_arr(va_recs)[1])
    print(json.dumps({k: v for k, v in result.items() if k not in ("feature_importance_gain",)}, indent=1))


if __name__ == "__main__":
    main()

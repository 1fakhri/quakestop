"""Generate the static C tree table of the forecaster GBM, and its parity fixture.

    uv run python export_c.py

Reads model/out/forecaster.xgb.json (xgboost JSON model) and model/forecaster.meta.json, writes
    target/forecaster/gbm_model.h   constants: n_trees, depth, version, training-set and source hashes
    target/forecaster/gbm_model.c   const qs_gbm_nodes[] (flat, all trees) + qs_gbm_roots[]
    target/forecaster/tests/gbm_parity.txt   features + onnxruntime prediction per row (C99 hex floats):
        the 116 validation rows plus edge rows (x == threshold, x just below it, NaN in each feature,
        all-NaN, +-inf), so the C test checks xgboost's comparison and missing-value semantics too.

Why a table and not ONNX Runtime on the target: the forecaster runs on a safety box next to the
decision path; a fixed table walked by ~40 lines of C is deterministic, allocation-free and has a
bounded worst case (n_trees x depth comparisons), with no third-party runtime to port or certify.
The same model still runs under onnxruntime on the host, which is what the C walk is checked
against (|C - onnxruntime| <= 1e-5 on every fixture row).

Semantics (xgboost, float32): at a split node, x < threshold goes to the "yes" (left) child,
otherwise "no" (right); a NaN feature follows default_left. Leaf values are xgboost's
split_conditions at leaves. Prediction = base_score + sum of one leaf per tree (reg:squarederror,
identity link). Output is deterministic: no timestamps, so regeneration is byte-identical.
"""
import hashlib
import json
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

import features as F

HERE = Path(__file__).resolve().parent
OUT = HERE / "out"
TARGET = HERE.parent / "target"
MAX_DEPTH = 4          # the brief's limit; the table's own depth (meta params.max_depth) is checked below


@dataclass
class Table:
    n_feat: int
    n_trees: int
    max_depth: int
    base_score: np.float32
    feat: list = field(default_factory=list)       # -1 = leaf
    value: list = field(default_factory=list)      # float32 threshold (split) or leaf value
    yes: list = field(default_factory=list)        # absolute node index (x < threshold)
    no: list = field(default_factory=list)
    miss_left: list = field(default_factory=list)  # 1: NaN goes to "yes"
    roots: list = field(default_factory=list)


def sha256(path: Path) -> str:
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def _f32(x) -> np.float32:
    return np.float32(float(x))


def load_table(xgb_json: Path) -> Table:
    j = json.loads(Path(xgb_json).read_text())
    lr = j["learner"]
    assert lr["objective"]["name"] == "reg:squarederror", lr["objective"]
    mp = lr["learner_model_param"]
    assert mp["num_class"] == "0" and mp["num_target"] == "1"
    base = _f32(mp["base_score"].strip("[]"))
    model = lr["gradient_booster"]["model"]
    trees = model["trees"]
    t = Table(n_feat=int(mp["num_feature"]), n_trees=len(trees), max_depth=0, base_score=base)
    for tr in trees:
        assert not tr["categories_nodes"] and all(s == 0 for s in tr["split_type"]), "categorical splits unsupported"
        off = len(t.feat)
        t.roots.append(off)
        L, R = tr["left_children"], tr["right_children"]
        depth = [0] * len(L)
        for i in range(len(L)):
            leaf = L[i] == -1
            assert leaf == (R[i] == -1)
            t.feat.append(-1 if leaf else int(tr["split_indices"][i]))
            t.value.append(_f32(tr["split_conditions"][i]))
            t.yes.append(0 if leaf else off + L[i])
            t.no.append(0 if leaf else off + R[i])
            t.miss_left.append(0 if leaf else int(tr["default_left"][i]))
            if not leaf:
                assert L[i] > i and R[i] > i, "children must follow their parent"
                depth[L[i]] = depth[R[i]] = depth[i] + 1
                assert 0 <= t.feat[-1] < t.n_feat
        t.max_depth = max(t.max_depth, max(depth))
    assert t.max_depth <= MAX_DEPTH
    assert len(t.feat) < 65535, "node indices are uint16"
    return t


def walk(t: Table, X: np.ndarray) -> np.ndarray:
    """What target/forecaster/gbm.c does: float32 comparisons, a double accumulator, float32 out."""
    X = np.asarray(X, dtype=np.float32)
    out = np.empty(len(X), dtype=np.float32)
    for r, x in enumerate(X):
        acc = float(t.base_score)
        for root in t.roots:
            n = root
            for _ in range(t.max_depth + 1):
                if t.feat[n] < 0:
                    acc += float(t.value[n])
                    break
                v = x[t.feat[n]]
                if np.isnan(v):
                    n = t.yes[n] if t.miss_left[n] else t.no[n]
                else:
                    n = t.yes[n] if v < t.value[n] else t.no[n]
            else:
                raise AssertionError("tree deeper than max_depth")
        out[r] = np.float32(acc)
    return out


def parity_rows(Xval: np.ndarray, t: Table) -> np.ndarray:
    """Validation rows plus deterministic edge rows."""
    Xval = np.asarray(Xval, dtype=np.float32)
    n = len(Xval)
    rows = [r for r in Xval]
    splits = [i for i in range(len(t.feat)) if t.feat[i] >= 0]
    for k, i in enumerate(splits[::max(1, len(splits) // 32)][:32]):
        r = Xval[k % n].copy()
        r[t.feat[i]] = t.value[i]                                         # equal: goes "no"
        rows.append(r)
        r = Xval[(k + 1) % n].copy()
        r[t.feat[i]] = np.nextafter(t.value[i], np.float32(-np.inf))      # just below: goes "yes"
        rows.append(r)
    for j in range(t.n_feat):
        r = Xval[(3 * j) % n].copy()
        r[j] = np.nan
        rows.append(r)
    rows.append(np.full(t.n_feat, np.nan, dtype=np.float32))
    rows.append(np.full(t.n_feat, np.inf, dtype=np.float32))
    rows.append(np.full(t.n_feat, -np.inf, dtype=np.float32))
    r = Xval[0].copy(); r[14] = np.inf; r[12] = -np.inf; r[0] = np.nan
    rows.append(r)
    return np.array(rows, dtype=np.float32)


def onnxruntime_predict(onnx_path: Path, X: np.ndarray) -> np.ndarray:
    import onnxruntime as ort
    sess = ort.InferenceSession(str(onnx_path), providers=["CPUExecutionProvider"])
    return sess.run(None, {"features": np.asarray(X, dtype=np.float32)})[0].ravel().astype(np.float32)


def _short_hex(x: float) -> str:
    m, e = x.hex().split("p")
    if "." in m:
        m = m.rstrip("0").rstrip(".")
    return m + "p" + e


def _hex(x) -> str:
    x = float(np.float32(x))
    if np.isnan(x):
        return "nan"
    if np.isinf(x):
        return "inf" if x > 0 else "-inf"
    return _short_hex(x)


def _c_float(x) -> str:
    x = float(np.float32(x))
    return _short_hex(x) + "f" if x != 0 else "0.0f"


def write_fixture(path: Path, X: np.ndarray, y: np.ndarray, src_sha: str):
    import onnxruntime as ort
    lines = ["# QuakeStop GBM parity fixture (generated by model/export_c.py; do not edit)",
             "# per row: 15 features (meta feature_order) then the onnxruntime prediction; C99 hex floats",
             f"# source_sha256 {src_sha}",
             f"# onnxruntime {ort.__version__}",
             f"# rows {len(X)}"]
    for x, p in zip(X, y):
        lines.append(" ".join(_hex(v) for v in x) + " " + _hex(p))
    Path(path).write_text("\n".join(lines) + "\n", newline="\n")


def read_fixture(path: Path):
    header, X, y = {}, [], []
    for line in Path(path).read_text().splitlines():
        if line.startswith("#"):
            parts = line[1:].split()
            if len(parts) == 2:
                header[parts[0]] = parts[1]
            continue
        v = [float.fromhex(s) if s.startswith(("0x", "-0x")) else float(s) for s in line.split()]
        X.append(v[:-1]); y.append(v[-1])
    return np.array(X, dtype=np.float32), np.array(y, dtype=np.float32), header


def generate(out_dir: Path = TARGET / "forecaster", fixture_path: Path = TARGET / "forecaster" / "tests" / "gbm_parity.txt"):
    meta = json.loads((HERE / "forecaster.meta.json").read_text())
    assert meta["feature_order"] == F.FEATURE_NAMES, "feature order differs from features.py / qs_features.h"
    src = OUT / "forecaster.xgb.json"
    t = load_table(src)
    depth = int(meta["params"]["max_depth"])
    assert t.max_depth <= depth <= MAX_DEPTH and t.n_trees == int(meta["n_trees"]) and t.n_feat == F.N_FEAT
    src_sha = sha256(src)
    train_sha = meta["training_set"]["hash_sha256"]
    version = int(meta["version"])
    rmse = meta["validation_rmse_log10_pga"]["all"]
    xgb_ver = meta["versions"]["xgboost"]
    gen = "GENERATED by model/export_c.py from model/out/forecaster.xgb.json -- do not edit.\n" \
          " * Regenerate: cd model && uv run python export_c.py (byte-identical for the same model)."
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    h = f"""/* {gen}
 * Forecaster GBM (xgboost {xgb_ver}, reg:squarederror) as a static, read-only tree table: model version
 * {version}, {t.n_trees} trees of depth <= {depth}, {len(t.feat)} nodes. Output: log10 site PGA (cm/s^2) =
 * base_score + one leaf per tree. Training set sha256 {train_sha[:16]}...,
 * validation RMSE {rmse:.3f} log10 PGA (n {meta['validation_n']['all']}). Feature order (qs_features.h):
 *   {', '.join(F.FEATURE_NAMES[:5])},
 *   {', '.join(F.FEATURE_NAMES[5:10])},
 *   {', '.join(F.FEATURE_NAMES[10:])}
 * The evaluator and its bounds: target/forecaster/gbm.h. */
#ifndef QS_GBM_MODEL_H
#define QS_GBM_MODEL_H
#define QS_GBM_N_FEAT          {t.n_feat}
#define QS_GBM_N_TREES         {t.n_trees}
#define QS_GBM_N_NODES         {len(t.feat)}
#define QS_GBM_MAX_DEPTH       {depth}
#define QS_GBM_VERSION         {version}
#define QS_GBM_TRAINING_SHA256 "{train_sha}"
#define QS_GBM_SOURCE_SHA256   "{src_sha}"
#define QS_GBM_BASE_SCORE      {_c_float(t.base_score)}
#endif
"""
    rows = []
    for k, root in enumerate(t.roots):
        end = t.roots[k + 1] if k + 1 < len(t.roots) else len(t.feat)
        rows.append(f"    /* tree {k} */")
        for i in range(root, end):
            rows.append(f"    {{ {t.feat[i]:3d}, {t.yes[i]:4d}, {t.no[i]:4d}, {t.miss_left[i]}, {_c_float(t.value[i])} }},")
    roots = ",".join(("\n    " if k % 12 == 0 else " ") + str(r) for k, r in enumerate(t.roots))
    c = f"""/* {gen}
 * Node: {{ feature (-1 = leaf), yes (x < value), no, NaN goes yes, value (threshold or leaf, float32) }}. */
#include "gbm.h"

const qs_gbm_node_t qs_gbm_nodes[QS_GBM_N_NODES] = {{
{chr(10).join(rows)}
}};

const uint16_t qs_gbm_roots[QS_GBM_N_TREES] = {{{roots}
}};
"""
    (out_dir / "gbm_model.h").write_text(h, newline="\n")
    (out_dir / "gbm_model.c").write_text(c, newline="\n")
    X = parity_rows(np.load(OUT / "validation_features.npz")["X"], t)
    y = onnxruntime_predict(OUT / "forecaster.onnx", X)
    Path(fixture_path).parent.mkdir(parents=True, exist_ok=True)
    write_fixture(fixture_path, X, y, src_sha)
    p_c = walk(t, X)
    err = float(np.max(np.abs(p_c.astype(np.float64) - y.astype(np.float64))))
    print(f"wrote {out_dir / 'gbm_model.c'} ({len(t.feat)} nodes, {t.n_trees} trees, depth {t.max_depth}); "
          f"fixture {len(X)} rows; max |table walk - onnxruntime| = {err:.2e}")
    return err


if __name__ == "__main__":
    generate()

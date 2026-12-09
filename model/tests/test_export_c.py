"""The C tree table (model/export_c.py -> target/forecaster/gbm_model.{c,h}) and its parity fixture.

- the committed table is exactly what the generator makes from model/out/forecaster.xgb.json;
- a float32 emulation of the C walk (x < threshold goes left, NaN follows the default direction)
  matches onnxruntime within 1e-5 on the validation features and the edge rows;
- onnxruntime and xgboost agree on the edge rows too (NaN / threshold-equality semantics);
- the committed fixture holds the current onnxruntime predictions;
- the host-built C evaluator (target test_forecaster) passes the fixture parity check.
"""
from pathlib import Path

import numpy as np
import pytest

import export_c as E

HERE = Path(__file__).resolve().parents[1]
OUT = HERE / "out"
TARGET = HERE.parent / "target"
TOL = 1e-5

need_model = pytest.mark.skipif(not (OUT / "forecaster.xgb.json").exists() or not (OUT / "forecaster.onnx").exists(),
                                reason="model/out not built (uv run python train.py && uv run python export_onnx.py)")


@need_model
def test_committed_table_is_generated(tmp_path):
    E.generate(out_dir=tmp_path, fixture_path=tmp_path / "gbm_parity.txt")
    for name in ("gbm_model.c", "gbm_model.h"):
        assert (tmp_path / name).read_bytes() == (TARGET / "forecaster" / name).read_bytes(), name
    assert (tmp_path / "gbm_parity.txt").read_bytes() == (TARGET / "forecaster" / "tests" / "gbm_parity.txt").read_bytes()


@need_model
def test_table_walk_matches_onnxruntime():
    t = E.load_table(OUT / "forecaster.xgb.json")
    assert t.n_trees == 200 and t.max_depth <= E.MAX_DEPTH and t.n_feat == 15
    X = E.parity_rows(np.load(OUT / "validation_features.npz")["X"], t)
    p_c = E.walk(t, X)
    p_ort = E.onnxruntime_predict(OUT / "forecaster.onnx", X)
    err = np.abs(p_c.astype(np.float64) - p_ort.astype(np.float64))
    assert np.all(err <= TOL), float(err.max())


@need_model
def test_onnxruntime_agrees_with_xgboost_on_edge_rows():
    import xgboost as xgb
    t = E.load_table(OUT / "forecaster.xgb.json")
    X = E.parity_rows(np.load(OUT / "validation_features.npz")["X"], t)
    assert np.isnan(X).any() and np.isinf(X).any()
    reg = xgb.XGBRegressor()
    reg.load_model(str(OUT / "forecaster.xgb.json"))
    p_x = reg.predict(X)
    p_ort = E.onnxruntime_predict(OUT / "forecaster.onnx", X)
    assert float(np.max(np.abs(p_x - p_ort))) <= TOL


@need_model
def test_fixture_holds_onnxruntime_predictions():
    X, y, header = E.read_fixture(TARGET / "forecaster" / "tests" / "gbm_parity.txt")
    assert header["source_sha256"] == E.sha256(OUT / "forecaster.xgb.json")
    p_ort = E.onnxruntime_predict(OUT / "forecaster.onnx", X)
    assert np.array_equal(p_ort.astype(np.float32), y.astype(np.float32))


def test_c_evaluator_parity(c_test_forecaster):
    out = c_test_forecaster()
    assert "ok   gbm_parity_vs_onnxruntime" in out, out

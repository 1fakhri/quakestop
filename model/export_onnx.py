"""Export the trained booster to ONNX (onnxmltools), verify onnxruntime == xgboost on the validation
features (1e-5) and write the committed JSON sidecar model/forecaster.meta.json.

    uv run python export_onnx.py
"""
import json
from pathlib import Path

import numpy as np
import onnx
import onnxmltools
import onnxruntime as ort
import xgboost as xgb
from onnxmltools.convert.common.data_types import FloatTensorType

import features as F

HERE = Path(__file__).resolve().parent
OUT = HERE / "out"
TOL = 1e-5


def main():
    res = json.loads((OUT / "train_result.json").read_text())
    booster = xgb.Booster()
    booster.load_model(str(OUT / "forecaster.xgb.json"))
    reg = xgb.XGBRegressor()
    reg.load_model(str(OUT / "forecaster.xgb.json"))
    onx = onnxmltools.convert_xgboost(reg, initial_types=[("features", FloatTensorType([None, F.N_FEAT]))], target_opset=15)
    (OUT / "forecaster.onnx").write_bytes(onx.SerializeToString())
    val = np.load(OUT / "validation_features.npz")
    X = val["X"]
    sess = ort.InferenceSession(str(OUT / "forecaster.onnx"), providers=["CPUExecutionProvider"])
    p_onnx = sess.run(None, {"features": X})[0].ravel()
    p_xgb = reg.predict(X)
    err = float(np.max(np.abs(p_onnx - p_xgb)))
    assert err <= TOL, f"onnxruntime vs xgboost max abs diff {err} > {TOL}"
    n_trees = len(booster.get_dump())
    meta = {
        "model": "escalation-only GBM (xgboost) predicting log10(site PGA cm/s^2)",
        "version": res["model_version"],
        "input": {"name": "features", "dtype": "float32", "shape": [None, F.N_FEAT]},
        "output": "log10 PGA in cm/s^2 (float32 [N,1]); MMI via Worden 2012 (qs_mmi_from_pga)",
        "feature_order": F.FEATURE_NAMES,
        "feature_units": "Pd cm, Pv cm/s, Pa cm/s^2, tau_c s, CAV cm/s; log10 with floor 1e-9; see target/include/qs_features.h",
        "n_trees": n_trees, "params": res["params"], "seed": res["seed"],
        "training_set": res["training_set"],
        "validation_rmse_log10_pga": {k: res["validation"][k]["rmse_log10_pga"] for k in res["validation"] if isinstance(res["validation"][k], dict) and "rmse_log10_pga" in res["validation"][k]},
        "validation_n": {k: res["validation"][k]["n"] for k in res["validation"] if isinstance(res["validation"][k], dict) and "n" in res["validation"][k]},
        "held_out_rmse_log10_pga": res["held_out_split"]["rmse_log10_pga"],
        "held_out_mmi_ge4": res["held_out_split"]["mmi_ge4"],
        "validation_excluded": res["validation"]["excluded"],
        "validation_mmi_ge4": {k: res["validation"][k]["mmi_ge4"] for k in res["validation"] if isinstance(res["validation"][k], dict) and "mmi_ge4" in res["validation"][k]},
        "onnx_vs_xgboost_max_abs_diff_on_validation": err,
        "versions": {"xgboost": xgb.__version__, "onnx": onnx.__version__, "onnxmltools": onnxmltools.__version__,
                     "onnxruntime": ort.__version__},
        "onnx_opset": 15,
    }
    (HERE / "forecaster.meta.json").write_text(json.dumps(meta, indent=1) + "\n")
    print(f"exported {OUT / 'forecaster.onnx'}; trees {n_trees}; max |onnx - xgb| = {err:.2e}")


if __name__ == "__main__":
    main()

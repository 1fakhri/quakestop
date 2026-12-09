import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
TARGET = ROOT / "target"
HELPER = TARGET / "build" / "host" / "features_helper"


def _wsl_path(p: Path) -> str:
    s = p.resolve().as_posix()
    return f"/mnt/{s[0].lower()}{s[2:]}" if len(s) > 1 and s[1] == ":" else s


class Helper:
    """Runs the host-built C features_helper (gcc natively, or inside WSL on Windows)."""

    def __init__(self, mode):
        self.mode = mode

    def _run(self, cmd):
        return subprocess.run(cmd, capture_output=True, timeout=300)

    def build(self):
        if self.mode == "wsl":
            cmd = ["wsl.exe", "-d", "qnx-ubuntu", "-u", "root", "--", "make", "-C", _wsl_path(TARGET),
                   "HOST=1", "features_helper"]
        else:
            cmd = ["make", "-C", str(TARGET), "HOST=1", "features_helper"]
        r = self._run(cmd)
        if r.returncode != 0:
            raise RuntimeError(r.stdout.replace(b"\0", b"").decode() + r.stderr.replace(b"\0", b"").decode())

    def features(self, path: Path, trig_idx=None):
        arg = [] if trig_idx is None else [str(trig_idx)]
        if self.mode == "wsl":
            cmd = ["wsl.exe", "-d", "qnx-ubuntu", "-u", "root", "--", _wsl_path(HELPER), _wsl_path(path), *arg]
        else:
            cmd = [str(HELPER), str(path), *arg]
        r = self._run(cmd)
        out = r.stdout.replace(b"\0", b"").decode().split("\n")
        if r.returncode != 0 or len(out) < 2:
            raise RuntimeError(f"helper rc={r.returncode}: {out} {r.stderr[:200]!r}")
        trig = int(out[0].split()[1])
        return trig, [float(x) for x in out[1].split()]


@pytest.fixture(scope="session")
def c_helper():
    if shutil.which("wsl.exe"):
        h = Helper("wsl")
    elif shutil.which("gcc") and shutil.which("make"):
        h = Helper("native")
    else:
        pytest.skip("neither wsl.exe nor gcc+make available: cannot build the host C helper")
    h.build()
    return h


@pytest.fixture(scope="session")
def c_test_forecaster():
    """Builds target/build/host/test_forecaster and returns a runner for the GBM parity part
    (fixture only, no corpus): returns its stdout; fails on a nonzero exit."""
    fixture = TARGET / "forecaster" / "tests" / "gbm_parity.txt"
    exe = TARGET / "build" / "host" / "test_forecaster"
    if shutil.which("wsl.exe"):
        build = ["wsl.exe", "-d", "qnx-ubuntu", "-u", "root", "--", "make", "-C", _wsl_path(TARGET), "HOST=1",
                 "test_forecaster_bin"]
        run = ["wsl.exe", "-d", "qnx-ubuntu", "-u", "root", "--", _wsl_path(exe), _wsl_path(fixture)]
    elif shutil.which("gcc") and shutil.which("make"):
        build = ["make", "-C", str(TARGET), "HOST=1", "test_forecaster_bin"]
        run = [str(exe), str(fixture)]
    else:
        pytest.skip("neither wsl.exe nor gcc+make available: cannot build the host C test")
    r = subprocess.run(build, capture_output=True, timeout=600)
    if r.returncode != 0:
        raise RuntimeError(r.stdout.replace(b"\0", b"").decode() + r.stderr.replace(b"\0", b"").decode())

    def go():
        r = subprocess.run(run, capture_output=True, timeout=300)
        out = r.stdout.replace(b"\0", b"").decode()
        assert r.returncode == 0, out + r.stderr.replace(b"\0", b"").decode()
        return out
    return go

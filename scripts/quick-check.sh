#!/usr/bin/env bash
# Reviewer quick check. No QNX SDP, no QEMU, no target.
#   scripts/quick-check.sh          build the portable C cores with gcc and replay the 73 validation
#                                   events through the same detector and forecaster code that runs on
#                                   QNX, then print the confusion counts next to the QNX run's
#   scripts/quick-check.sh --save   also write the full log to evidence/host/quick-check-<UTC>.log
#   --rebuild                       rebuild every host object (make -B) instead of only what changed
# Needs gcc and make (in WSL from Git Bash on Windows, like `scripts/build-target.sh host`), and the
# validation recordings in corpus/out (README, "Run it", step 4:
#   cd corpus && uv run qs-corpus build --set sets/validation.json --out out/).
# Environment:
#   QS_WSL_DIST  WSL distro used from Git Bash   (default qnx-ubuntu)
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
DIST="${QS_WSL_DIST:-qnx-ubuntu}"

on_windows() { case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) return 0 ;; *) return 1 ;; esac; }

# /c/Coding_Projects/... (Git Bash) or C:/... -> /mnt/c/... (WSL)
wsl_path() {
  local p; p="$(cd "$1" && pwd -W 2>/dev/null || pwd)"
  p="${p//\\//}"
  local drive="${p:0:1}"
  echo "/mnt/${drive,,}${p:2}"
}

if on_windows; then
  MSYS_NO_PATHCONV=1 wsl.exe -d "$DIST" -u root -- bash "$(wsl_path "$HERE")/scripts/quick-check.sh" "$@" | tr -d '\0'
  exit "${PIPESTATUS[0]}"
fi

SAVE=0
MAKE_B=()
for a in "$@"; do
  case "$a" in
    --save) SAVE=1 ;;
    --rebuild) MAKE_B=(-B) ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "usage: $0 [--save] [--rebuild]" >&2; exit 2 ;;
  esac
done

TARGET="$HERE/target"
CORPUS="$HERE/corpus/out"
QNX_RUN="$HERE/evidence/validation/run-mxk9dw4f-b7323c.json"
OUT="$TARGET/build/host"
LOG="$OUT/quick-check.log"

for t in gcc make awk; do
  command -v "$t" >/dev/null || { echo "quick-check: $t not found (install build-essential)" >&2; exit 2; }
done
if [ ! -f "$CORPUS/manifest.json" ]; then
  echo "quick-check: $CORPUS/manifest.json missing. Fetch the validation recordings first:" >&2
  echo "  cd corpus && uv run qs-corpus build --set sets/validation.json --out out/" >&2
  exit 2
fi

mkdir -p "$OUT"
commit="$(git -c safe.directory='*' -C "$HERE" rev-parse --short HEAD 2>/dev/null || echo unknown)"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"

run() {
  echo "== QuakeStop quick check (host, no QNX SDP) =="
  echo "date $stamp · commit $commit · $(gcc --version | head -n1) · $(uname -sm)"
  echo
  echo "== Build the portable C cores (gcc, -Werror) =="
  make -C "$TARGET" "${MAKE_B[@]}" HOST=1 all
  echo
  cd "$TARGET"
  echo "== test_detector ../corpus/out =="
  "$OUT/test_detector" ../corpus/out
  echo
  echo "== test_forecaster forecaster/tests/gbm_parity.txt ../corpus/out =="
  "$OUT/test_forecaster" forecaster/tests/gbm_parity.txt ../corpus/out
}

set +e
run 2>&1 | tee "$LOG"
rc=${PIPESTATUS[0]}
set -e

# The counts: test_detector's validation_confusion_table is the validation set in dense mode (the
# detector alone; its table is the last one printed before that test's result line). test_forecaster
# prints the detector alone and the detector with the forecaster's escalation.
counts() { sed -E 's/.*TP=([0-9]+) FN=([0-9]+) FP=([0-9]+) TN=([0-9]+).*/\1 \2 \3 \4/'; }
det_line="$(awk '/stop vs no_stop: TP=/ {l=$0} /^(ok|FAIL)[[:space:]]+validation_confusion_table$/ {print l; exit}' "$LOG")"
det="$(printf '%s\n' "$det_line" | grep 'TP=' | counts || true)"
missing="$(printf '%s\n' "$det_line" | grep 'missing on disk' | sed -E 's/.*missing on disk: ([0-9]+).*/\1/' || true)"
fc_alone="$(grep -m1 'detector alone: *TP=' "$LOG" | counts || true)"
fc_with="$(grep -m1 'with the forecaster: *TP=' "$LOG" | counts || true)"
# The QNX run's counts, from its per-event results (expected / got).
qnx="$(awk -F'"' '/"expected":/ {e=$4} /"got":/ {g=$4;
        if (e=="stop") { if (g=="stop") tp++; else fn++ } else { if (g=="stop") fp++; else tn++ } }
      END { printf "%d %d %d %d", tp, fn, fp, tn }' "$QNX_RUN" 2>/dev/null || true)"

row() { printf '  %-34s %4s %4s %4s %4s%s\n' "$1" $2 "${3:+  $3}"; }
{
  echo
  echo "== Validation, 73 real events, dense mode (2 of 3 stations vote) =="
  printf '  %-34s %4s %4s %4s %4s\n' "" TP FN FP TN
  row "detector alone (host)" "${det:-- - - -}"
  row "with the forecaster (host)" "${fc_with:-- - - -}"
  row "with the forecaster (QNX 8.0 run)" "${qnx:-- - - -}" "evidence/validation/$(basename "$QNX_RUN")"
  echo "  events missing on disk: ${missing:-?}"
  ok=1
  [ "$rc" -eq 0 ] || { echo "  host tests: FAILED (exit $rc; see the log above)"; ok=0; }
  [ -n "$det" ] && [ "$det" = "$fc_alone" ] || { echo "  the two host tests disagree on the detector alone"; ok=0; }
  [ "${missing:-1}" = 0 ] || { echo "  some validation recordings are missing from corpus/out"; ok=0; }
  if [ -n "$fc_with" ] && [ "$fc_with" = "$qnx" ]; then echo "  host = QNX: same counts"
  else echo "  host = QNX: DIFFERENT"; ok=0; fi
  if [ "$ok" = 1 ]; then echo "QUICK CHECK OK $commit"; else echo "QUICK CHECK FAILED $commit"; fi
} | tee -a "$LOG"

if [ "$SAVE" = 1 ]; then
  mkdir -p "$HERE/evidence/host"
  cp "$LOG" "$HERE/evidence/host/quick-check-$stamp.log"
  echo "log: evidence/host/quick-check-$stamp.log"
fi
grep -q '^QUICK CHECK OK' "$LOG"

#!/usr/bin/env bash
# QuakeStop end-to-end smoke test, host side (Git Bash on Windows; or Linux as root with the `qnx` ssh alias).
# Nothing is mocked: every check runs against the QNX 8.0 target in QEMU.
#   0. preflight: app/.env has a real QS_TOKEN, node + pnpm + console dependencies
#   1. builds: the QNX binaries (scripts/build-target.sh qnx, qcc -Werror) and the console's production
#      build (pnpm build)
#   2. run-quakestop.sh stop --host-only, then run-quakestop.sh --deploy --no-start --no-console (the deploy
#      stops the target's supervisor first): QEMU started if it
#      is not running, SSH checked (fails fast, naming the fix), the build and the fixtures deployed
#   3. on the target, with QuakeStop stopped: sh /data/quakestop/tests/target_smoke.sh (sections 1-6 by
#      default: station_rm, detector, assets, statusd, supervisor + drills, forecaster; about 30 min)
#   4. run-quakestop.sh --no-deploy: the supervisor on the target, then the bridge and the console
#      (production build) on 127.0.0.1
#   5. node scripts/smoke-api.mjs, through the console API (POST /api/commands, /ws, GET /api/events):
#      replay hero-ridgecrest-38457511 -> decision level 2, at least one train at 0 km/h, the budget
#      stored with the event; replay hero-napa-72282711 -> no stop (its label); drill all -> pass with
#      the same decision as the clean baseline
#   6. last line: SMOKE OK <commit> (git describe --always --dirty), or SMOKE FAILED <commit>: <step>
# The stop event is Ridgecrest, not Napa: Napa is the no-stop fixture (label no_stop, measured site MMI 2.84;
# host tests: level 1 at est MMI 3.88 against mmi_stop 4.0; README "Results"), so it is replayed as the
# no-stop check.
# Usage: scripts/smoke.sh [--no-build] [--sections "1 2 3 4 5 6" | --no-target-tests] [--no-drill]
# Environment: as run-quakestop.sh (QS_WSL_DIST, QS_SSH_HOST, QS_CONSOLE_PORT, QS_BRIDGE_PORT), and
#   QS_SMOKE_STOP_EVENT (hero-ridgecrest-38457511), QS_SMOKE_NOSTOP_EVENT (hero-napa-72282711).
# Logs: target/build/smoke/<UTC time>/ (gitignored). The token is never printed.
set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
envval() {   # as run-quakestop.sh: the environment, else app/.env, else the default (never QS_TOKEN)
  local v="${!1:-}"
  if [ -z "$v" ] && [ -f "$HERE/.env" ]; then v="$(sed -n "s/^$1=\([^[:space:]]*\).*/\1/p" "$HERE/.env" | head -n 1)"; fi
  printf '%s' "${v:-$2}"
}
DIST="$(envval QS_WSL_DIST qnx-ubuntu)"
SSH_HOST="$(envval QS_SSH_HOST qnx)"
STOP_EV="${QS_SMOKE_STOP_EVENT:-hero-ridgecrest-38457511}"
NOSTOP_EV="${QS_SMOKE_NOSTOP_EVENT-hero-napa-72282711}"
DEST=/data/quakestop

BUILD=1 SECTIONS="1 2 3 4 5 6" DRILL=all
while [ $# -gt 0 ]; do
  case "$1" in
    --no-build) BUILD=0 ;;
    --sections) [ $# -ge 2 ] && [ -n "$2" ] || { echo "smoke: --sections needs a value, e.g. --sections \"1 2 3\"" >&2; exit 2; }
                shift; SECTIONS="$1" ;;
    --no-target-tests) SECTIONS="" ;;
    --no-drill) DRILL="" ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "smoke: unknown argument $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done
[[ "$SECTIONS" =~ ^[1-6\ ]*$ ]] || { echo "smoke: --sections takes digits 1-6" >&2; exit 2; }

COMMIT="$(git -C "$HERE" describe --always --dirty --abbrev=7 2>/dev/null || echo unknown)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
LOG="$HERE/target/build/smoke/$STAMP"
mkdir -p "$LOG"
T_START=$(date +%s)
STEP="preflight"

say()  { printf '%s\n' "$*"; }
step() { STEP="$1"; say ""; say "== smoke: $1  ($(( $(date +%s) - T_START )) s)"; }
DONE=0
die()  { say "smoke: $*" >&2; say "logs: $LOG"; say "SMOKE FAILED $COMMIT: $STEP"; DONE=1; exit 1; }
# any other exit (set -e, a signal) still ends with the verdict line
on_exit() { local rc=$?; [ "$DONE" -eq 1 ] && return; say ""; say "smoke: stopped (exit $rc) during: $STEP"; say "logs: $LOG"; say "SMOKE FAILED $COMMIT: $STEP"; }
trap on_exit EXIT
trap 'exit 130' INT TERM

on_windows() { case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) return 0 ;; *) return 1 ;; esac; }
# tssh <command>: run a command on the target (from WSL as root on Windows: the key is root's there)
# tssh <command> [ssh option ...]
tssh() {
  local cmd="$1"; shift
  if on_windows; then
    MSYS_NO_PATHCONV=1 wsl.exe -d "$DIST" -u root -- ssh -o BatchMode=yes -o ServerAliveInterval=15 "$@" "$SSH_HOST" "$cmd"
  else
    ssh -o BatchMode=yes -o ServerAliveInterval=15 "$@" "$SSH_HOST" "$cmd"
  fi
}
listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

# ------------------------------------------------------------------ 0. preflight
step "preflight (commit $COMMIT, logs target/build/smoke/$STAMP)"
# L1: run-quakestop.sh (step 2) generates QS_TOKEN when it is missing; one that is there must be 32+ hex characters
if [ -f "$HERE/.env" ] && grep -q '^QS_TOKEN=..' "$HERE/.env" && ! grep -q '^QS_TOKEN=replace-with' "$HERE/.env"; then
  grep -Eq '^QS_TOKEN=[0-9a-fA-F]{32,256}[[:space:]]*$' "$HERE/.env" \
    || die "app/.env's QS_TOKEN is not at least 32 hex characters: delete the QS_TOKEN line; run-quakestop.sh generates and deploys a new one"
fi
command -v node >/dev/null 2>&1 || die "node not found: install Node 22+"
command -v pnpm >/dev/null 2>&1 || die "pnpm not found: install pnpm, then: cd console && pnpm install"
[ -d "$HERE/console/node_modules" ] || die "console dependencies missing: cd console && pnpm install"
if ! on_windows && [ "$(id -u)" -ne 0 ]; then die "on Linux run as root (QEMU and the ssh key are root's), or from Git Bash on Windows"; fi
say "  .env QS_TOKEN checked (not shown; generated at deploy when missing); node $(node -v); pnpm $(pnpm -v)"
# the ports: free, or held by the bridge/console run-quakestop.sh started (step 2 stops those, then
# checks again that both are free)
for pp in "console:$(envval QS_CONSOLE_PORT 4310)" "bridge:$(envval QS_BRIDGE_PORT 4311)"; do
  name="${pp%%:*}" p="${pp#*:}"
  if listening "$p" && [ ! -f "$HERE/console/.run/$name.pid" ]; then
    die "127.0.0.1:$p ($name port) is in use by a process run-quakestop.sh did not start: stop it, then run the smoke again"
  fi
done

# ------------------------------------------------------------------ 1. builds
if [ $BUILD -eq 1 ]; then
  step "build: QNX binaries (qcc) and the console production build"
  if on_windows || [ -n "${QS_QNX_ENV:-}" ]; then
    bash "$HERE/scripts/build-target.sh" qnx >"$LOG/build-qnx.log" 2>&1 || { tail -n 20 "$LOG/build-qnx.log"; die "QNX build failed (log build-qnx.log)"; }
    say "  qcc: ok ($(grep -c '^qcc ' "$LOG/build-qnx.log" || true) compile/link steps; nothing to do if 0)"
  else
    say "  qcc: skipped (no QS_QNX_ENV on Linux): using target/build/qnx as built"
  fi
  ( cd "$HERE/console" && pnpm build ) >"$LOG/build-console.log" 2>&1 || { tail -n 30 "$LOG/build-console.log"; die "console production build failed (log build-console.log)"; }
  say "  console: production build ok (console/.next/BUILD_ID $(cat "$HERE/console/.next/BUILD_ID"))"
fi
[ -f "$HERE/target/build/qnx/supervisor" ] || die "no QNX build in target/build/qnx: run scripts/build-target.sh qnx"
[ -f "$HERE/console/.next/BUILD_ID" ] || die "no console production build: cd console && pnpm build (or drop --no-build)"

# ------------------------------------------------------------------ 2. target: QEMU, SSH, deploy
step "target: stop, QEMU, SSH, deploy"
set +e
# host side only: the deploy below stops the target's supervisor itself, so SSH is tried once per smoke
bash "$HERE/scripts/run-quakestop.sh" stop --host-only 2>&1 | tee "$LOG/stop.log"
# a pid file is no proof: a stale one (or one run-quakestop no longer owns, which it leaves alone) must
# not let a foreign listener through. After the stop both ports must be free. stop sends TERM and
# returns; the bridge and console close their sockets asynchronously, so each port gets about 5 s.
for pp in "console:$(envval QS_CONSOLE_PORT 4310)" "bridge:$(envval QS_BRIDGE_PORT 4311)"; do
  name="${pp%%:*}" p="${pp#*:}"
  n=0
  while listening "$p" && [ $n -lt 10 ]; do sleep 0.5; n=$((n + 1)); done
  if listening "$p"; then
    set -e
    die "127.0.0.1:$p ($name port) is still in use after stopping run-quakestop.sh's processes: something else holds it; stop it, then run the smoke again"
  fi
done
bash "$HERE/scripts/run-quakestop.sh" --deploy --no-start --no-console 2>&1 | tee "$LOG/target-up.log"
rc=${PIPESTATUS[0]}
set -e
if [ "$rc" -ne 0 ]; then
  grep -q "SSH to the target failed" "$LOG/target-up.log" &&
    die "SSH to the target failed: see the reason and the fix above (log target-up.log)"
  die "QEMU / SSH / deploy failed (log target-up.log)"
fi

# ------------------------------------------------------------------ 3. on-target tests
if [ -n "${SECTIONS// /}" ]; then
  step "on the target: tests/target_smoke.sh $SECTIONS (QuakeStop stopped; sections 2 and 5 take minutes)"
  set +e
  # -tt: a Ctrl-C here hangs up the remote shell; target_smoke.sh also refuses to run twice at once (lock)
  tssh "sh $DEST/start.sh stop >/dev/null 2>&1; sh $DEST/tests/target_smoke.sh $SECTIONS" -tt 2>&1 | tr -d '\r' | tee "$LOG/target_smoke.log"
  rc=${PIPESTATUS[0]}
  set -e
  summary="$(grep '^== [0-9]* passed' "$LOG/target_smoke.log" | tail -n 1 || true)"
  [ -n "$summary" ] || die "target_smoke.sh did not finish (ssh exit $rc; log target_smoke.log)"
  # the summary line decides (the exit status is the failure count, which wraps at 256)
  case "$summary" in
    *", 0 failed,"*) ;;
    *) die "target_smoke.sh: $summary (the FAIL lines above; log target_smoke.log)" ;;
  esac
  [ "$rc" -eq 0 ] || die "target_smoke.sh reported 0 failed but ssh exited $rc (log target_smoke.log)"
  say "  target_smoke.sh: $summary"
else
  say ""; say "== smoke: on-target tests skipped (--no-target-tests)"
fi

# ------------------------------------------------------------------ 4. start everything
step "start: the supervisor on the target, the bridge and the console (production build)"
set +e
# a second one-time launch secret for smoke-api.mjs (M1), in a user-only file it deletes once read
SMOKE_SECRET="$HERE/console/.run/smoke.secret"
rm -f "$SMOKE_SECRET"
bash "$HERE/scripts/run-quakestop.sh" --no-deploy --smoke-secret "$SMOKE_SECRET" 2>&1 | sed -E 's|#k=[0-9a-f]+|#k=<one-time secret, not logged>|' | tee "$LOG/start.log"
rc=${PIPESTATUS[0]}
set -e
[ "$rc" -eq 0 ] || die "run-quakestop.sh --no-deploy failed (log start.log, console/.run/*.log)"
grep -q "console: starting (next start" "$LOG/start.log" || die "the console did not start from the production build (log start.log)"

# ------------------------------------------------------------------ 5. through the console API
step "console API: replay $STOP_EV${NOSTOP_EV:+, replay $NOSTOP_EV}${DRILL:+, drill $DRILL}"
api=(--stop-event "$STOP_EV" --nostop-event "$NOSTOP_EV")
if [ -n "$DRILL" ]; then api+=(--drill "$DRILL"); else api+=(--no-drill); fi
set +e
( cd "$HERE" && node scripts/smoke-api.mjs --secret-file "$SMOKE_SECRET" "${api[@]}" ) 2>&1 | tee "$LOG/api.log"
rc=${PIPESTATUS[0]}
set -e
[ "$rc" -eq 0 ] || die "console API checks: $(grep -c '^  FAIL' "$LOG/api.log" || true) failed (log api.log)"
tssh "cat $DEST/log/supervisor.log" >"$LOG/supervisor.log" 2>/dev/null || true   # the drill's full detail

# ------------------------------------------------------------------ 6. done
say ""
say "QuakeStop is still running: http://127.0.0.1:$(envval QS_CONSOLE_PORT 4310)/line  (stop: scripts/run-quakestop.sh stop)"
say "start command: scripts/run-quakestop.sh   commit: $COMMIT   time: $(( $(date +%s) - T_START )) s   logs: target/build/smoke/$STAMP"
partial=()
[ "$BUILD" -eq 1 ] || partial+=("no build")
[ "$SECTIONS" = "1 2 3 4 5 6" ] || partial+=("target sections: ${SECTIONS:-none}")
[ -n "$NOSTOP_EV" ] || partial+=("no no-stop replay")
[ -n "$DRILL" ] || partial+=("no drill")
[ "$STOP_EV" = hero-ridgecrest-38457511 ] || partial+=("stop event $STOP_EV")
DONE=1
if [ ${#partial[@]} -eq 0 ]; then say "SMOKE OK $COMMIT"
else say "SMOKE OK $COMMIT (partial: $(IFS=,; printf '%s' "${partial[*]}" | sed 's/,/, /g'))"; fi

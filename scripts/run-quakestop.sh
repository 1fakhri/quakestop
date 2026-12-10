#!/usr/bin/env bash
# QuakeStop in one command (host side; Git Bash on Windows, or a Linux shell with node/pnpm):
#   1. app/.env must hold QS_TOKEN (never printed; the bridge and deploy read it themselves)
#   2. QEMU: started with scripts/qemu-run.sh if it is not running (inside WSL, as root)
#   3. SSH to the target (ssh alias `qnx`, 127.0.0.1:2222); if it fails, says why and how to fix it
#   4. deploy (scripts/deploy-target.sh) if the QNX build or the target config is newer than the
#      last deploy, or the target has no supervisor yet
#   5. on the target: sh /data/quakestop/start.sh (the supervisor starts statusd, the assets, the
#      forecaster, station_rm and the detector; procs.conf)
#   6. the bridge (pnpm bridge, 127.0.0.1:4311) and the console (next start with a production build
#      in console/.next, else next dev; 127.0.0.1:4310), in the background, logs and pids in
#      console/.run/
#   7. prints the console URL
# Usage: scripts/run-quakestop.sh [--no-deploy] [--deploy] [--no-start] [--no-console]
#                                                     (also ./run-quakestop.sh in app/)
#        scripts/run-quakestop.sh stop     stops the bridge and console started here, then the
#                                          target's supervisor (and its children)
#        scripts/run-quakestop.sh stop --host-only   the bridge and console only (no ssh)
#   --no-start    target part without step 5 (scripts/smoke.sh runs the on-target tests in between)
#   --no-console  skip step 6 (the target only)
# Environment (else app/.env, else the default): QS_WSL_DIST (qnx-ubuntu), QS_SSH_HOST (qnx),
# QS_QSTI_DIR (/root/qsti/qemu), QS_CONSOLE_PORT (4310), QS_BRIDGE_PORT (4311). The ports are exported
# to the bridge and the console, so all three agree.
set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
# envval KEY DEFAULT: the environment, else app/.env's KEY= line, else DEFAULT (never used for QS_TOKEN)
envval() {
  local v="${!1:-}"
  if [ -z "$v" ] && [ -f "$HERE/.env" ]; then v="$(sed -n "s/^$1=\([^[:space:]]*\).*/\1/p" "$HERE/.env" | head -n 1)"; fi
  printf '%s' "${v:-$2}"
}
DIST="$(envval QS_WSL_DIST qnx-ubuntu)"
SSH_HOST="$(envval QS_SSH_HOST qnx)"
QSTI="$(envval QS_QSTI_DIR /root/qsti/qemu)"
CPORT="$(envval QS_CONSOLE_PORT 4310)"
BPORT="$(envval QS_BRIDGE_PORT 4311)"
[[ "$CPORT" =~ ^[1-9][0-9]{1,4}$ && "$BPORT" =~ ^[1-9][0-9]{1,4}$ ]] || { printf 'run-quakestop: bad QS_CONSOLE_PORT / QS_BRIDGE_PORT\n' >&2; exit 1; }
DEST=/data/quakestop

say()  { printf '%s\n' "$*"; }
fail() { printf 'run-quakestop: %s\n' "$*" >&2; exit 1; }

# ------------------------------------------------------------------ target part (runs in WSL / Linux)
ssh_fix_help() {
  cat >&2 <<EOF
  One-time SSH key setup:
    1. In WSL as root:  bash $HERE/scripts/wsl-setup.sh
       (creates /root/.ssh/qs_qnx and the 'Host qnx' alias, and prints the public key)
    2. On the target's serial console:  socat - UNIX-CONNECT:$QSTI/serial.sock
       append that public key to /root/.ssh/authorized_keys (mkdir -p /root/.ssh; chmod 700 /root/.ssh)
    3. Check:  ssh qnx uname -a   (expect QNX ... 8.0), then run this script again.
EOF
}

target_part() {
  local mode="$1" deploy="$2" start="${3:-yes}"
  command -v ssh >/dev/null 2>&1 || fail "ssh is not installed in WSL ($DIST): run, as root in WSL, bash $HERE/scripts/wsl-setup.sh (installs openssh-client and the key)"
  # QEMU
  local up=0
  if [ -f "$QSTI/qemu.pid" ] && kill -0 "$(cat "$QSTI/qemu.pid")" 2>/dev/null; then up=1; fi
  if [ "$mode" = stop ]; then
    [ $up -eq 1 ] || { say "QEMU is not running: nothing to stop"; return 0; }
    ssh -o BatchMode=yes -o ConnectTimeout=5 "$SSH_HOST" "sh $DEST/start.sh stop" || fail "could not stop the target over ssh"
    return 0
  fi
  if [ $up -eq 0 ]; then
    say "QEMU: starting (scripts/qemu-run.sh)"
    bash "$HERE/scripts/qemu-run.sh" || fail "qemu-run.sh failed"
  else
    say "QEMU: running (pid $(cat "$QSTI/qemu.pid"))"
  fi
  # SSH (the QSTI takes a while to boot): wait for sshd, then check the key works
  # a deadline on the clock, not a pass count: one pass is ssh's ConnectTimeout plus the sleep
  local out="" rc=1 t0=$SECONDS deadline=$((SECONDS + 120))
  while :; do
    if out=$(ssh -o BatchMode=yes -o ConnectTimeout=3 "$SSH_HOST" true 2>&1); then rc=0; break; fi
    case "$out" in
      *"Permission denied"*|*"Host key verification failed"*|*"Could not resolve hostname"*|*"no such identity"*) break ;;
    esac
    [ $SECONDS -lt $deadline ] || break
    sleep 3
  done
  local waited=$((SECONDS - t0))
  if [ $rc -ne 0 ]; then
    case "$out" in
      *"Permission denied"*)
        say "SSH to the target failed: the target refused the key (Permission denied)." >&2; ssh_fix_help ;;
      *"Could not resolve hostname"*|*"no such identity"*)
        say "SSH to the target failed: no 'Host qnx' alias or key in /root/.ssh (WSL root)." >&2; ssh_fix_help ;;
      *"Host key verification failed"*)
        say "SSH to the target failed: host key mismatch (a re-created QEMU overlay has a new key)." >&2
        say "  Fix: ssh-keygen -f /root/.ssh/known_hosts_qnx -R '[127.0.0.1]:2222' (in WSL as root), then run this again." >&2 ;;
      *)
        say "SSH to the target failed: no answer on 127.0.0.1:2222 after ${waited} s (QEMU not booted? see $QSTI/serial.sock)." >&2
        say "  ssh said: $(printf '%s' "$out" | tail -n 1)" >&2 ;;
    esac
    exit 1
  fi
  say "SSH: ok ($SSH_HOST, after ${waited} s)"
  # deploy if newer
  local build="$HERE/target/build/qnx" stamp="$HERE/target/build/qnx/.deployed"
  [ -f "$build/supervisor" ] || fail "no QNX build with a supervisor in $build: run scripts/build-target.sh qnx first"
  local need=0 why=""
  if [ "$deploy" = yes ]; then need=1; why="--deploy"
  elif [ "$deploy" = no ]; then need=0
  elif [ ! -f "$stamp" ]; then need=1; why="never deployed from here"
  elif [ -n "$(find "$build" "$HERE/target/conf" "$HERE/target/start.sh" "$HERE/target/tests/target_smoke.sh" \
               -type f -newer "$stamp" ! -name '.deployed' 2>/dev/null | head -n 1)" ]; then need=1; why="build or config newer than the last deploy"
  elif ! ssh -o BatchMode=yes "$SSH_HOST" "test -x $DEST/bin/supervisor -a -f $DEST/procs.conf -a -f $DEST/start.sh"; then
    need=1; why="the target has no supervisor yet"
  fi
  if [ $need -eq 1 ]; then
    say "deploy: $why"
    bash "$HERE/scripts/deploy-target.sh" || fail "deploy failed"
    touch "$stamp"
  else
    say "deploy: up to date (use --deploy to force)"
  fi
  # start
  if [ "$start" = no ]; then say "target: not started (--no-start)"; return 0; fi
  ssh -o BatchMode=yes "$SSH_HOST" "sh $DEST/start.sh start" || fail "the target did not start (ssh $SSH_HOST tail -n 40 $DEST/log/supervisor.log)"
}

# ------------------------------------------------------------------ arguments
MODE=start DEPLOY=auto INNER=0 START=yes CONSOLE=yes HOSTONLY=0
for a in "$@"; do
  case "$a" in
    stop) MODE=stop ;;
    --host-only) HOSTONLY=1 ;;
    --deploy) DEPLOY=yes ;;
    --no-deploy) DEPLOY=no ;;
    --no-start) START=no ;;
    --no-console) CONSOLE=no ;;
    --target-only) INNER=1 ;;
    -h|--help) sed -n '2,23p' "$0"; exit 0 ;;
    *) fail "unknown argument: $a (see --help)" ;;
  esac
done

if [ $INNER -eq 1 ]; then target_part "$MODE" "$DEPLOY" "$START"; exit 0; fi

# ------------------------------------------------------------------ host part
RUN="$HERE/console/.run"
# stop_host <name>: the process tree started here (pid file console/.run/<name>.pid)
stop_host() {
  local f="$RUN/$1.pid" pid
  [ -f "$f" ] || return 0
  pid="$(cat "$f")"
  rm -f "$f"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 0
  # a stale pid file (reboot, crash) may name an unrelated process now: kill only our own command
  local cmd; cmd="$(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null || true)"
  case "$1:$cmd" in
    bridge:*pnpm*bridge*|console:*pnpm*next*) ;;
    *) [ -n "$cmd" ] && say "$1: pid $pid is no longer ours (${cmd:0:60}...): left alone"; return 0 ;;
  esac
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
      local w; w="$(cat "/proc/$pid/winpid" 2>/dev/null || true)"
      if [ -n "$w" ]; then taskkill //F //T //PID "$w" >/dev/null 2>&1 && say "$1: stopped (pid $pid)"; fi ;;
    *)
      kill -TERM -- "-$pid" 2>/dev/null && say "$1: stopped (process group $pid)" ;;
  esac
  return 0
}
if [ "$MODE" = stop ]; then stop_host console; stop_host bridge; [ "$HOSTONLY" -eq 1 ] && exit 0; fi
[ "$HOSTONLY" -eq 0 ] || fail "--host-only goes with stop"

if [ "$MODE" = start ]; then
  [ -f "$HERE/.env" ] || fail "app/.env missing: cp .env.example .env and set QS_TOKEN (32+ random characters)"
  grep -q '^QS_TOKEN=..' "$HERE/.env" || fail "app/.env has no QS_TOKEN line"
  grep -q '^QS_TOKEN=replace-with' "$HERE/.env" && fail "app/.env still has the example QS_TOKEN: set a real one"
fi

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    self="$(cd "$(dirname "$0")" && pwd -W)/$(basename "$0")"
    self="${self//\\//}"
    wself="/mnt/$(echo "${self:0:1}" | tr 'A-Z' 'a-z')${self:2}"
    args=(--target-only)
    [ "$MODE" = stop ] && args+=(stop)
    [ "$DEPLOY" = yes ] && args+=(--deploy)
    [ "$DEPLOY" = no ] && args+=(--no-deploy)
    [ "$START" = no ] && args+=(--no-start)
    MSYS_NO_PATHCONV=1 wsl.exe -d "$DIST" -u root -- \
      env QS_SSH_HOST="$SSH_HOST" QS_QSTI_DIR="$QSTI" bash "$wself" "${args[@]}" || exit 1
    ;;
  *)
    if [ "$(id -u)" -ne 0 ]; then fail "run as root inside WSL (QEMU and the ssh key are root's), or from Git Bash"; fi
    target_part "$MODE" "$DEPLOY" "$START"
    ;;
esac
[ "$MODE" = stop ] && exit 0
[ "$CONSOLE" = no ] && exit 0

# bridge + console (here: Windows node via Git Bash, or Linux node)
listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
command -v pnpm >/dev/null 2>&1 || fail "pnpm not found: install Node 22+ and pnpm, then run: cd console && pnpm install"
[ -d "$HERE/console/node_modules" ] || fail "console dependencies missing: cd console && pnpm install"
mkdir -p "$RUN"
cd "$HERE/console"
export QS_CONSOLE_PORT="$CPORT" QS_BRIDGE_PORT="$BPORT"   # the bridge's Origin allow-list and the console's Host check
# bg <name> <cmd...>: in the background (its own process group on Linux), pid in console/.run/<name>.pid
bg() {
  local name="$1"; shift
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) nohup "$@" >"$RUN/$name.log" 2>&1 & ;;     # stopped with taskkill /T (the tree)
    *) nohup setsid "$@" >"$RUN/$name.log" 2>&1 & ;;                  # stopped as a process group
  esac
  echo $! >"$RUN/$name.pid"
  disown || true
}
if listening "$BPORT"; then say "bridge: already listening on 127.0.0.1:$BPORT"
else
  bg bridge pnpm bridge
  say "bridge: starting (log console/.run/bridge.log)"
fi
if listening "$CPORT"; then say "console: already listening on 127.0.0.1:$CPORT"
else
  if [ -f "$HERE/console/.next/BUILD_ID" ]; then script=start; else script=dev; fi
  bg console pnpm exec next "$script" -H 127.0.0.1 -p "$CPORT"
  say "console: starting (next $script, log console/.run/console.log)"
fi
i=0
while [ $i -lt 60 ] && ! { listening "$BPORT" && listening "$CPORT"; }; do sleep 1; i=$((i + 1)); done
listening "$BPORT" || fail "the bridge did not come up: tail console/.run/bridge.log"
listening "$CPORT" || fail "the console did not come up: tail console/.run/console.log"
say ""
say "QuakeStop is up.  Console: http://127.0.0.1:$CPORT/line"

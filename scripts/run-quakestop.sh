#!/usr/bin/env bash
# QuakeStop in one command (host side; Git Bash on Windows, or a Linux shell with node/pnpm):
#   1. app/.env must hold QS_TOKEN (never printed; the bridge and deploy read it themselves)
#   2. QEMU: started with scripts/qemu-run.sh if it is not running (inside WSL, as root)
#   3. SSH to the target (ssh alias `qnx`, 127.0.0.1:2222); if it fails, says why and how to fix it
#      then sets the target's clock from the host's if they differ by more than 1 s and QuakeStop is not running
#      there yet (QS_CLOCK_SYNC=no skips it; the console's lag does not depend on it)
#   4. deploy (scripts/deploy-target.sh) if the QNX build or the target config is newer than the
#      last deploy, or the target has no supervisor yet
#   5. on the target: sh /data/quakestop/start.sh (the supervisor starts statusd, the assets, the
#      forecaster, station_rm and the detector; procs.conf)
#   6. the bridge (pnpm bridge, 127.0.0.1:4311) and the console (next start with a production build
#      in console/.next, else next dev; 127.0.0.1:4310), in the background, logs and pids in
#      console/.run/
#   7. prints the console URL: a one-time launch link, http://127.0.0.1:4310/#k=<secret> (security gate 1, M1).
#      The bridge is restarted on every run so the link is new; the secret works once and buys that browser tab a
#      session cookie. Ports 4310/4311 held by a process this script did not start are refused (M2).
#   Token (L1): app/.env's QS_TOKEN is generated when missing (32 random bytes as hex, user-only file ACL), and a
#   token of fewer than 32 hex characters is refused. A new token forces a deploy (the target reads it from qs.env).
# Usage: scripts/run-quakestop.sh [--no-deploy] [--deploy] [--no-start] [--no-console] [--smoke-secret <file>]
#                                                     (also ./run-quakestop.sh in app/)
#        scripts/run-quakestop.sh stop     stops the bridge and console started here, then the
#                                          target's supervisor (and its children)
#        scripts/run-quakestop.sh stop --host-only   the bridge and console only (no ssh)
#   --no-start    target part without step 5 (scripts/smoke.sh runs the on-target tests in between)
#   --no-console  skip step 6 (the target only)
#   --smoke-secret <file>  also mint a second one-time launch secret into <file> (user-only), for
#                 scripts/smoke-api.mjs (scripts/smoke.sh passes this); the printed link stays the browser's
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
# rand_hex <bytes>: CSPRNG hex (openssl, else node's crypto)
rand_hex() {
  local h
  h="$(openssl rand -hex "$1" 2>/dev/null)" || h=""
  [ -n "$h" ] || h="$(node -e "process.stdout.write(require('crypto').randomBytes($1).toString('hex'))" 2>/dev/null)" || h=""
  [[ "$h" =~ ^[0-9a-f]+$ && ${#h} -eq $(($1 * 2)) ]] || fail "no CSPRNG available (openssl or node)"
  printf '%s' "$h"
}
# user_only <file>: readable and writable by the current user only (Windows ACL via icacls, else mode 600)
user_only() {
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
      MSYS_NO_PATHCONV=1 icacls "$(cygpath -w "$1")" /inheritance:r /grant:r "${USERNAME}:F" >/dev/null \
        || fail "icacls could not restrict $1 to ${USERNAME}" ;;
    *) chmod 600 "$1" || fail "could not chmod 600 $1" ;;
  esac
}
TOKEN_NEW=0
# L1: generate QS_TOKEN when missing; refuse one of fewer than 32 hex characters. The value is never printed.
ensure_token() {
  local env="$HERE/.env" tok
  if [ ! -f "$env" ]; then
    if [ -f "$HERE/.env.example" ]; then grep -v '^QS_TOKEN=' "$HERE/.env.example" >"$env"; else : >"$env"; fi
  fi
  user_only "$env"
  tok="$(sed -n 's/^QS_TOKEN=\(.*\)$/\1/p' "$env" | head -n 1 | tr -d '\r')"
  if [ -z "$tok" ] || [[ "$tok" == replace-with* ]]; then
    tok="$(rand_hex 32)"
    if grep -q '^QS_TOKEN=' "$env"; then
      local tmp="$env.tmp.$$"
      awk -v t="$tok" '/^QS_TOKEN=/ { print "QS_TOKEN=" t; next } { print }' "$env" >"$tmp" && cat "$tmp" >"$env" && rm -f "$tmp"
    else
      printf 'QS_TOKEN=%s\n' "$tok" >>"$env"
    fi
    user_only "$env"
    TOKEN_NEW=1
    say "app/.env: generated a new QS_TOKEN (32 random bytes as hex; not shown), readable by ${USERNAME:-$(id -un)} only"
  # {32,} plus a length check, not {32,256}: Git Bash's regex library caps a bound at 255 (RE_DUP_MAX),
  # so {32,256} is an invalid pattern there and never matches
  elif ! [[ "$tok" =~ ^[0-9a-fA-F]{32,}$ ]] || [ "${#tok}" -gt 256 ]; then
    fail "app/.env's QS_TOKEN must be 32 to 256 hex characters (128 to 1024 bits): delete the QS_TOKEN line and run this again; a new one is generated and deployed"
  fi
  tok=""
}

# ------------------------------------------------------------------ target part (runs in WSL / Linux)
ssh_fix_help() {
  cat >&2 <<EOF
  One-time SSH key setup:
    1. In WSL as root:  bash $HERE/scripts/wsl-setup.sh
       (creates /root/.ssh/qs_qnx and the 'Host qnx' alias)
    2. Build the QNX image with that key (Git Bash, in app/):
         MSYS_NO_PATHCONV=1 wsl.exe -d qnx-ubuntu -u root -- cat /root/.ssh/qs_qnx.pub > qnx/qs_qnx.pub
         scripts/make-image.sh qnx/qs_qnx.pub
       (root login by that key only; no password, nothing to type on the target)
    3. Stop QEMU if it runs the old image, then run this script again (it boots the new image).
       Check:  ssh qnx uname -a   (expect QNX ... 8.0)
EOF
}

# Belt and braces: set the target's clock from the host's. The console does not need it (the bridge measures the
# status strip's lag against the target-host clock offset, bridge/clock-offset.ts), but the QEMU guest's clock drifts
# from the host's (it ran ~172 s behind during the final captures), and the "replayed" times in Events, Event review
# and Timing are the target's stamps. As root over ssh, before the supervisor starts; never while QuakeStop runs, as a
# step would land inside a running event's timeline. toybox date (the image's) takes @UNIXTIME[.FRACTION]; the POSIX
# MMDDhhmmCCYY.SS form is the fallback. Never fails the run. QS_CLOCK_SYNC=no skips it.
target_clock_skew() {
  local tgt
  tgt=$(ssh -o BatchMode=yes -o ConnectTimeout=5 "$SSH_HOST" 'date -u +%s' 2>/dev/null) || return 1
  case "$tgt" in ''|*[!0-9]*) return 1 ;; esac
  printf '%s\n' $(( $(date -u +%s) - tgt ))
}
sync_target_clock() {
  if [ "$(envval QS_CLOCK_SYNC yes)" = no ]; then say "clock: left as is (QS_CLOCK_SYNC=no)"; return 0; fi
  local skew
  skew=$(target_clock_skew) || { say "clock: could not read the target's clock; left as is" >&2; return 0; }
  if [ "${skew#-}" -le 1 ]; then say "clock: the target is within 1 s of the host"; return 0; fi
  local how="behind"; [ "$skew" -lt 0 ] && how="ahead of"
  if [ -n "$(ssh -o BatchMode=yes "$SSH_HOST" 'slay -p supervisor 2>/dev/null' 2>/dev/null)" ]; then
    say "clock: the target is ${skew#-} s $how the host; not set while QuakeStop runs (run-quakestop.sh stop, then start)"
    return 0
  fi
  # the host's time is read just before each ssh, so the step is off by about one ssh round trip (< 1 s)
  ssh -o BatchMode=yes "$SSH_HOST" "date -u @$(date -u +%s.%N | cut -c1-14)" >/dev/null 2>&1 \
    || ssh -o BatchMode=yes "$SSH_HOST" "date -u $(date -u +%m%d%H%M%Y.%S)" >/dev/null 2>&1 \
    || { say "clock: the target is ${skew#-} s $how the host; setting it failed (date over ssh as root); left as is" >&2; return 0; }
  local after
  after=$(target_clock_skew) || after="?"
  say "clock: the target was ${skew#-} s $how the host; set from the host (now ${after#-} s apart)"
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
  sync_target_clock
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
MODE=start DEPLOY=auto INNER=0 START=yes CONSOLE=yes HOSTONLY=0 SMOKE_FILE="" SMOKE_NEXT=0
for a in "$@"; do
  if [ "$SMOKE_NEXT" -eq 1 ]; then SMOKE_FILE="$a"; SMOKE_NEXT=0; continue; fi
  case "$a" in
    stop) MODE=stop ;;
    --host-only) HOSTONLY=1 ;;
    --deploy) DEPLOY=yes ;;
    --no-deploy) DEPLOY=no ;;
    --no-start) START=no ;;
    --no-console) CONSOLE=no ;;
    --smoke-secret) SMOKE_NEXT=1 ;;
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

[ "$SMOKE_NEXT" -eq 0 ] || fail "--smoke-secret needs a file"
if [ "$MODE" = start ]; then
  ensure_token
  if [ "$TOKEN_NEW" -eq 1 ]; then
    if [ "$DEPLOY" = no ]; then say "warning: a new QS_TOKEN was generated but --no-deploy keeps the target's old one: the bridge will be refused" >&2
    else DEPLOY=yes; say "deploy: forced (the target needs the new token)"; fi
  fi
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
# ours <name>: the pid file names a live process of the command this script starts for <name>
ours() {
  local f="$RUN/$1.pid" pid cmd
  [ -f "$f" ] || return 1
  pid="$(cat "$f")"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  cmd="$(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null || true)"
  case "$1:$cmd" in bridge:*pnpm*bridge*|console:*pnpm*next*) return 0 ;; esac
  return 1
}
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
# M2: a port held by anything this script did not start is refused (it could be posing as the bridge or console)
for pp in "bridge:$BPORT" "console:$CPORT"; do
  name="${pp%%:*}" p="${pp##*:}"
  if listening "$p" && ! ours "$name"; then
    fail "127.0.0.1:$p ($name port) is held by a process run-quakestop.sh did not start: stop it, then run this again"
  fi
done
# M1: the bridge is (re)started on every run, so this run's launch link is the one it accepts
if listening "$BPORT"; then
  stop_host bridge
  i=0; while [ $i -lt 20 ] && listening "$BPORT"; do sleep 0.5; i=$((i + 1)); done
  listening "$BPORT" && fail "the old bridge did not stop (127.0.0.1:$BPORT)"
fi
LAUNCH="$(rand_hex 32)"
SECRETS="$LAUNCH"
if [ -n "$SMOKE_FILE" ]; then
  SMOKE="$(rand_hex 32)"
  ( umask 077; printf '%s\n' "$SMOKE" >"$SMOKE_FILE" )
  user_only "$SMOKE_FILE"
  SECRETS="$LAUNCH,$SMOKE"
  SMOKE=""
fi
# the secret reaches the bridge in its environment only (never app/.env); QS_DEV_SESSION is never passed on
( export QS_LAUNCH_SECRET="$SECRETS"; bg bridge env -u QS_DEV_SESSION -u QS_DEV_TOKEN pnpm bridge )
SECRETS=""
say "bridge: starting (log console/.run/bridge.log)"
if listening "$CPORT"; then say "console: already running (started by this script) on 127.0.0.1:$CPORT"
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
say "QuakeStop is up. Open this one-time console link (it works once; that tab keeps working through reloads):"
say "  http://127.0.0.1:$CPORT/#k=$LAUNCH"
LAUNCH=""

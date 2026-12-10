#!/usr/bin/env bash
# Copy the QNX build, a corpus subset, the forecaster model and the on-target tests to the QSTI:
#   /data/quakestop/bin/          every binary in target/build/qnx/ (run build-target.sh qnx first)
#   /data/quakestop/corpus/<id>/  the .qsr files + event.conf (statusd's metadata) of each chosen event
#   /data/quakestop/qs.env        QS_TOKEN only, from app/.env (mode 600, never printed)
#   /data/quakestop/run/          owned by the statusd service uid:gid, mode 0750
#   /data/quakestop/run/settings.conf  seeded from target/conf/settings.conf (detector defaults) only
#                                 if absent (or not a plain file): statusd rewrites it on `settings`
#                                 commands. Paths the service uid created inside run/ are never
#                                 chown'd, chmod'ed or rm -rf'ed; statusd is stopped first and run/ is
#                                 root-owned while the file is checked and seeded.
# Every other path written here is inside root-owned directories (bin/, tests/, corpus/, model/,
# /data/quakestop itself), so no other uid can redirect it.
#   /data/quakestop/model/        model/out/forecaster.onnx + model/forecaster.meta.json (if built)
#   /data/quakestop/tests/        target/tests/target_smoke.sh
#   /data/quakestop/line.conf, policy.conf   target/conf/ (the demo line and the asset policy)
#   /data/quakestop/procs.conf    target/conf/procs.conf (the supervisor's table; root-owned, 0644)
#   /data/quakestop/start.sh      target/start.sh (start|stop|restart|status of the supervisor)
# The supervisor is stopped first (it would restart anything slain under it), then any leftover.
# Usage: scripts/deploy-target.sh [--dry-run] [--set <set_id>] [event_id ...]   (default: $QS_DEPLOY_EVENTS)
#   --dry-run       checks the build and the events and prints what would be copied; no ssh, nothing written
#   --set <set_id>  every event of corpus/sets/<set_id>.json (e.g. --set validation: the 75 events the
#                   console's validation run replays)
# Events are looked up in corpus/out/<id>/ then corpus/out/hero/<id>/.
# Transport: scp/ssh over the QEMU forward 127.0.0.1:2222 through the WSL ssh alias `qnx`
# (Host qnx -> 127.0.0.1:2222, User root, IdentityFile /root/.ssh/qs_qnx; see wsl-setup.sh).
# From Git Bash on Windows the script re-runs itself inside the WSL distro as root.
# Environment:
#   QS_DEPLOY_EVENTS  default events  (hero-cianjur-20221121 hero-napa-72282711 hero-ridgecrest-38457511
#                     tele-usc000nzvd: every fixture target_smoke.sh uses by default)
#   QS_SSH_HOST       ssh alias       (default qnx)
#   QS_SCP_OPTS       extra scp flags (e.g. -O if the target has no sftp-server)
#   QS_WSL_DIST       WSL distro      (default qnx-ubuntu)
#   QS_SERVICE_UID    statusd service uid (default 1002; owner of run/)
#   QS_SERVICE_GID    statusd service gid (default 1002; group of run/, added to /etc/group as quakestop).
#                     The detector (uid 1003, procs.conf -G 1002) and the forecaster (uid 1007, -g 1002)
#                     run in this group to read run/settings.conf (0640): change them together (checked).
# uids (target/include/qs_proto.h; numeric, no /etc/passwd entries needed, so there is nothing to
# create): replayer 1001, statusd 1002, detector 1003, station_rm 1004, qs_hog 1006, forecaster 1007,
# and one per asset from 1010 in procs.conf order (1010-1014 shipped, checked below). Each process but the
# supervisor drops root itself after setup; only the quakestop group needs a name.
set -euo pipefail
DRY=0
ARGS=()                                   # --dry-run may come anywhere; the rest keep their order
for a in "$@"; do if [ "$a" = --dry-run ]; then DRY=1; else ARGS+=("$a"); fi; done
set -- ${ARGS[@]+"${ARGS[@]}"}

case "$DRY:$(uname -s)" in
  0:MINGW*|0:MSYS*|0:CYGWIN*)
    self="$(cd "$(dirname "$0")" && pwd -W)/$(basename "$0")"
    self="${self//\\//}"
    wself="/mnt/$(echo "${self:0:1}" | tr 'A-Z' 'a-z')${self:2}"
    MSYS_NO_PATHCONV=1 exec wsl.exe -d "${QS_WSL_DIST:-qnx-ubuntu}" -u root -- \
      env QS_DEPLOY_EVENTS="${QS_DEPLOY_EVENTS:-}" QS_SSH_HOST="${QS_SSH_HOST:-}" QS_SCP_OPTS="${QS_SCP_OPTS:-}" \
      QS_SERVICE_UID="${QS_SERVICE_UID:-}" QS_SERVICE_GID="${QS_SERVICE_GID:-}" \
      bash "$wself" "$@"
    ;;
esac

HERE="$(cd "$(dirname "$0")/.." && pwd)"
HOST="${QS_SSH_HOST:-qnx}"
[ -n "$HOST" ] || HOST=qnx
SCP_OPTS="${QS_SCP_OPTS:-}"
DEST=/data/quakestop
SUID="${QS_SERVICE_UID:-1002}"
[[ "$SUID" =~ ^[1-9][0-9]{0,4}$ ]] || { echo "bad QS_SERVICE_UID: $SUID" >&2; exit 2; }
SGID="${QS_SERVICE_GID:-1002}"
[[ "$SGID" =~ ^[1-9][0-9]{0,4}$ ]] || { echo "bad QS_SERVICE_GID: $SGID" >&2; exit 2; }
EVENTS=()
while [ $# -gt 0 ]; do
  if [ "$1" = --set ]; then
    [[ "${2:-}" =~ ^[a-z0-9_-]{1,64}$ ]] && [ -f "$HERE/corpus/sets/$2.json" ] || { echo "no such set: ${2:-} (corpus/sets/<id>.json)" >&2; exit 2; }
    while read -r id; do EVENTS+=("$id"); done < <(grep -o '"event_id": *"[a-z0-9_-]*"' "$HERE/corpus/sets/$2.json" | sed 's/.*"\([a-z0-9_-]*\)"$/\1/')
    shift 2
  else EVENTS+=("$1"); shift; fi
done
if [ ${#EVENTS[@]} -eq 0 ]; then
  read -r -a EVENTS <<< "${QS_DEPLOY_EVENTS:-hero-cianjur-20221121 hero-napa-72282711 hero-ridgecrest-38457511 tele-usc000nzvd}"
fi

BUILD="$HERE/target/build/qnx"
BINS=()
for f in "$BUILD"/*; do
  [ -f "$f" ] && [ "${f##*.}" != "a" ] && BINS+=("$f")
done
[ -x "$BUILD/station_rm" ] || [ -f "$BUILD/station_rm" ] || { echo "no QNX build in $BUILD: run scripts/build-target.sh qnx" >&2; exit 1; }

EVDIRS=()
for ev in "${EVENTS[@]}"; do
  [[ "$ev" =~ ^[a-z0-9_-]{1,64}$ ]] || { echo "bad event id: $ev" >&2; exit 2; }
  if   [ -d "$HERE/corpus/out/$ev" ];      then EVDIRS+=("$HERE/corpus/out/$ev")
  elif [ -d "$HERE/corpus/out/hero/$ev" ]; then EVDIRS+=("$HERE/corpus/out/hero/$ev")
  else echo "corpus event not found: $ev (build the corpus first)" >&2; exit 1
  fi
done

# procs.conf must match QS_SERVICE_UID / QS_SERVICE_GID: statusd drops to -u SUID -g SGID (it owns
# run/), and the detector (-G) and the forecaster (-g) read run/settings.conf (0640) through group SGID.
PROCS="$HERE/target/conf/procs.conf"
procs_arg() { # procs_arg <role> <flag> <value>: does EVERY line of that role carry "<flag> <value>"?
  local lines
  lines=$(grep -E "^proc[[:space:]].*role=$1([[:space:]]|\$)" "$PROCS") || return 1
  ! printf '%s\n' "$lines" | grep -Evq -- "[[:space:]]$2[[:space:]]+$3([[:space:]]|\$)"
}
# the detector (SETTINGS) and the assets (RESET) take those pulses only from their -u: it must be statusd's uid
# run 3, L-a: station_rm's reader uids (-d -f -s) are the detector's, the forecaster's and statusd's
for chk in "statusd -u $SUID" "statusd -g $SGID" "detector -G $SGID" "forecaster -g $SGID" "detector -u $SUID" "asset -u $SUID" \
           "station_rm -g $SGID" "detector -U 1003" "station_rm -d 1003" "forecaster -u 1007" "station_rm -f 1007" \
           "station_rm -s $SUID"; do
  # shellcheck disable=SC2086
  set -- $chk
  procs_arg "$1" "$2" "$3" || { echo "target/conf/procs.conf: the $1 line has no '$2 $3' (QS_SERVICE_UID=$SUID, QS_SERVICE_GID=$SGID): fix one or the other" >&2; exit 1; }
done
set --
# run 4: -U / -d only as separate tokens, once per line (the supervisor's parser refuses the rest too),
# so this script, the supervisor, statusd and each program's option parsing read the same values
if grep -E "^proc[[:space:]]" "$PROCS" | grep -Eq -- "([[:space:]]|args=)-[Ud][0-9]"; then
  echo "target/conf/procs.conf: -U / -d with an attached value (write -U 1011)" >&2; exit 1
fi
while IFS= read -r pl; do
  for f in -U -d; do
    c=$(printf '%s\n' "$pl" | sed 's/[[:space:]]args=/ /' | tr -s ' \t' '\n\n' | grep -cx -- "$f" || true)
    [ "$c" -le 1 ] || { echo "target/conf/procs.conf: $f given $c times on: $pl" >&2; exit 1; }
  done
  # S2 L4: grouped short options (-vd 4242, -vU1004) and a -U/-d value that is itself an option
  if printf '%s\n' "$pl" | sed 's/[[:space:]]args=/ /' | tr -s ' \t' '\n\n' | grep -Eq -- '^-[A-Za-z]{2,}'; then
    echo "target/conf/procs.conf: grouped short options (-vd, -vU1004) on: $pl" >&2; exit 1
  fi
  if printf '%s\n' "$pl" | sed 's/[[:space:]]args=/ /' | tr -s ' \t' '\n\n' | awk 'p && /^-/ {bad=1} {p = ($0 == "-U" || $0 == "-d")} END {exit !bad}'; then
    echo "target/conf/procs.conf: a -U / -d value starting with '-' on: $pl" >&2; exit 1
  fi
done < <(grep -E "^proc[[:space:]]" "$PROCS")
# M4: asset k (procs.conf order, from 0) runs as -U 1010 + k: its own uid, and the uid statusd binds to
# that asset's id (a status for another id from it is dropped)
AUIDS=$(grep -E "^proc[[:space:]].*role=asset([[:space:]]|$)" "$PROCS" | sed -n 's/.*[[:space:]]-U[[:space:]]\{1,\}\([0-9]\{1,\}\).*/\1/p')
NAS=$(grep -cE "^proc[[:space:]].*role=asset([[:space:]]|$)" "$PROCS" || true)
[ "$(printf '%s\n' $AUIDS | grep -c .)" = "$NAS" ] || { echo "target/conf/procs.conf: every asset line needs its own -U uid" >&2; exit 1; }
[ "$NAS" -le 20 ] || { echo "target/conf/procs.conf: more than 20 assets (uids 1010..1029)" >&2; exit 1; }
k=0
for u in $AUIDS; do
  [ "$u" = $((1010 + k)) ] || { echo "target/conf/procs.conf: asset $((k + 1)) runs as -U $u, not $((1010 + k)) (uid - 1010 = its index)" >&2; exit 1; }
  k=$((k + 1))
done

echo "deploy -> $HOST:$DEST  (${#BINS[@]} binaries, ${#EVDIRS[@]} events)"
if [ $DRY -eq 1 ]; then
  echo "  dry run: nothing is copied"
  echo "  bin/:    $(for f in "${BINS[@]}"; do printf '%s ' "$(basename "$f")"; done)"
  for d in "${EVDIRS[@]}"; do
    n=$(find "$d" -maxdepth 1 -name '*.qsr' | wc -l)
    [ -f "$d/event.conf" ] && ec="event.conf" || ec="NO event.conf"
    echo "  corpus/$(basename "$d")/: $n station(s), $ec"
  done
  echo "  tests/:  target_smoke.sh;  $DEST/: line.conf policy.conf procs.conf start.sh settings.conf.default"
  if [ -f "$HERE/.env" ] && grep -q '^QS_TOKEN=..' "$HERE/.env"; then echo "  qs.env:  QS_TOKEN from app/.env (value not shown)"
  else echo "  qs.env:  app/.env has no QS_TOKEN: statusd would refuse to start" >&2; fi
  exit 0
fi
mk="mkdir -p $DEST/bin $DEST/model $DEST/tests"
for d in "${EVDIRS[@]}"; do mk="$mk $DEST/corpus/$(basename "$d")"; done
ssh "$HOST" "$mk"
# Nothing of QuakeStop may run while its binaries and run/ are replaced (the run/ block below relies
# on statusd being stopped). The supervisor goes FIRST: it would restart whatever is slain under it.
# Its SIGTERM stops its children in reverse procs.conf order (SIGTERM, SIGKILL after 2 s each).
# `slay -p NAME` only prints pids and never signals; its exit status is the number slain (0 with
# -p), so "is it running" is tested on its output.
ssh "$HOST" sh -s <<'REMOTE'
running() { [ -n "$(slay -p "$1" 2>/dev/null)" ]; }
if running supervisor; then
  slay -f -Q -s TERM supervisor >/dev/null 2>&1
  i=0; while running supervisor && [ $i -lt 30 ]; do sleep 1; i=$((i + 1)); done
  if running supervisor; then echo "  supervisor did not stop in 30 s: SIGKILL" >&2; slay -f -Q -s KILL supervisor >/dev/null 2>&1; sleep 1; fi
  echo "  supervisor stopped (its children with it)"
fi
for n in statusd detector station_rm asset_ctl replayer qs_hog forecaster; do
  running "$n" && slay -f -Q "$n" >/dev/null 2>&1
done
sleep 1
for n in statusd detector station_rm asset_ctl replayer qs_hog forecaster; do
  running "$n" && slay -f -Q -s KILL "$n" >/dev/null 2>&1
done
# Each asset_ctl drops to its own uid (1010.., procs.conf) before it opens its restart snapshot: one
# left under another uid (an older root-run or shared-uid controller) could not be opened. Everything
# is stopped: remove them all (a running controller recreates its own).
for f in /dev/shmem/qs_asset_*; do
  if [ -f "$f" ]; then rm -f "$f" && echo "  removed asset snapshot $f"; fi
done
exit 0
REMOTE

# shellcheck disable=SC2086
scp -q $SCP_OPTS "${BINS[@]}" "$HOST:$DEST/bin/"
for d in "${EVDIRS[@]}"; do
  # shellcheck disable=SC2086
  scp -q $SCP_OPTS "$d"/*.qsr "$HOST:$DEST/corpus/$(basename "$d")/"
  if [ -f "$d/event.conf" ]; then
    # shellcheck disable=SC2086
    scp -q $SCP_OPTS "$d/event.conf" "$HOST:$DEST/corpus/$(basename "$d")/"
    ec="event.conf"
  else ec="NO event.conf (run: qs-corpus event-conf; budget wave_s/warning_s will be null)"; fi
  echo "  corpus $(basename "$d"): $(ls "$d"/*.qsr | wc -l) station(s), $ec"
done
MODEL=()
[ -f "$HERE/model/out/forecaster.onnx" ] && MODEL+=("$HERE/model/out/forecaster.onnx")
[ -f "$HERE/model/forecaster.meta.json" ] && MODEL+=("$HERE/model/forecaster.meta.json")
if [ ${#MODEL[@]} -gt 0 ]; then
  # shellcheck disable=SC2086
  scp -q $SCP_OPTS "${MODEL[@]}" "$HOST:$DEST/model/"
  echo "  model: ${#MODEL[@]} file(s)"
fi
# shellcheck disable=SC2086
scp -q $SCP_OPTS "$HERE/target/tests/target_smoke.sh" "$HOST:$DEST/tests/"
# shellcheck disable=SC2086
scp -q $SCP_OPTS "$HERE/target/conf/line.conf" "$HERE/target/conf/policy.conf" "$HERE/target/conf/procs.conf" \
  "$HERE/target/start.sh" "$HOST:$DEST/"
# the supervisor (root) trusts procs.conf only if root-owned and not group/world writable
ssh "$HOST" "chown 0:0 $DEST/procs.conf $DEST/start.sh $DEST/line.conf $DEST/policy.conf && chmod 644 $DEST/procs.conf $DEST/line.conf $DEST/policy.conf && chmod 755 $DEST/start.sh"
# statusd's token: only the QS_TOKEN line of app/.env, piped (never on a command line or in the output)
if [ -f "$HERE/.env" ] && grep -q '^QS_TOKEN=' "$HERE/.env"; then
  grep '^QS_TOKEN=' "$HERE/.env" | head -1 | ssh "$HOST" "umask 077; cat > $DEST/qs.env.tmp && mv $DEST/qs.env.tmp $DEST/qs.env"
  echo "  qs.env: QS_TOKEN installed (mode 600)"
else
  echo "  qs.env: app/.env has no QS_TOKEN: statusd will refuse to start" >&2
fi
# run/: statusd's settings.conf (QS_SETTINGS_CONF_DEFAULT), writable by the service uid only
# shellcheck disable=SC2086
scp -q $SCP_OPTS "$HERE/target/conf/settings.conf" "$HOST:$DEST/settings.conf.default"
ssh "$HOST" sh -s -- "$DEST" "$SUID" "$SGID" <<'REMOTE'
set -eu
D=$1; U=$2; G=$3; R=$D/run; F=$R/settings.conf
umask 077
[ -d "$D" ] && [ ! -L "$D" ] || { echo "  $D is not a real directory" >&2; exit 1; }
# Deploy runs with statusd stopped (slain at the start of this script): no service-uid process is
# left to race the checks below, and run/ is root-owned while they run anyway.
if [ -n "$(slay -p statusd 2>/dev/null)" ]; then echo "  statusd is still running: stop it (and its supervisor) first" >&2; exit 1; fi

# ---- the service group (numeric gid G, named quakestop); setgid() works on the number either way
if [ -f /etc/group ] && [ ! -L /etc/group ]; then
  qg=$(awk -F: '$1 == "quakestop" { print $3 }' /etc/group)
  if [ -n "$qg" ] && [ "$qg" != "$G" ]; then
    echo "  /etc/group: quakestop already has gid $qg, not $G: fix QS_SERVICE_GID or /etc/group" >&2; exit 1
  elif [ -n "$qg" ]; then :
  elif awk -F: -v g="$G" '$3 == g { f = 1 } END { exit !f }' /etc/group; then
    echo "  /etc/group: gid $G already exists under another name: used as is"
  else
    [ -z "$(tail -c 1 /etc/group)" ] || echo >>/etc/group       # end the last line first
    echo "quakestop:x:$G:" >>/etc/group && echo "  /etc/group: added quakestop ($G)"
  fi
else
  echo "  no /etc/group: gid $G used without a name" >&2
fi

# ---- run/: it sits in root-owned $D, so only root can replace it. A symlink or other non-directory
# there is unlinked (never a recursive delete). While checking and seeding, run/ is root's
# (0:G 0750): the service uid cannot create, rename or remove entries in it. Handed back at the end.
if [ -L "$R" ] || { [ -e "$R" ] && [ ! -d "$R" ]; }; then rm -f "$R"; fi
[ -d "$R" ] || mkdir "$R"
chown 0:"$G" "$R"; chmod 750 "$R"
trap 'chown "$U:$G" "$R"; chmod 750 "$R"' EXIT

# ---- run/settings.conf: never chown/chmod/rm -rf what the service uid made. A symlink, FIFO,
# device or hard-linked file is unlinked and re-seeded; a directory stops the deploy.
if [ -d "$F" ] && [ ! -L "$F" ]; then
  echo "  $F is a directory: remove it by hand (as uid $U: rm -r $F) and deploy again" >&2; exit 1
fi
if [ -L "$F" ] || { [ -e "$F" ] && [ ! -f "$F" ]; }; then rm -f "$F"; echo "  run/settings.conf: not a plain file, replaced"; fi
if [ -f "$F" ] && [ "$(ls -ld "$F" | awk '{print $2}')" != 1 ]; then rm -f "$F"; echo "  run/settings.conf: hard-linked, replaced"; fi
if [ ! -e "$F" ]; then
  # install-style: built (umask 077, then owned and moded) in root-owned $D, renamed into the now
  # root-owned run/
  T=$D/.settings.conf.new.$$
  cp "$D/settings.conf.default" "$T" && chown "$U:$G" "$T" && chmod 640 "$T" && mv -f "$T" "$F"
  [ -f "$F" ] && [ ! -L "$F" ] || { echo "  run/settings.conf: seeding failed" >&2; exit 1; }
  echo "  run/settings.conf: seeded with the detector defaults"
else
  # kept: never chmod/chown what the service uid made, but the detector (uid 1003) and the forecaster
  # (uid 1007) can only read it through group G with mode 0640
  gn=$(awk -F: -v g="$G" '$3 == g { print $1; exit }' /etc/group 2>/dev/null || true)
  m=$(ls -l "$F" | awk '{print $1, $4}')
  if [ "$m" != "-rw-r----- $G" ] && { [ -z "$gn" ] || [ "$m" != "-rw-r----- $gn" ]; }; then
    echo "  run/settings.conf is '$m', not '-rw-r----- $G': the detector and the forecaster could not read it." >&2
    echo "  Fix it as uid $U (chgrp $G $F; chmod 640 $F) or remove it to re-seed the defaults, then deploy again." >&2
    exit 1
  fi
  echo "  run/settings.conf: kept ($(ls -l "$F" | awk '{print $1, $3, $4}'))"
fi
REMOTE
ssh "$HOST" "chown 0:0 $DEST/bin/* && chmod 755 $DEST/bin/* $DEST/tests/*.sh"
echo "done. Start: ssh $HOST sh $DEST/start.sh   (or scripts/run-quakestop.sh); tests: sh $DEST/tests/target_smoke.sh"

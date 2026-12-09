#!/usr/bin/env bash
# Copy the QNX build, a corpus subset, the forecaster model and the on-target tests to the QSTI:
#   /data/quakestop/bin/          every binary in target/build/qnx/ (run build-target.sh qnx first)
#   /data/quakestop/corpus/<id>/  the .qsr files + event.conf (statusd's metadata) of each chosen event
#   /data/quakestop/qs.env        QS_TOKEN only, from app/.env (mode 600, never printed)
#   /data/quakestop/run/          owned by the statusd service uid:gid, mode 0750
#   /data/quakestop/run/settings.conf  seeded from target/conf/settings.conf (detector defaults) only
#                                 if absent (or not a plain file): statusd rewrites it on `settings`
#                                 commands. Paths inside run/ are never chown'd/chmod'ed: the service
#                                 uid controls that directory and could plant a symlink there.
# Every other path written here is inside root-owned directories (bin/, tests/, corpus/, model/,
# /data/quakestop itself), so no other uid can redirect it.
#   /data/quakestop/model/        model/out/forecaster.onnx + model/forecaster.meta.json (if built)
#   /data/quakestop/tests/        target/tests/target_smoke.sh
#   /data/quakestop/line.conf, policy.conf   target/conf/ (the demo line and the asset policy)
# Usage: scripts/deploy-target.sh [event_id ...]   (default: $QS_DEPLOY_EVENTS)
# Events are looked up in corpus/out/<id>/ then corpus/out/hero/<id>/.
# Transport: scp/ssh over the QEMU forward 127.0.0.1:2222 through the WSL ssh alias `qnx`
# (Host qnx -> 127.0.0.1:2222, User root, IdentityFile /root/.ssh/qs_qnx; see wsl-setup.sh).
# From Git Bash on Windows the script re-runs itself inside the WSL distro as root.
# Environment:
#   QS_DEPLOY_EVENTS  default events  (hero-cianjur-20221121 hero-napa-72282711 hero-ridgecrest-38457511)
#   QS_SSH_HOST       ssh alias       (default qnx)
#   QS_SCP_OPTS       extra scp flags (e.g. -O if the target has no sftp-server)
#   QS_WSL_DIST       WSL distro      (default qnx-ubuntu)
#   QS_SERVICE_UID    statusd service uid (default 1002; owner of run/)
#   QS_SERVICE_GID    statusd service gid (default 1002; group of run/, added to /etc/group as quakestop)
set -euo pipefail

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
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
EVENTS=("$@")
if [ ${#EVENTS[@]} -eq 0 ]; then
  read -r -a EVENTS <<< "${QS_DEPLOY_EVENTS:-hero-cianjur-20221121 hero-napa-72282711 hero-ridgecrest-38457511}"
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

echo "deploy -> $HOST:$DEST  (${#BINS[@]} binaries, ${#EVDIRS[@]} events)"
mk="mkdir -p $DEST/bin $DEST/model $DEST/tests"
for d in "${EVDIRS[@]}"; do mk="$mk $DEST/corpus/$(basename "$d")"; done
ssh "$HOST" "$mk"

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
scp -q $SCP_OPTS "$HERE/target/conf/line.conf" "$HERE/target/conf/policy.conf" "$HOST:$DEST/"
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
# the service group (numeric gid), named quakestop; setgid() works on the number either way
grep -q "^[^:]*:[^:]*:$G:" /etc/group 2>/dev/null || { echo "quakestop:x:$G:" >>/etc/group && echo "  /etc/group: added quakestop ($G)"; } \
  || echo "  /etc/group not writable: gid $G used without a name" >&2
# run/ itself sits in root-owned $D, so only root can replace it: a symlink or non-directory there
# is removed; the directory is created owned and moded before it appears (mkdir + mv)
if [ -L "$R" ] || { [ -e "$R" ] && [ ! -d "$R" ]; }; then rm -f "$R"; fi
if [ ! -d "$R" ]; then
  mkdir "$R.new.$$" && chown "$U:$G" "$R.new.$$" && chmod 750 "$R.new.$$" && mv "$R.new.$$" "$R"
else
  chown "$U:$G" "$R" && chmod 750 "$R"      # a real directory in a root-owned parent: safe
fi
# run/settings.conf: never chown/chmod what is there. A symlink, a non-file or a hard-linked file
# is removed and re-seeded; the seed is built in root-owned $D and renamed into place (rename
# replaces a symlink planted meanwhile instead of following it).
if [ -L "$F" ] || { [ -e "$F" ] && [ ! -f "$F" ]; }; then rm -rf "$F"; echo "  run/settings.conf: not a plain file, replaced"; fi
if [ -f "$F" ] && [ "$(ls -ld "$F" | awk '{print $2}')" != 1 ]; then rm -f "$F"; echo "  run/settings.conf: hard-linked, replaced"; fi
if [ ! -e "$F" ]; then
  T=$D/.settings.conf.new.$$
  cp "$D/settings.conf.default" "$T" && chown "$U:$G" "$T" && chmod 640 "$T" && mv -f "$T" "$F"
  [ -f "$F" ] && [ ! -L "$F" ] || { echo "  run/settings.conf: seeding failed" >&2; exit 1; }
  echo "  run/settings.conf: seeded with the detector defaults"
else
  echo "  run/settings.conf: kept ($(ls -l "$F" | awk '{print $1, $3, $4}'))"
fi
REMOTE
ssh "$HOST" "chmod 755 $DEST/bin/* $DEST/tests/*.sh"
echo "done. On the target: sh $DEST/tests/target_smoke.sh"

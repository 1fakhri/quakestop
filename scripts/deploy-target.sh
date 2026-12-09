#!/usr/bin/env bash
# Copy the QNX build, a corpus subset, the forecaster model and the on-target tests to the QSTI:
#   /data/quakestop/bin/          every binary in target/build/qnx/ (run build-target.sh qnx first)
#   /data/quakestop/corpus/<id>/  the .qsr files of each chosen event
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
set -euo pipefail

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    self="$(cd "$(dirname "$0")" && pwd -W)/$(basename "$0")"
    self="${self//\\//}"
    wself="/mnt/$(echo "${self:0:1}" | tr 'A-Z' 'a-z')${self:2}"
    MSYS_NO_PATHCONV=1 exec wsl.exe -d "${QS_WSL_DIST:-qnx-ubuntu}" -u root -- \
      env QS_DEPLOY_EVENTS="${QS_DEPLOY_EVENTS:-}" QS_SSH_HOST="${QS_SSH_HOST:-}" QS_SCP_OPTS="${QS_SCP_OPTS:-}" \
      bash "$wself" "$@"
    ;;
esac

HERE="$(cd "$(dirname "$0")/.." && pwd)"
HOST="${QS_SSH_HOST:-qnx}"
[ -n "$HOST" ] || HOST=qnx
SCP_OPTS="${QS_SCP_OPTS:-}"
DEST=/data/quakestop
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
  echo "  corpus $(basename "$d"): $(ls "$d"/*.qsr | wc -l) station(s)"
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
ssh "$HOST" "chmod 755 $DEST/bin/* $DEST/tests/*.sh"
echo "done. On the target: sh $DEST/tests/target_smoke.sh"

#!/usr/bin/env bash
# Build the target code.
#   scripts/build-target.sh qnx    qcc (QNX SDP 8.0) -> target/build/qnx/   (default)
#   scripts/build-target.sh host   gcc unit tests    -> target/build/host/  (builds and runs them)
# From Git Bash on Windows: `qnx` sources the Windows SDP environment in a subshell (it shadows
# coreutils, so it never leaks into this shell) and `host` runs make in the WSL distro.
# Inside Linux/WSL, `host` runs make directly; `qnx` needs a Linux SDP (QS_QNX_ENV).
# Environment:
#   QS_QNX_ENV   qnxsdp-env.sh of the SDP     (default C:/Users/user/qnx800/qnxsdp-env.sh)
#   QS_WSL_DIST  WSL distro for host builds   (default qnx-ubuntu)
set -euo pipefail
MODE="${1:-qnx}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="$HERE/target"
QNX_ENV="${QS_QNX_ENV:-C:/Users/user/qnx800/qnxsdp-env.sh}"
DIST="${QS_WSL_DIST:-qnx-ubuntu}"

on_windows() { case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) return 0 ;; *) return 1 ;; esac; }

# /c/Coding_Projects/... (Git Bash) or C:/... -> /mnt/c/... (WSL)
wsl_path() {
  local p; p="$(cd "$1" && pwd -W 2>/dev/null || pwd)"
  p="${p//\\//}"
  local drive="${p:0:1}"
  echo "/mnt/${drive,,}${p:2}"
}

case "$MODE" in
  qnx)
    ( # subshell: the SDP environment must not leak
      # shellcheck disable=SC1090
      source "$QNX_ENV" >/dev/null
      make -C "$TARGET"
    )
    echo "QNX binaries: $TARGET/build/qnx/"
    ;;
  host)
    if on_windows; then
      MSYS_NO_PATHCONV=1 wsl.exe -d "$DIST" -u root -- make -C "$(wsl_path "$TARGET")" HOST=1 test | tr -d '\0'
      exit "${PIPESTATUS[0]}"
    else
      make -C "$TARGET" HOST=1 test
    fi
    ;;
  *)
    echo "usage: $0 [host|qnx]" >&2
    exit 2
    ;;
esac

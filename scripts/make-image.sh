#!/usr/bin/env bash
# Build QuakeStop's QNX 8.0 target: an x86_64 QEMU disk image made by the SDP's own mkqnximage, with
# root login over ssh by YOUR public key only. Nobody types a password, and none is set:
#   --ssh-ident=<key.pub>  installs the key as /data/home/root/.ssh/authorized_keys and leaves
#                          `PermitRootLogin yes` out of sshd_config (OpenSSH's default,
#                          prohibit-password, applies: root by key only)
#   --users=root/-         root is the only account, with no password (mkqnximage's '-'); the
#                          default list would add qnxuser and user1..user6 with password = user name,
#                          on uids 1000-1006, which QuakeStop's services use (1001-1007, 1010-1014).
#                          local/snippets/shadow_file.custom gives root a locked entry ('*'), which
#                          pam_qnx needs to open the key-authenticated session.
# Everything else is mkqnximage's default (procnto's -P 64, ASLR, secure procfs, DHCP on virtio-net,
# sshd + scp + sftp-server, toybox, slay/pidin/on/use), plus room on /data for the 75-event
# validation corpus. The image is written under app/qnx/image/ (gitignored): output/disk-qemu.vmdk
# boots in QEMU from the disk alone. Boot it with scripts/qemu-run.sh (QS_IMAGE=mkqnximage).
#
# Usage:  scripts/make-image.sh <ssh public key file> [extra mkqnximage options]
#   e.g.  ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/qs_qnx && scripts/make-image.sh ~/.ssh/qs_qnx.pub
# Runs where the QNX SDP 8.0 host tools run (Git Bash on Windows, or Linux).
# Environment:
#   QNX_SDP       SDP install directory (qnxsdp-env.sh / .bat)  (default $HOME/qnx800; on Linux
#                 not needed when the SDP environment is already sourced)
#   QS_IMAGE_DIR  mkqnximage working directory                 (default app/qnx/image)
#   QS_IMAGE_RAM  RAM recorded in the image's QEMU settings     (default 2G; qemu-run.sh sets its own)
#   QS_IMAGE_DATA extra MB on the /data partition               (default 1024)
set -euo pipefail

[ $# -ge 1 ] || { sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 2; }
KEY="$1"; shift
[ -f "$KEY" ] || { echo "make-image: no such public key file: $KEY" >&2; exit 2; }
# exactly one public key line (never a private key)
grep -q 'PRIVATE KEY' "$KEY" && { echo "make-image: $KEY is a private key: pass the .pub file" >&2; exit 2; }
[ "$(grep -c . "$KEY")" = 1 ] && grep -Eq '^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]+( .*)?$' "$KEY" \
  || { echo "make-image: $KEY is not a single OpenSSH public key line" >&2; exit 2; }

HERE="$(cd "$(dirname "$0")/.." && pwd)"
DIR="${QS_IMAGE_DIR:-$HERE/qnx/image}"
RAM="${QS_IMAGE_RAM:-2G}"
DATA="${QS_IMAGE_DATA:-1024}"
[[ "$RAM" =~ ^[1-9][0-9]*[MG]$ ]] || { echo "make-image: bad QS_IMAGE_RAM: $RAM" >&2; exit 2; }
[[ "$DATA" =~ ^[1-9][0-9]{0,5}$ ]] || { echo "make-image: bad QS_IMAGE_DATA: $DATA" >&2; exit 2; }

SDP="${QNX_SDP:-$HOME/qnx800}"
mkdir -p "$DIR"
# The key is copied into the image directory so the build never depends on where it came from.
cp "$KEY" "$DIR/root_authorized_keys"
OPTS=(--noprompt --force --build
      --type=qemu --arch=x86_64
      --ssh-ident=root_authorized_keys
      --users=root/-
      --hostname=quakestop
      --cpu=2 --ram="$RAM"
      --data-size="$DATA" --data-inodes=20000
      "$@")
cd "$DIR"
# sshd's host keys (--sshd-pregen, the default): made here, once, so they stay the same across
# rebuilds. mkqnximage would run ssh-keygen itself, but under the SDP's bash on Windows its
# `-N ''` (empty passphrase) argument is lost and ssh-keygen stops at a prompt.
mkdir -p local/misc_files
for t in rsa ed25519; do
  if [ ! -f "local/misc_files/ssh_host_${t}_key" ]; then
    ssh-keygen -q -t "$t" -N '' -C '' -f "local/misc_files/ssh_host_${t}_key" </dev/null
    rm -f local/ssh-ident          # mkqnximage rewrites it (a known_hosts file for these keys)
  fi
done
# root's shadow entry: '*' is no crypt() result, so no password can ever match (locked); key login
# only. --users=root/- alone leaves root with NO shadow line, and then sshd accepts the key but
# pam_qnx's account check refuses the session ("Server accepts key", then "Connection closed").
# The other fields follow the SDP's own images (last change in seconds, no ageing).
mkdir -p local/snippets
[ -f local/snippets/shadow_file.custom ] || printf 'root:*:%s:0:0:0:0:0:0\n' "$(date +%s)" >local/snippets/shadow_file.custom
case "${OSTYPE:-}" in
  msys*|cygwin*)
    # Windows: the SDP ships its own bash/MSYS runtime and mkqnximage must run under it, with the
    # environment qnxsdp-env.bat sets. Sourcing qnxsdp-env.sh in Git Bash puts the SDP first on PATH,
    # but Git Bash's runtime hands the SDP's bash an almost empty environment (no QNX_TARGET), and
    # MSYS paths (/c/...) mean nothing to it. So this goes through cmd, as the SDP's mkqnximage.bat
    # expects.
    [ -f "$SDP/qnxsdp-env.bat" ] || { echo "make-image: no QNX SDP at $SDP (set QNX_SDP)" >&2; exit 1; }
    for o in "${OPTS[@]}"; do   # nothing cmd.exe would interpret
      [[ "$o" =~ ^--[a-z0-9-]+(=[A-Za-z0-9_./:+@-]*)?$ ]] || { echo "make-image: option not allowed on Windows: $o" >&2; exit 2; }
    done
    CMDF="$DIR/.mkqnximage.cmd"
    printf '@echo off\r\ncall "%s" >nul\r\n@echo off\r\ncd /d "%s"\r\nmkqnximage.bat %s\r\n' \
      "$(cygpath -w "$SDP/qnxsdp-env.bat")" "$(cygpath -w "$DIR")" "${OPTS[*]}" >"$CMDF"
    echo "+ mkqnximage ${OPTS[*]}"
    MSYS_NO_PATHCONV=1 cmd.exe /c "$(cygpath -w "$CMDF")"
    ;;
  *)
    if [ -z "${QNX_HOST:-}" ] || [ -z "${QNX_TARGET:-}" ]; then
      [ -f "$SDP/qnxsdp-env.sh" ] || { echo "make-image: no QNX SDP at $SDP (set QNX_SDP)" >&2; exit 1; }
      # shellcheck disable=SC1091
      . "$SDP/qnxsdp-env.sh" >/dev/null
    fi
    command -v mkqnximage >/dev/null || { echo "make-image: mkqnximage not on PATH after sourcing the SDP" >&2; exit 1; }
    echo "+ mkqnximage ${OPTS[*]}"
    mkqnximage "${OPTS[@]}"
    ;;
esac
[ -f output/disk-qemu.vmdk ] || { echo "make-image: mkqnximage wrote no output/disk-qemu.vmdk" >&2; exit 1; }
echo "image: $DIR/output/disk-qemu.vmdk"
echo "boot:  QS_IMAGE=mkqnximage scripts/qemu-run.sh   (inside WSL/Linux, as root)"

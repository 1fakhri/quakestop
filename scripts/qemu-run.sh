#!/usr/bin/env bash
# Boot the QNX 8.0 target in QEMU/KVM inside WSL2 (run as root in WSL:
#   wsl.exe -d qnx-ubuntu -u root -- bash /mnt/c/.../app/scripts/qemu-run.sh).
# Two images (QS_IMAGE):
#   mkqnximage  QuakeStop's own image, built by scripts/make-image.sh <your key.pub> with the SDP's
#               mkqnximage: root ssh by that key only, no password anywhere, no login step
#   qsti        the QNX 8.0 Quick Start Target Image (root ssh needs a key installed once over the
#               serial console)
#   default     mkqnximage when app/qnx/image/output/disk-qemu.vmdk exists, else qsti
# The image on disk stays untouched: all writes go to a qcow2 overlay in $QS_QSTI_DIR (one per
# image). The mkqnximage overlay is recreated when the image is newer (a rebuild): deploy again.
# User-mode networking (no bridge, no sudo on the host): SSH 2222->22 and statusd 5544->5544 are
# forwarded to the WSL/host loopback only (hostfwd bound to 127.0.0.1). Serial console on a unix socket
# ($QS_QSTI_DIR/serial.sock, e.g. `socat - UNIX-CONNECT:.../serial.sock`), QEMU monitor on
# monitor.sock. Runs daemonized; the pid is in $QS_QSTI_DIR/qemu.pid (whichever image runs; one at a time).
# Environment (defaults suit a memory-constrained host; the plan's full size is 4 CPUs / 4 GB):
#   QS_IMAGE      mkqnximage | qsti                 (default: see above)
#   QS_IMAGE_SRC  directory holding the mkqnximage disk-qemu.vmdk (default app/qnx/image/output)
#   QSTI_SRC      directory holding the QSTI disk-qemu.vmdk  (default: the SDP's QSTI build output)
#   QS_QSTI_DIR   overlay/socket directory          (default /root/qsti/qemu)
#   QS_QEMU_CPUS  vCPUs                             (default 2)
#   QS_QEMU_MEM   memory in MB                      (default 2048)
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
QSTI_SRC="${QSTI_SRC:-/mnt/c/Users/user/qnx800/images/qemu/qemu/output}"
IMG_SRC="${QS_IMAGE_SRC:-$HERE/qnx/image/output}"
WORK="${QS_QSTI_DIR:-/root/qsti/qemu}"
MEM="${QS_QEMU_MEM:-2048}"
CPUS="${QS_QEMU_CPUS:-2}"
IMAGE="${QS_IMAGE:-}"
if [ -z "$IMAGE" ]; then
  if [ -f "$IMG_SRC/disk-qemu.vmdk" ]; then IMAGE=mkqnximage; else IMAGE=qsti; fi
fi
mkdir -p "$WORK"
if [ -f "$WORK/qemu.pid" ] && kill -0 "$(cat "$WORK/qemu.pid")" 2>/dev/null; then
  echo "qemu-run: QEMU already running (pid $(cat "$WORK/qemu.pid")): stop it first" >&2; exit 1
fi
EXTRA=()
case "$IMAGE" in
  qsti)
    SRC="$QSTI_SRC/disk-qemu.vmdk"; OVL="$WORK/overlay.qcow2" ;;
  mkqnximage)
    SRC="$IMG_SRC/disk-qemu.vmdk"; OVL="$WORK/overlay-mkqnximage.qcow2"
    [ -f "$SRC" ] || { echo "qemu-run: no $SRC: build it with scripts/make-image.sh <key.pub>" >&2; exit 1; }
    # a rebuilt image invalidates the overlay written on top of the old one
    if [ -f "$OVL" ] && { [ "$SRC" -nt "$OVL" ] || [ "$IMG_SRC/disk-qemu" -nt "$OVL" ]; }; then
      echo "qemu-run: image rebuilt since the overlay was made: new overlay (deploy again)"; rm -f "$OVL"
    fi
    # mkqnximage's own QEMU settings (qemu/runimage): a virtio RNG for the random service
    EXTRA=(-object rng-random,filename=/dev/urandom,id=rng0 -device virtio-rng-pci,rng=rng0) ;;
  *) echo "qemu-run: QS_IMAGE must be mkqnximage or qsti, not '$IMAGE'" >&2; exit 2 ;;
esac
if [ ! -f "$OVL" ]; then
  qemu-img create -q -f qcow2 -b "$SRC" -F vmdk "$OVL"
fi
echo "qemu-run: booting the $IMAGE image ($SRC; overlay $OVL)"
ACCEL="-enable-kvm -cpu host"; [ -e /dev/kvm ] || ACCEL="-cpu max"
exec qemu-system-x86_64 $ACCEL -smp "$CPUS" -m "$MEM" \
  -drive file="$OVL",format=qcow2,if=ide \
  -netdev user,id=net0,hostfwd=tcp:127.0.0.1:2222-:22,hostfwd=tcp:127.0.0.1:5544-:5544 \
  -device virtio-net-pci,netdev=net0 \
  "${EXTRA[@]}" \
  -display none -vga none \
  -serial unix:"$WORK/serial.sock",server,nowait \
  -monitor unix:"$WORK/monitor.sock",server,nowait \
  -pidfile "$WORK/qemu.pid" -daemonize

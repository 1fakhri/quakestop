#!/usr/bin/env bash
# Boot the QNX 8.0 Quick Start Target Image (QSTI) in QEMU/KVM inside WSL2 (run as root in WSL:
#   wsl.exe -d qnx-ubuntu -u root -- bash /mnt/c/.../app/scripts/qemu-run.sh).
# The downloaded disk stays untouched: all writes go to a qcow2 overlay in $QS_QSTI_DIR.
# User-mode networking (no bridge, no sudo on the host): SSH 2222->22 and statusd 5544->5544 are
# forwarded to the WSL/host loopback only (hostfwd bound to 127.0.0.1). Serial console (root ksh) on a unix socket
# ($QS_QSTI_DIR/serial.sock, e.g. `socat - UNIX-CONNECT:.../serial.sock`), QEMU monitor on
# monitor.sock. Runs daemonized; the pid is in $QS_QSTI_DIR/qemu.pid.
# Environment (defaults suit a memory-constrained host; the plan's full size is 4 CPUs / 4 GB):
#   QSTI_SRC      directory holding disk-qemu.vmdk  (default: the SDP's QSTI build output)
#   QS_QSTI_DIR   overlay/socket directory          (default /root/qsti/qemu)
#   QS_QEMU_CPUS  vCPUs                             (default 2)
#   QS_QEMU_MEM   memory in MB                      (default 2048)
set -euo pipefail
QSTI_SRC="${QSTI_SRC:-/mnt/c/Users/user/qnx800/images/qemu/qemu/output}"
WORK="${QS_QSTI_DIR:-/root/qsti/qemu}"
MEM="${QS_QEMU_MEM:-2048}"
CPUS="${QS_QEMU_CPUS:-2}"
mkdir -p "$WORK"
if [ ! -f "$WORK/overlay.qcow2" ]; then
  qemu-img create -q -f qcow2 -b "$QSTI_SRC/disk-qemu.vmdk" -F vmdk "$WORK/overlay.qcow2"
fi
ACCEL="-enable-kvm -cpu host"; [ -e /dev/kvm ] || ACCEL="-cpu max"
exec qemu-system-x86_64 $ACCEL -smp "$CPUS" -m "$MEM" \
  -drive file="$WORK/overlay.qcow2",format=qcow2,if=ide \
  -netdev user,id=net0,hostfwd=tcp:127.0.0.1:2222-:22,hostfwd=tcp:127.0.0.1:5544-:5544 \
  -device virtio-net-pci,netdev=net0 \
  -display none -vga none \
  -serial unix:"$WORK/serial.sock",server,nowait \
  -monitor unix:"$WORK/monitor.sock",server,nowait \
  -pidfile "$WORK/qemu.pid" -daemonize

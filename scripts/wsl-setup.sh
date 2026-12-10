#!/usr/bin/env bash
# One-time, idempotent setup of the WSL2 Ubuntu 24.04 distro (default name qnx-ubuntu) that runs
# QEMU, the host-side unit tests and the ssh/scp transport to the QNX target. Run as root inside
# WSL:  wsl.exe -d qnx-ubuntu -u root -- bash /mnt/c/.../app/scripts/wsl-setup.sh
# Never run by tests. Safe to re-run: installs only what is missing and never overwrites a key
# or an existing `Host qnx` entry.
#   packages  qemu-system-x86 qemu-utils socat openssh-client build-essential
#   ssh key   /root/.ssh/qs_qnx (ed25519, no passphrase) for the target's root account
#   ssh alias Host qnx -> 127.0.0.1:2222 (the QEMU user-net forward), User root
# The target image is then built with that public key (root login by key only, no password):
#   from Git Bash in app/:  scripts/make-image.sh <a copy of /root/.ssh/qs_qnx.pub>  (README "Run it")
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run as root inside WSL" >&2; exit 1; }

PKGS=(qemu-system-x86 qemu-utils socat openssh-client build-essential)
MISSING=()
for p in "${PKGS[@]}"; do
  dpkg -s "$p" >/dev/null 2>&1 || MISSING+=("$p")
done
if [ ${#MISSING[@]} -gt 0 ]; then
  echo "installing: ${MISSING[*]}"
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${MISSING[@]}"
else
  echo "packages: all present"
fi

[ -e /dev/kvm ] && echo "kvm: /dev/kvm present (QEMU will use -enable-kvm)" \
               || echo "kvm: /dev/kvm missing (QEMU falls back to TCG, much slower)"

mkdir -p /root/.ssh
chmod 700 /root/.ssh
if [ ! -f /root/.ssh/qs_qnx ]; then
  ssh-keygen -q -t ed25519 -N '' -C quakestop-qnx -f /root/.ssh/qs_qnx
  echo "ssh key: created /root/.ssh/qs_qnx"
else
  echo "ssh key: /root/.ssh/qs_qnx exists"
fi

touch /root/.ssh/config
chmod 600 /root/.ssh/config
if ! grep -q '^Host qnx$' /root/.ssh/config; then
  cat >> /root/.ssh/config <<'EOF'
Host qnx
  HostName 127.0.0.1
  Port 2222
  User root
  IdentityFile /root/.ssh/qs_qnx
  StrictHostKeyChecking accept-new
  UserKnownHostsFile /root/.ssh/known_hosts_qnx
EOF
  echo "ssh alias: added Host qnx"
else
  echo "ssh alias: Host qnx exists"
fi

echo
echo "Next, from Git Bash in app/: build the QNX image with this key (root login by key only, no password):"
echo "  MSYS_NO_PATHCONV=1 wsl.exe -d qnx-ubuntu -u root -- cat /root/.ssh/qs_qnx.pub > qnx/qs_qnx.pub"
echo "  scripts/make-image.sh qnx/qs_qnx.pub"
echo "Then: scripts/qemu-run.sh (in WSL as root), and check with: ssh qnx uname -a   (expect QNX ... 8.0)"

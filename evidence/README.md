# Evidence

Raw output captured on a real QNX 8.0 target. Nothing here is edited by hand.

## smoke/ (captured 2026-12-10, 19:45–20:05 UTC)

The target is QuakeStop's own QNX 8.0 x86_64 image. It was built by `scripts/make-image.sh` (the SDP's `mkqnximage`, with root ssh by key only and no password), booted in QEMU/KVM under WSL2 by `scripts/qemu-run.sh` (2 vCPU, 2 GB), and deployed by `scripts/deploy-target.sh` (through `scripts/run-quakestop.sh --no-start --no-console`). Every command ran over `ssh qnx` (127.0.0.1:2222), with no login step.

| File | What it is |
|---|---|
| `smoke/target-info.txt` | `uname -a`, `pidin info` and `pidin -f an` before the smoke run. After the run: procnto's arguments (`pidin -p 1 arg`, no `-P`, so the default 64), the sshd settings, a refused password/keyboard-interactive login, `/etc/shadow` user and password fields only (`root:*`), `/etc/passwd`, disk use, the deployed `/data/quakestop`, and the missing `nc`. |
| `smoke/target_smoke.log` | Full output of `sh /data/quakestop/tests/target_smoke.sh 1 2 3 4 6` on the target, run as root with QuakeStop stopped. Section 5 (the supervisor drills) was not run here. Summary line: `== 99 passed, 19 failed, 0 known discrepancies ==`. |

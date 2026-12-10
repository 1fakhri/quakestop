# Evidence

Raw output captured on a real QNX 8.0 target. Nothing here is edited by hand.

## smoke/ (captured 2026-12-10, 19:45–20:05 UTC)

The target is QuakeStop's own QNX 8.0 x86_64 image. It was built by `scripts/make-image.sh` (the SDP's `mkqnximage`, with root ssh by key only and no password), booted in QEMU/KVM under WSL2 by `scripts/qemu-run.sh` (2 vCPU, 2 GB), and deployed by `scripts/deploy-target.sh` (through `scripts/run-quakestop.sh --no-start --no-console`). Every command ran over `ssh qnx` (127.0.0.1:2222), with no login step.

| File | What it is |
|---|---|
| `smoke/target-info.txt` | `uname -a`, `pidin info` and `pidin -f an` before the smoke run. After the run: procnto's arguments (`pidin -p 1 arg`, no `-P`, so the default 64), the sshd settings, a refused password/keyboard-interactive login, `/etc/shadow` user and password fields only (`root:*`), `/etc/passwd`, disk use, the deployed `/data/quakestop`, and the missing `nc`. |
| `smoke/target_smoke.log` | Full output of `sh /data/quakestop/tests/target_smoke.sh 1 2 3 4 6` on the target, run as root with QuakeStop stopped. Section 5 (the supervisor drills) was not run here. Summary line: `== 99 passed, 19 failed, 0 known discrepancies ==`. |

## smoke/ runs after the fixes (2026-12-10, UTC)

Same target, image and deploy path as above. Each log is the full output of `sh /data/quakestop/tests/target_smoke.sh` (all six sections, including §5, the supervisor drills), run as root with QuakeStop stopped, from the build at the commits named. The fixes and their evidence are described in commits 89eede3..HEAD.

| File | Build | Summary line | Notes |
|---|---|---|---|
| `smoke/target_smoke.log` | 1c2b4fb | `== 99 passed, 19 failed, 0 known discrepancies ==` | First run, sections 1 2 3 4 6 only (above). |
| `smoke/target_smoke-20261210T202356Z.log` | 8713a2c | `== 171 passed, 13 failed, 1 known discrepancies ==` | All sections. Remaining failures were test bugs found by this run, since fixed: case F's station outage was not controlled (a 2.15 s outage, so a 150 ms gap); §4's stream-order grep used BRE `\|`, which this image's toybox grep lacks; §4 left its asset_ctl processes running, so in §5 every supervisor-spawned asset crash-looped on `name_attach: File exists` (9 failures). The trailer `# exit status 0` is a capture artifact: `wsl.exe` ran that `echo $?` in WSL, not on the target. |
| `smoke/target_smoke-20261210T205148Z.log` | 8713a2c + those test fixes | `== 180 passed, 0 failed, 1 known discrepancies ==` | All sections, clean. The KNOWN is H1's connect check: QNX 8.0's `name_open` sends no `_IO_CONNECT`, so a uid holding PROCMGR_AID_CONNECTION connects to `qs/asset/<id>`; the asset's per-pulse sender check drops its pulses (checked). A ruling is pending. The `WARN` is the image's sshd thread at priority 10 (docs/priorities.md: logged, not a failure). No exit-status trailer: a §4 probe read the rest of the ssh-fed command script (since fixed: the smoke now reads no stdin). |

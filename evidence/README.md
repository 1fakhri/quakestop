# Evidence

Raw output captured on a real QNX 8.0 target. Nothing here is edited by hand.

## Latest results (2026-12-12)

| What | Result | File |
|---|---|---|
| On-target smoke, all six sections | `== 180 passed, 0 failed, 0 known discrepancies ==` | `smoke/target_smoke-20261212T154546Z.log` |
| Console smoke (stop, no-stop, drill) | `smoke-api: 0 failed` | `smoke/smoke-api-20261212T162637Z.log` |
| Validation, 73 real events on QNX | stop correct 17, missed 1, false stop 4, no-stop correct 51 | `validation/run-mxk9dw4f-b7323c.json` |
| Drill "all four faults in one earthquake" | pass: same decision (stop), 1.7 ms apart | `drills/dr-1797092975476-all.json` |

## smoke/ runs on 2026-12-12 (build d3fa84d)

Same target, image and deploy path as below; the default demo events were deployed with `scripts/run-quakestop.sh --deploy --no-start --no-console`, as `scripts/smoke.sh` does. The two parts of `scripts/smoke.sh` were run as separate commands, so each has its own log.

| File | What it is | Summary line |
|---|---|---|
| `smoke/target_smoke-20261212T154546Z.log` | `sh /data/quakestop/tests/target_smoke.sh` (all six sections, including §5, the supervisor drills), run as root on the target with QuakeStop stopped, from the QNX build at d3fa84d | `== 180 passed, 0 failed, 0 known discrepancies ==` |
| `smoke/smoke-api-20261212T161427Z.log` | `node scripts/smoke-api.mjs` through the console's API, QuakeStop running: Ridgecrest stops the line, Napa does not, `drill all` passes | `smoke-api: 0 failed` |
| `smoke/smoke-api-20261212T162637Z.log` | The same, rerun after the bridge fix 088da43 (see drills/ below). This is the run that produced the drill record. | `smoke-api: 0 failed` |

- The earlier H1 discrepancy is now a pass: §5 checks that a pulse from a uid that may connect to `qs/asset/<id>` is dropped by the asset's own per-pulse sender check (`H1, KL-10`). That is why the count of known discrepancies is now 0.
- The `WARN` in §5 is the image's sshd thread at priority 10 (docs/priorities.md: logged, not a failure).
- In both console runs the Ridgecrest stop is decided by vote 2.96 s after the decided event's first trigger, at estimated MMI 6.26, and both trains reach 0 km/h. Worst decide-to-command was 56 µs in the first run and 544 µs in the second. Napa's highest level is 1 (slow), matching its no-stop label.
- A first attempt at the on-target smoke was stopped in section 2 and is not kept. Its section 1 latency checks failed (p99 error 5.4 to 8.2 ms against a 5 ms limit) because a `qcc` build was running on the same host during the replay and took CPU from QEMU. With the host idle, the rerun above passed everything (the earlier run on 2026-12-10 measured a p99 error of 1.5 ms).

## validation/ (2026-12-12)

| File | What it is |
|---|---|
| `validation/run-mxk9dw4f-b7323c.json` | The validation set replayed on QNX 8.0, one event at a time, through the console's Validation run (`node scripts/smoke-api.mjs --validate validation`). 73 events (the set after duplicate catalogue entries were removed, df6dd57). Stop correct (TP) 17, missed (FN) 1, false stop (FP) 4, no-stop correct (TN) 51. Warning time median −0.93 s over the 17 stops. Decide-to-command median 72 µs, worst 259 µs. No timeouts, no errors. |
| `validation/before-statusd-fix-run-mxi2epx6-29e350.json` | Kept as the record from before a fix. In that run statusd named a detector event by its sequence number alone. The detector restarts for every replay, so each replay's first event is seq 1 again, and statusd dropped a replay's event 1 (its triggers and its stop decision) whenever the previous replay had also ended on seq 1. Its misses are therefore not real (the statusd seq bug, fixed in 045078e and 3fe2ebc). Use run-mxk9dw4f-b7323c for results. |

## drills/ (2026-12-12)

The drill is `drill all`, started from the console: the 2019 Ridgecrest M7.1 is replayed with all four faults at once. A CPU hog runs four busy threads at priority 15. A seismometer flat-lines. The forecaster is killed. A train's controller (T2) is killed mid-braking. The supervisor on QNX compares this run with a clean replay of the same recording.

| File | What it is |
|---|---|
| `drills/dr-1797092975476-all.json` | The bridge's drill record: the supervisor's verdict (`pass`, `level 2=2, dt -1.7 ms, 5/5 safe, rst fc=1 T2=1`), the faults the target's own lines showed, and the two events it compares |
| `drills/dr-1797092975476-all-baseline-event.json` | The clean run's event (ev-1797092704125-eafdbe) |
| `drills/dr-1797092975476-all-drilled-event.json` | The faulted run's event (ev-1797093012005-eafdbe) |
| `drills/before-link-fix-dr-1797092244079-all.json` | The first `drill all` (also a pass, dt +0.2 ms), kept as the record from before the fix. Its baseline link points at the wrong event: an earlier event of the same replay that closed with one trigger and no decision. Fixed in 088da43; the console would have shown "Disputed" for it. |

"Same decision, same time", from the two event records:

| | Clean run | With all four faults |
|---|---|---|
| Decision | stop (level 2) | stop (level 2) |
| First trigger to decision | 2.963 s | 2.961 s (1.7 ms sooner; the limit is ±20 ms) |
| Decide-to-command (µs, per asset) | T1 221, T2 316, E-CEN 412, X-CEN 460, D-CEN 544 (median 412, worst 544) | T1 56, E-CEN 83, X-CEN 96, D-CEN 109 (median 83, worst 109) |
| Safe state confirmed in the event record | 5/5 | 4/5 (T2: see below) |

Known issue shown by this drill (not fixed): the killed train controller T2 restarted 12.2 s after its SIGKILL, not 100 ms after. Its restart snapshot was then older than the 2 s limit, so it started fresh instead of resuming its stop. It was commanded again 15.1 s after the decision and reached a safe state (the supervisor counts 5/5). The event record has no T2 command at the decision and no T2 safe time, which is why it shows 4/5. The cause is a QNX scheduling effect: a SIGKILLed process is not reaped until each of its threads has run. The controller's log thread is at priority 10, below the drill's priority-15 CPU hog, so the controller cannot finish dying until the hog stops. On this target a one-thread process at priority 10 took about 4.9 s to disappear after `kill -9` with the hog running, and one at priority 30 took about 0.1 s.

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

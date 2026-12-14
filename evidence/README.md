# Evidence

Raw output captured on a real QNX 8.0 target. Nothing here is edited by hand.

## Latest results (2026-12-12, after fix round 1, 7f682c1: station_rm on a fixed-priority channel)

| What | Result | File |
|---|---|---|
| On-target smoke, all six sections | `== 198 passed, 0 failed, 0 known discrepancies ==` | `smoke/target_smoke-20261212T183327Z.log` |
| Console smoke (stop, no-stop, drill) | `smoke-api: 0 failed` (the drill's event record 5/5 safe) | `smoke/smoke-api-20261212T190153Z.log` |
| Validation, 73 real events on QNX | stop correct 17, missed 1, false stop 4, no-stop correct 51 | `validation/run-mxk9dw4f-b7323c.json` |
| Drill "all four faults in one earthquake" | pass: same decision (stop), 0.6 ms apart, 5/5 safe in the event record; the killed T2 resumed its stop from a 168 ms old snapshot | `drills/dr-1797102420582-all.json` |
| Station read latency, old vs new station_rm, under the drill hog | the FIFO 70 (detector-priority) reader: p50 0.015 ms, p99 ≤ 0.168 ms, max 0.216 ms (new) against p50 0.018, p99 ≤ 0.231, max 0.334 ms (old) | `smoke/read-latency-ab-20261212T1825Z.txt` |

## Detector priority A/B (2026-12-14, build 4ad78a9)

`smoke/prio-ab-20261214T023847Z.log`: `target/tests/prio_ab.sh` run twice per case on the target, QuakeStop stopped; smoke §2's set-up, the Ridgecrest replay each time, only the detector's `-p` changed. **Detector at 70:** level-2 stop 2963 / 2960 ms after the first trigger clean, 2961 / 2960 ms under four non-root FIFO 63 spinners (`qs_hog -t 4 -p 63 -U 4242`, 65 s, both CPUs); commands 6–38 µs later; longest heartbeat gap at the asset ≤ 52.8 ms. **Detector at 60** (the first layout) under the same spinners: no event, no decision, no command in the 70 s it ran, and no heartbeat reached the asset for 65.0 s (the spinners' whole run), both runs. The detector's own `hb_late` reads 1 there: its timer pulses queue while it is starved and go out in a burst, so the asset-side gap is the number to read.

## smoke/ and drills/ after fix round 1 (2026-12-12, build 7f682c1)

The change: station_rm's resource-manager channel is its own `_NTO_CHF_FIXED_PRIORITY` channel, so every request (the detector's, the replayer's, the forecaster's and the wave reader's reads, a stranger's refused open) is served at 68 and no pool thread ever runs at a client's priority; a stranger's open is refused by uid before any lock (docs/priorities.md, "Channels", and the ruling there). Deployed with `scripts/run-quakestop.sh --deploy --no-start --no-console`.

| File | What it is | Summary line |
|---|---|---|
| `smoke/target_smoke-20261212T183327Z.log` | `sh /data/quakestop/tests/target_smoke.sh` (all six sections), as root on the target with QuakeStop stopped and the host idle. New: case H has a stranger (4242) send read-opens to a station from FIFO 63 through the FIFO 63 spinner (all 1,700,995 refused with EACCES, station_rm's threads all at ≥ 64, the decision 2960 ms after the first trigger, as case A); the restart-age limit is 1000 ms (the all drill's T2: 170 ms; T1 killed under the spinner: 168 ms); 2 s after that kill T1's watchdog had tripped and recovered (the detector's heartbeats reached it again under the spinner) | `== 198 passed, 0 failed, 0 known discrepancies ==` |
| `smoke/smoke-api-20261212T190153Z.log` | `node scripts/smoke-api.mjs` through the console's API, QuakeStop running: Ridgecrest stops the line, Napa does not, `drill all` passes with the drilled event 5/5 safe | `smoke-api: 0 failed` |
| `smoke/read-latency-ab-20261212T1825Z.txt` | `on -p 64 sh target/tests/read_latency_ab.sh` four times on the target, QuakeStop stopped: old (fb45cea's station_rm, inheriting channel with `pool_block`), new, new, old. Each run: the Cianjur event replayed for 30 s; on each of its 3 stations a select() reader at FIFO 70 (the detector's priority), one at 20 (the forecaster's) and one at 18 (the wave reader's); `qs_hog -t 4 -p 15` (the drill hog) through the replay. `dlv` is read() return minus station_rm's arrival stamp | every reader 300/300 packets, no gaps; see below |

- **What serving the low-priority readers at 68 costs the detector: nothing measurable.** The FIFO 70 reader (6 reader-runs each): new p50 0.014–0.057 ms, p99 ≤ 0.168 ms, max 0.216 ms; old p50 0.016–0.067 ms, p99 ≤ 0.231 ms, max 0.334 ms. The FIFO 20 and 18 readers got faster (p99 ≤ 0.531 against ≤ 0.761 ms; max 0.988 against 1.327 ms): their requests now run at 68 instead of at 18 or 20.
- **The decision under the drill hog is unchanged.** The all drill: 2.9604 s (clean) and 2.9610 s (faulted) from the first trigger to the decision, against 2.9608 and 2.9609 s before fix round 1 (dr-1797097850411). Decide-to-command over the 5 assets: clean median 30 / worst 40 µs, faulted median 84 / worst 134 µs (before: 67 / 82 and 111 / 168 µs).
- The `WARN` in §5 is still the image's sshd thread at priority 10 (not QuakeStop's; logged, not a failure).

## smoke/ and drills/ after the priority fix (2026-12-12, build 9232ba5; superseded by fix round 1 above)

The fix: every thread of a stop-path process (station_rm, detector, replayer, asset_ctl, supervisor) now runs above the non-root ceiling 63. Log, qs_link and helper threads moved to 64, and station_rm's pool threads go back to 68 before every receive (docs/priorities.md, "Every thread, and why"). Same target, image and deploy path as below; the default demo events were deployed with `scripts/run-quakestop.sh --deploy --no-start --no-console`.

| File | What it is | Summary line |
|---|---|---|
| `smoke/target_smoke-20261212T172009Z.log` | `sh /data/quakestop/tests/target_smoke.sh` (all six sections), run as root on the target with QuakeStop stopped and the host idle. It has 16 new checks (3d4e34f, e56eaf9): every thread of each stop-path process at ≥ 64 under case H's non-root FIFO 63 spinner, under the cpu_hog drill's FIFO 15 hog, and under a spinner with QuakeStop up; the all drill's SIGKILLed T2 resumed from a snapshot ≤ 2 s old; an asset SIGKILLed under the spinner was reaped and resumed the same way | `== 196 passed, 0 failed, 0 known discrepancies ==` |
| `smoke/smoke-api-20261212T174827Z.log` | `node scripts/smoke-api.mjs` through the console's API, QuakeStop running: Ridgecrest stops the line, Napa does not, `drill all` passes, and (new check) its drilled event record has every asset safe | `smoke-api: 0 failed` |

- **The same new checks on the build before the fix (d3fa84d's binaries)** all failed: sections 2 and 5 gave `== 69 passed, 15 failed ==`. The failures were link threads at 25, log threads at 10, and station_rm pool threads parked at 18 and 20 (one was a test bug, fixed in e56eaf9). The all drill's T2 started fresh from a snapshot 12.2 s old. An asset SIGKILLed under the spinner was not restarted within 7 s. The console smoke's new check failed with `4/5 assets safe ... T2 NOT safe (commanded 15.1 s after the decision)`. Those logs are not kept here; the run is described in `.superpowers/sdd/plan/prio-fix-report.md`.
- In the new on-target log: the all drill's T2 resumed from a 168 ms old snapshot. Under the FIFO 63 spinner, the killed asset T1 resumed from a 150 ms old snapshot. Case H decided 2960 ms after the first trigger (case A: 2961 ms), with `hb_late=0`.
- The `WARN` in §5 is still the image's sshd thread at priority 10 (not QuakeStop's; logged, not a failure).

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
| `drills/dr-1797102420582-all.json` | **After fix round 1 (7f682c1).** The bridge's drill record: `pass`, `level 2=2, dt +0.6 ms, 5/5 safe, rst fc=1 T2=1` |
| `drills/dr-1797102420582-all-baseline-event.json` | Its clean run's event (ev-1797102149260-f76b89, reused from the console smoke's Ridgecrest replay): 5/5 safe |
| `drills/dr-1797102420582-all-drilled-event.json` | Its faulted run's event (ev-1797102457162-f76b89): 5/5 safe; T2, SIGKILLed mid-braking, resumed from a 168 ms old snapshot |
| `drills/dr-1797097850411-all.json` | **After the priority fix (9232ba5).** The bridge's drill record: `pass`, `level 2=2, dt +0.0 ms, 5/5 safe, rst fc=1 T2=1` |
| `drills/dr-1797097850411-all-baseline-event.json` | Its clean run's event (ev-1797097579091-5c64e0): 5/5 safe |
| `drills/dr-1797097850411-all-drilled-event.json` | Its faulted run's event (ev-1797097886991-5c64e0): 5/5 safe, T2 commanded at the decision and safe 22.2 s after it, like the clean run |
| `drills/before-link-fix-dr-1797092244079-all.json` | The first `drill all` (also a pass, dt +0.2 ms), kept as the record from before the fix. Its baseline link points at the wrong event: an earlier event of the same replay that closed with one trigger and no decision. Fixed in 088da43; the console would have shown "Disputed" for it. |

"Same decision, same time", from the two event records:

| | Clean run | With all four faults |
|---|---|---|
| Decision | stop (level 2) | stop (level 2) |
| First trigger to decision | 2.963 s | 2.961 s (1.7 ms sooner; the limit is ±20 ms) |
| Decide-to-command (µs, per asset) | T1 221, T2 316, E-CEN 412, X-CEN 460, D-CEN 544 (median 412, worst 544) | T1 56, E-CEN 83, X-CEN 96, D-CEN 109 (median 83, worst 109) |
| Safe state confirmed in the event record | 5/5 | 4/5 (T2: see below) |

**Found by this drill, and fixed in 9232ba5.** The table above is the drill from before the fix (dr-1797092975476). The killed train controller T2 restarted 12.2 s after its SIGKILL, not 100 ms after. Its restart snapshot was then older than the 2 s limit, so it started fresh instead of resuming its stop. It was commanded again 15.1 s after the decision and reached a safe state (the supervisor counts 5/5). The event record has no T2 command at the decision and no T2 safe time, which is why it shows 4/5. The cause is a QNX scheduling effect: a SIGKILLed process is not reaped until each of its threads has run. The controller's log thread was at priority 10, below the drill's priority-15 CPU hog, so the controller could not finish dying until the hog stopped. On this target a one-thread process at priority 10 took about 4.9 s to disappear after `kill -9` with the hog running, and one at priority 30 took about 0.1 s. The fix puts every thread of the stop-path processes above 63 (docs/priorities.md). In the drill after it (dr-1797097850411), T2 was killed mid-braking, resumed from a 166 ms old snapshot with its stop command, and reached its safe state 22.2 s after the decision, as in the clean run. The event record shows 5/5 safe, the two decisions are 0.05 ms apart (2.9608 s from the first trigger in both), and decide-to-command was median 111 / worst 168 µs over all 5 assets.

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

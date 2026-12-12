# QuakeStop priority layout (QNX 8.0, SCHED_FIFO)

This is the single source for the layout. The numbers live in `target/include/qs_proto.h` (`QS_PRIO_*`, `QS_PRIO_STOP_AUX`, `QS_TELEMETRY_PRIO`), in `target/conf/procs.conf` (spawn priority, set by the supervisor with `POSIX_SPAWN_SETSCHEDPARAM`) and in each program's `-p` default.

**The stop path runs in the privileged band** (security gate 1, H1). procnto's `-P` (default 64; the QSTI's `procnto-smp-instr` line passes none) leaves priorities 1–63 to any process, root or not. A non-root process spinning at FIFO 63 on every CPU would starve anything at or below 63. So everything a stop needs runs above 63, where only a process with `PROCMGR_AID_PRIORITY` can go. That means **every thread** of a stop-path process (station_rm, detector, replayer, asset_ctl, supervisor), not only its control loop: its log, qs_link and helper threads run at `QS_PRIO_STOP_AUX` (64), and station_rm's pool threads wait at 68 (see "Every thread, and why" below):

**detector 70 > station_rm 68 > replayer 67 > assets 65 > supervisor 64 = every log, qs_link and helper thread of the stop path > (unprivileged band) statusd 30 > statusd's qs/supervisor link 25 > forecaster 20 > statusd wave reader 18 > qs_hog 15.**

| prio | who | why there |
|---|---|---|
| 70 | detector (station loop, control and heartbeat threads; its log and qs_link threads are at 64) | It makes the stop decision. Nothing on the box may delay it. Its heartbeats to the assets stop when its loop is wedged (150 ms) or when no station device has been open for 2 s (run 3, L-b): with nothing to read it cannot decide, so the assets go protection_degraded instead of looking protected. |
| 68 | station_rm (resmgr pool, health timer; its statusd link at 64) | It feeds the detector. Below the detector so a busy feed never delays a decision. A pool thread serves each client at the client's priority (inheritance, below), and goes back to 68 before every receive, so it never waits at a reader's 18 or 20. |
| 67 | replayer (replay loop; its two qs_link threads at 64) | It stands in for the sensor feed (station_rm's writer). |
| 65 | asset_ctl ×5 (control loop, tick timer; its log, qs_link and qs/supervisor-open helper threads at 64) | It acts on the decision within one tick, below the detector so a decision is never preempted by its own effect. |
| 64 | supervisor (main loop and its qs_link threads) | Above all the load it must survive (statusd, the forecaster, the hog, any local non-root spinner), so restarts and drill faults land on time. Below the stop path, so supervising never preempts a decision. |
| **64** | **every log, qs_link and helper thread of a stop-path process** (`QS_PRIO_STOP_AUX`): the detector's log thread and its links to statusd, the forecaster and each asset; each asset_ctl's log thread, statusd link and qs/supervisor-open helper; station_rm's statusd link; the replayer's links to statusd and the detector; the supervisor's links to statusd and each asset | Above any non-root load, so a SIGKILLed stop-path process is reaped, and restarted, at once (below), and a restarted asset is re-opened by the detector's link within about 1 s even under a 63 spinner. Never above a control thread: a log flush or a status line never preempts a decision or an asset command. They do little: a log write, or a `MsgSend` bounded at 200 ms to a fixed-priority channel that runs at its own (lower) priority, with drop-oldest queues (64 per link), so a stuck peer costs only queue slots. The pulses themselves (decisions, heartbeats, ticks, resets) are sent by the caller's own thread at the receiver's priority, not by a link thread. The log rings drop the newest line when full (counted), never blocking. Logs are not evidence. |
| 30 | statusd (main, worker, network) | The operator's view and commands. Responsive under the hog; never competes with the stop path. |
| 25 | statusd's qs_link to qs/supervisor (`QS_TELEMETRY_PRIO`) | The drill evidence (statusd's copies of the run statuses). Above the hog, below statusd. statusd is not on the stop path. |
| 20 | forecaster, its control channel and its two qs_link threads | The AI escalation. It is advisory: the vote decides without it. |
| 18 | statusd wave reader | The waveform display only. |
| 15 | qs_hog (cpu_hog drill: `-t 4 -p 15 -s 20`) | The load the drill proves the system survives. Its `-p` is capped at 63 in code. Smoke §2 case H runs it at 63 as a non-root uid (the worst an unprivileged process can do) and checks that the decision is not delayed. |

Under a non-root FIFO 63 spinner, statusd (30), its qs/supervisor link (25) and the forecaster (20) are starved for as long as it spins. The decision, the heartbeats, the asset commands and the safe states are not: they stay in the band above 63, and so does every other thread of the stop path. Status lines queue in the stop path's link threads (drop-oldest, 64 per link) and reach statusd once the spinner stops. A restarted asset is re-reached by the detector's link thread (64) within about 1 s; until then it gets no heartbeat and its watchdog keeps it restricted (fail safe).

## Every thread, and why
QNX reaps a SIGKILLed process only once each of its threads has run, at that thread's own priority (measured below). One thread at or below a running load therefore holds the killed process, and the supervisor's restart, until that load ends.

- **Found by the all drill (2026-12-12, `evidence/README.md`):** it SIGKILLs train controller T2 mid-braking while the drill's hog runs four threads at FIFO 15. asset_ctl's log thread was at FIFO 10, so T2 was reaped and restarted 12.2 s late, when the hog ended. Its snapshot was then older than 2 s, so it started fresh instead of resuming its stop, tripped its watchdog and was re-commanded at decision +15.1 s; the event record showed 4/5 safe.
- **Measured on the target:** with `qs_hog -t 4 -p 15`, a FIFO 10 `sleep` took about 4.9 s to die after `kill -9`, and a FIFO 30 one about 0.1 s.
- **Rule:** every thread of a stop-path process runs above the non-root ceiling (63), so a killed stop-path process is reaped promptly under any non-root load, a FIFO 63 spinner included. Control threads keep their priorities above; log, qs_link and helper threads run at `QS_PRIO_STOP_AUX` 64 (`QS_PRIO_AUX_FOR(-p)`: a hand-started test process below 64 keeps them at its own `-p`).
- **station_rm's pool:** a resource-manager thread takes each client's priority when it receives (inheritance, below) and QNX leaves it there until its next message; pidin showed idle pool threads at 20 (the forecaster's reads) and 10 (a root shell's). station_rm's pool block function sets the thread back to 68 before every receive (`pool_block`), so it is at a reader's priority only while serving that reader.
- **No other threads:** none of these processes creates a thread with an inherited (default) priority; every `pthread_create` and the pool use `PTHREAD_EXPLICIT_SCHED`. statusd (30), its link (25), the forecaster (20) and the wave reader (18) are not on the stop path and stay where they are.

**Channels.** Every service channel (qs/detector, qs/asset/<id>, qs/statusd, qs/supervisor, qs/forecaster; not the qs_probe test tool's) is `_NTO_CHF_FIXED_PRIORITY`, so a server runs at its own priority, never at the sender's. station_rm's resource-manager channel (`/dev/qs/station/<id>`) keeps QNX's client-priority inheritance: its pool threads serve the detector's reads at 70 and the replayer's writes at 67, and a non-root reader only at its own priority (≤ 63).

**Pulse priorities.** The SDP requires a pulse above 63 to lie inside the receiving process's own priority range (`sigevent`, `MsgDeliverEvent`). So a pulse to another process goes at the receiver's priority: the detector's DECISION / HEARTBEAT to the assets at 65 and TRIGGER / DECISION to the forecaster at 20; the replayer's TICK to the detector at 70; the supervisor's RESET to the assets at 65; qsctl's forced RESET at 65. Timer pulses go to the process's own channel at its own priority.

## Users and privileges
Every QuakeStop process except the supervisor starts as root, sets up, then drops root for good with `qs_drop_root` (`target/common/qs_priv.c`), in this order:
1. The non-root domain keeps `PROCMGR_AID_CONNECTION` (to `name_open` channels owned by other uids), allowed and locked. A stop-path process also keeps `PROCMGR_AID_PRIORITY`, allowed for one subrange only and locked: 64 (its log, qs_link and helper threads, started after the drop) up to its own priority (detector 64–70, replayer 64–67, assets 64–65), or 64–70 for station_rm. station_rm needs the top of that range because a server without the ability for a client's priority is boosted only to 63 (SDP, "Priority inheritance and messages"); the subrange lets the replayer's writes and the detector's reads be served at 67 and 70. Every other non-root ability is denied and locked.
2. `setgroups(0)`, `setgid`, `setuid`.
3. Every root ability is denied and locked.
4. It checks that the uid and gid took and that `setuid(0)` now fails, and exits 1 if any step fails.

Each process starts its `qs_link` threads (the `name_open`s to statusd, the detector, the assets, the forecaster, the supervisor) only after its drop, so every connection it makes is made as its own uid. The uids are numeric (`QS_UID_*` in `target/include/qs_proto.h`); only the group `quakestop` (1002) is named in `/etc/group`, by `scripts/deploy-target.sh`.

| uid (gid) | process | prio (PRIORITY kept) | root needed for (then it drops) | who may send to it (`target/common/qs_senders.h`, host-tested by `test_senders`) |
|---|---|---|---|---|
| 0 | supervisor | 64 (root: 64..70, the table's highest, locked) | never drops: the launcher exception (it spawns children as root so they can set up, spawns under other uids, signals them, and needs `PROCMGR_EVENT_PROCESS_DEATH`) | qs/supervisor: messages from root or statusd's uid 1002; QS_PC_ALIVE from an asset uid with the pid it spawned; its tick and death pulses only from its own pid (run 3, L-e; others are counted and logged, rate-limited), and it exits 1 before spawning anything if no own tick is accepted within 1 s of start (run 4) |
| 1001 (1001) | replayer | 67 (64..67) | reading the event | nothing (it only sends) |
| 1002 (1002) | statusd | 30 (none) | socket, channel, name, timer, start-up files (qs.env, line.conf), /dev/urandom | per sender, checked at its first message and then every message (cached per connection only for a non-root uid): root or a QuakeStop uid (1001, 1002, 1003, 1004, 1007, 1010–1029). Per message type, its producer only (root may send any): decision / trigger / detector note 1003, asset 1010–1029 (and uid 1010 + k only for the k-th asset of procs.conf, parsed with the supervisor's parser; statusd refuses to start if procs.conf and line.conf disagree; a status for another id is dropped and logged), health 1004, forecast 1007, replay 1001; process, drill and budget (reserved) lines root only; `qsctl` commands (`QS_ST_CMD`) root only |
| 1003 (1002) | detector | 70 (64..70) | channel, name, heartbeat channel and timer | checked per pulse, by the sender's uid at send time (H1: QNX 8.0's `name_open` sends the server no `_IO_CONNECT`, so any uid holding `PROCMGR_AID_CONNECTION` can connect, and its pulses are dropped; security-review KL-10). ESCALATE: root or 1007; SETTINGS: root or 1002; TICK: root or 1001 (the replayer's record-time tick; a TICK whose sender already exited is dropped without a note) |
| 1004 (1004) | station_rm | 68 (64..70) | every `resmgr_attach`, health timer, `thread_pool_create` | the devices are 0640, owner the writer uid 1001, group 1002 (`-g`). Opening for write: 1001 only (its `-u`). Any other open, for reading or with no access mode at all (stat, devctl, notify; run 3 L1), goes through `qs_station_open_admit` (host-tested): root, 1003, 1007, 1002 (`-d -f -s`, passed by procs.conf) and 1001 (its inject devctl); anyone else gets EACCES. No notification at all can be armed on a descriptor opened with no access mode, and input notification only on one opened for reading (run 4). The detector has 2 slots of its own, each other non-root uid gets at most 2, and at most 6 non-detector readers in all (EBUSY beyond). So no local process can take the detector's slot (security gate 1, L5 and N1) |
| 1006 (1006) | qs_hog | 15 (none) | nothing: spawned as 1006 by the supervisor (`POSIX_SPAWN_SETCRED`) | nothing |
| 1007 (1002) | forecaster | 20 (none) | channel, name | TRIGGER / DECISION pulses: 1003 only |
| 1010–1014 (same) | asset_ctl, one uid per asset: uid 1010 + its procs.conf index (M4) | 65 (64..65) | channel, name, tick timer | per pulse (as the detector). DECISION / HEARTBEAT: root or 1003; RESET value 0: root or 1002; RESET value 1 (forced): root only. It sends QS_PC_ALIVE to qs/supervisor itself (the supervisor takes only that pulse from the asset uids, no message) |

- **The forecaster's uid.** It has its own uid so that it holds none of statusd's powers. It cannot write `run/settings.conf`, pulse SETTINGS, send `qsctl` commands, message the supervisor, reset assets or signal statusd. It can only escalate: the detector takes ESCALATE from 1007 alone besides root, and statusd cannot escalate.
- **Group 1002.** The detector and the forecaster are in group 1002 so that they can read `run/settings.conf` (0640, 1002:1002, in run/ 0750) and the station devices (0640, group 1002) after their drop; statusd is in it as the service uid.
- **One uid per asset.** No asset can signal another or open another's restart snapshot (`/qs_asset_<id>`, 0600, created after the drop). statusd binds each uid to one asset id: uid 1010 + k may only report the k-th asset of procs.conf (`-T`, read with the supervisor's own parser; statusd does not start if procs.conf is unreadable, or its assets differ from line.conf's, or asset k does not run as 1010 + k). A mismatched status is refused (EPERM) and logged (`dropped asset status`). deploy-target.sh checks that procs.conf gives asset k `-U 1010+k`.
- **The supervisor's denied abilities.** The supervisor stays root but denies and locks, for root and non-root, the abilities that neither it nor any child uses:
  - port I/O and interrupts;
  - physical memory (`MEM_PHYS`, `MEM_ADD`);
  - reboot, clock setting, CPU modes, run states and power;
  - sysconf and the resource database;
  - hypervisor, swap, mounts and chroot;
  - tracing, and cross-process debug and memory reads;
  - containers.

  Each is set with `PROCMGR_AOP_INHERIT_YES`, so every child also starts without them. QNX 8.0 has no key-data ability to deny.
- **The supervisor's priority ability.** Its own `PROCMGR_AID_PRIORITY` (root) is restricted to 64 up to the highest priority in its table (70), locked and not inherited. It can spawn the stop path at its priorities, and never above.

Memory: the supervisor, statusd, the detector, the asset controllers and the forecaster call `mlockall(MCL_CURRENT | MCL_FUTURE)`; station_rm and the replayer do not. On QNX 8.0 the call is a no-op: all memory is locked for the life of every process either way.

## Stalled assets
An asset controller can be alive and silent: wedged, or stopped by a signal.
- **The pulse.** Every asset sends `QS_PC_ALIVE` straight to qs/supervisor every 500 ms, at the supervisor's priority 64, from its own main thread. The `name_open` of qs/supervisor (start-up and every reopen) runs in a helper thread at 64, which does nothing else: above a non-root 63 spinner, below the 65 loop so a hung supervisor can never stall the loop (S2 L6). The value carries its latched level, whether the detector reports an event, and its watchdog flag.
- **The sender check.** The supervisor accepts the pulse only from an asset uid (1010–1029) whose pid is one it spawned. The verdict uses these pulses only, never the statuses statusd relays, so a statusd that withholds copies cannot get an asset killed (security gate 1, N3).
- **Stalled.** A running asset with no pulse for 1 s (3 s after a spawn, for its set-up and its link) gets the process state `stalled`: a `process` line and a log line.
- **Killed.** If it is still silent 2 s later, it is SIGKILLed and restarts like a crash, with backoff and the restart counted; it resumes from its snapshot. If its last pulse said a level is latched or an event is on, it stays marked `stalled` and is never killed.
- **Cleared.** A pulse in between clears the stall.

Host-tested: `test_sup` `stalled_asset`.

## System processes
The QSTI's own `io-sock` (or `io-pkt`) and `sshd` run at the image's default priorities. If they ran at or below 15, the cpu_hog drill would cut the console's TCP stream and ssh for its 20 s. Smoke §5 logs them from `pidin` and warns if they are ≤ 15. It is a warning, not a failure: QuakeStop does not change system processes. Smoke §2 case H (a FIFO 63 spinner for 50 s) stalls them all for its duration: that is the point of the case.

## Checks
- Smoke §2 case H: with `qs_hog -t 4 -p 63 -U 4242` spinning through the decision, the stop fixture still decides level 2. The latency must be within 100 ms of case A's, and the detector's heartbeats on time (`hb_late` ≤ 2). 20 s into the spinner, every thread of the detector, station_rm and the replayer is at ≥ 64 (`pidin`, from a shell at FIFO 64).
- Smoke §5, every thread: 5 s into the cpu_hog drill's hog, every thread of the supervisor, the detector, station_rm, each asset_ctl and the replayer is at ≥ 64. Then, under a non-root FIFO 63 spinner on every CPU, the same holds (the replayer is not running), and the first asset, SIGKILLed, is reaped and restarted and resumes from a snapshot ≤ 2 s old.
- Smoke §5, the all drill: the SIGKILLed T2 (under the FIFO 15 hog) resumes from a snapshot ≤ 2 s old. The console smoke (`scripts/smoke-api.mjs`) checks that the drilled event's stored record has every asset safe (5/5).
- Host: `test_sup` `stop_path_thread_priorities` pins `QS_PRIO_STOP_AUX` = 64 = the non-root ceiling + 1, at or below every stop-path control priority.
- Smoke §5 greps the start lines of the supervisor's children for their priorities and uids: detector 70, station_rm 68, assets 65, each asset its own uid. The supervisor must be at 64 with `prio_max=70`.
- Smoke §5 checks that, during the cpu_hog drill's hog window, `asset` lines keep arriving on the statusd TCP stream and no asset shows `offline` in `state` lines.
- The `all` drill SIGKILLs a train mid-braking while the hog runs. It passes only if the detector re-reaches the restarted controller (its link thread at 64) and the train is safe again.

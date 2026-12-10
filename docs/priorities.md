# QuakeStop priority layout (QNX 8.0, SCHED_FIFO)

This is the single source for the layout. The numbers live in `target/include/qs_proto.h` (`QS_PRIO_*`, `QS_TELEMETRY_PRIO`), in `target/conf/procs.conf` (spawn priority, set by the supervisor with `POSIX_SPAWN_SETSCHEDPARAM`) and in each program's `-p` default.

**The stop path runs in the privileged band** (security gate 1, H1). procnto's `-P` (default 64; the QSTI's `procnto-smp-instr` line passes none) leaves priorities 1–63 to any process, root or not. A non-root process spinning at FIFO 63 on every CPU would starve anything at or below 63. So everything a stop needs runs above 63, where only a process with `PROCMGR_AID_PRIORITY` can go:

**detector 70 > station_rm 68 > replayer 67 > assets 65 > supervisor 64 > (unprivileged band) statusd 30 > telemetry 25 > forecaster 20 > statusd wave reader 18 > qs_hog 15 > log threads 10.**

| prio | who | why there |
|---|---|---|
| 70 | detector (station loop, control and heartbeat threads) | It makes the stop decision. Nothing on the box may delay it. |
| 68 | station_rm (resmgr pool, health timer) | It feeds the detector. Below the detector so a busy feed never delays a decision. |
| 67 | replayer (replay loop) | It stands in for the sensor feed (station_rm's writer). |
| 65 | asset_ctl ×5 (control loop, tick timer) | It acts on the decision within one tick, below the detector so a decision is never preempted by its own effect. |
| 64 | supervisor | Above all the load it must survive (statusd, the forecaster, the hog, any local non-root spinner), so restarts and drill faults land on time. Below the stop path, so supervising never preempts a decision. |
| 30 | statusd (main, worker, network) | The operator's view and commands. Responsive under the hog; never competes with the stop path. |
| **25** | **telemetry: every qs_link / status sender thread** (`QS_TELEMETRY_PRIO`): detector→statusd/forecaster/assets, asset_ctl→statusd, station_rm→statusd, replayer→statusd/detector, statusd→supervisor, supervisor→statusd/assets | These threads carry status lines, the drill evidence and the re-open (`name_open`) of a restarted peer. The pulses themselves (decisions, heartbeats, ticks, resets) are sent by the caller's own thread at the receiver's priority, not by the link thread. Above the hog, the console and the drills keep flowing under its load. Below statusd, so telemetry cannot starve the operator. MsgSend is bounded (200 ms) and the queues are drop-oldest, so a stuck peer costs only queue slots. |
| 20 | forecaster, its control channel and its two qs_link threads | The AI escalation. It is advisory: the vote decides without it. |
| 18 | statusd wave reader | The waveform display only. |
| 15 | qs_hog (cpu_hog drill: `-t 4 -p 15 -s 20`) | The load the drill proves the system survives. Its `-p` is capped at 63 in code. Smoke §2 case H runs it at 63 as a non-root uid (the worst an unprivileged process can do) and checks that the decision is not delayed. |
| 10 | detector / asset_ctl log threads | Only stdout/slog2. Their rings drop the newest line when full (counted), never blocking. Logs are not evidence. |

Under a non-root FIFO 63 spinner, telemetry (25), statusd (30) and the forecaster (20) are starved for as long as it spins. The decision, the heartbeats, the asset commands and the safe states are not: they stay in the band above 63. Status lines queue (drop-oldest, 64 per link) and arrive once the spinner stops. A restarted asset is re-reached only when the detector's link thread (25) runs again; until then it gets no heartbeat and its watchdog keeps it restricted (fail safe).

**Channels.** Every service channel (qs/detector, qs/asset/<id>, qs/statusd, qs/supervisor, qs/forecaster; not the qs_probe test tool's) is `_NTO_CHF_FIXED_PRIORITY`, so a server runs at its own priority, never at the sender's. station_rm's resource-manager channel (`/dev/qs/station/<id>`) keeps QNX's client-priority inheritance: its pool threads serve the detector's reads at 70 and the replayer's writes at 67, and a non-root reader only at its own priority (≤ 63).

**Pulse priorities.** The SDP requires a pulse above 63 to lie inside the receiving process's own priority range (`sigevent`, `MsgDeliverEvent`). So a pulse to another process goes at the receiver's priority: the detector's DECISION / HEARTBEAT to the assets at 65 and TRIGGER / DECISION to the forecaster at 20; the replayer's TICK to the detector at 70; the supervisor's RESET to the assets at 65; qsctl's forced RESET at 65. Timer pulses go to the process's own channel at its own priority.

## Users and privileges
Every QuakeStop process except the supervisor starts as root, sets up, then drops root for good with `qs_drop_root` (`target/common/qs_priv.c`), in this order:
1. The non-root domain keeps `PROCMGR_AID_CONNECTION` (to `name_open` channels owned by other uids), allowed and locked. A stop-path process also keeps `PROCMGR_AID_PRIORITY`, allowed for one subrange only and locked: its own priority (detector 70, replayer 67, assets 65), or 67–70 for station_rm. station_rm needs that range because a server without the ability for a client's priority is boosted only to 63 (SDP, "Priority inheritance and messages"); the subrange lets the replayer's writes and the detector's reads be served at 67 and 70. Every other non-root ability is denied and locked.
2. `setgroups(0)`, `setgid`, `setuid`.
3. Every root ability is denied and locked.
4. It checks that the uid and gid took and that `setuid(0)` now fails, and exits 1 if any step fails.

Each process starts its `qs_link` threads (the `name_open`s to statusd, the detector, the assets, the forecaster, the supervisor) only after its drop, so every connection it makes is made as its own uid. The uids are numeric (`QS_UID_*` in `target/include/qs_proto.h`); only the group `quakestop` (1002) is named in `/etc/group`, by `scripts/deploy-target.sh`.

| uid (gid) | process | prio (PRIORITY kept) | root needed for (then it drops) | who may send to it (`target/common/qs_senders.h`, host-tested by `test_senders`) |
|---|---|---|---|---|
| 0 | supervisor | 64 (root: 64..70, the table's highest, locked) | never drops: the launcher exception (it spawns children as root so they can set up, spawns under other uids, signals them, and needs `PROCMGR_EVENT_PROCESS_DEATH`) | qs/supervisor: root or statusd's uid 1002 |
| 1001 (1001) | replayer | 67 (67) | reading the event | nothing (it only sends) |
| 1002 (1002) | statusd | 30 (none) | socket, channel, name, timer, start-up files (qs.env, line.conf), /dev/urandom | per connection: root or a QuakeStop uid (1001, 1002, 1003, 1004, 1007, 1010–1029). Per message type, its producer only (root may send any): decision / trigger / detector note 1003, asset 1010–1029, health 1004, forecast 1007, replay 1001; process, drill and budget (reserved) lines root only; `qsctl` commands (`QS_ST_CMD`) root only |
| 1003 (1002) | detector | 70 (70) | channel, name, heartbeat channel and timer | connect (`_IO_CONNECT`): root, 1001, 1002, 1007. ESCALATE: root or 1007; SETTINGS: root or 1002; TICK: root or 1001 (the replayer's record-time tick; a TICK whose sender already exited is dropped without a note) |
| 1004 (1004) | station_rm | 68 (67..70) | every `resmgr_attach`, health timer, `thread_pool_create` | opening a device for write: the writer uid 1001 only (its `-u`); at most 8 readers per station (EBUSY beyond, L5) |
| 1006 (1006) | qs_hog | 15 (none) | nothing: spawned as 1006 by the supervisor (`POSIX_SPAWN_SETCRED`) | nothing |
| 1007 (1002) | forecaster | 20 (none) | channel, name | TRIGGER / DECISION pulses: 1003 only |
| 1010–1014 (same) | asset_ctl, one uid per asset in procs.conf order (M4) | 65 (65) | channel, name, tick timer | connect: root, 1003, 1002. DECISION / HEARTBEAT: root or 1003; RESET value 0: root or 1002; RESET value 1 (forced): root only |

- **The forecaster's uid.** It has its own uid so that it holds none of statusd's powers. It cannot write `run/settings.conf`, pulse SETTINGS, send `qsctl` commands, message the supervisor, reset assets or signal statusd. It can only escalate: the detector takes ESCALATE from 1007 alone besides root, and statusd cannot escalate.
- **Group 1002.** The detector and the forecaster are in group 1002 only so that they can read `run/settings.conf` (0640, 1002:1002, in run/ 0750) after their drop. The station devices are 0644, so every reader opens them as non-root.
- **One uid per asset.** No asset can signal another or open another's restart snapshot (`/qs_asset_<id>`, 0600, created after the drop). statusd accepts an asset status from any uid of the range 1010–1029; it does not check which asset id a uid sends.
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
An asset controller can be alive and silent: wedged, or stopped by a signal. The supervisor watches the asset statuses statusd copies to it (every 100 ms per asset). A running asset that sends none for 1 s, while another asset sent one in the last 0.5 s, gets the process state `stalled` (a `process` line and a log line). If it is still silent 2 s later it is SIGKILLed and restarts like a crash, with backoff and the restart counted; it resumes from its snapshot. A status in between clears the stall. When every asset is silent, the likely fault is the relay (statusd), not the assets, so none is stalled. Host-tested: `test_sup` `stalled_asset`.

## System processes
The QSTI's own `io-sock` (or `io-pkt`) and `sshd` run at the image's default priorities. If they ran at or below 15, the cpu_hog drill would cut the console's TCP stream and ssh for its 20 s. Smoke §5 logs them from `pidin` and warns if they are ≤ 15. It is a warning, not a failure: QuakeStop does not change system processes. Smoke §2 case H (a FIFO 63 spinner for 50 s) stalls them all for its duration: that is the point of the case.

## Checks
- Smoke §2 case H: with `qs_hog -t 4 -p 63 -U 4242` spinning through the decision, the stop fixture still decides level 2. The latency must be within 100 ms of case A's, and the detector's heartbeats on time (`hb_late` ≤ 2).
- Smoke §5 greps the start lines of the supervisor's children for their priorities and uids: detector 70, station_rm 68, assets 65, each asset its own uid. The supervisor must be at 64 with `prio_max=70`.
- Smoke §5 checks that, during the cpu_hog drill's hog window, `asset` lines keep arriving on the statusd TCP stream and no asset shows `offline` in `state` lines.
- The `all` drill SIGKILLs a train mid-braking while the hog runs. It passes only if the detector re-reaches the restarted controller (its link thread at 25) and the train is safe again.

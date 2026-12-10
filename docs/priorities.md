# QuakeStop priority layout (QNX 8.0, SCHED_FIFO)

This is the single source for the layout. `QS_TELEMETRY_PRIO` lives in `target/include/qs_proto.h`; the other numbers live in `target/conf/procs.conf` (spawn priority, set by the supervisor with `POSIX_SPAWN_SETSCHEDPARAM`) and in each program's `-p` default. Every service channel (qs/detector, qs/asset/<id>, qs/statusd, qs/supervisor, qs/forecaster; not the qs_probe test tool's) is `_NTO_CHF_FIXED_PRIORITY`, so a server runs at its own priority, never at the sender's. station_rm's resource-manager channel (`/dev/qs/station/<id>`) keeps QNX's default client-priority inheritance: its pool threads serve the detector's reads at 60 and the replayer's writes at 50.

The ordering, top to bottom: **decision path 50–60 > supervisor 40 > statusd 30 > telemetry 25 > forecaster 20 > statusd wave reader 18 > qs_hog 15 > log threads 10.**

| prio | who | why there |
|---|---|---|
| 60 | detector (main loop) | It makes the stop decision. Nothing on the box may delay it. |
| 55 | asset_ctl ×5 (control loop) | It acts on the decision within one tick, below the detector so a decision is never preempted by its own effect. |
| 50 | station_rm (resmgr pool), replayer (replay loop) | They feed the detector. They run below it so a busy feed never delays a decision, and above everything that only observes. |
| 40 | supervisor | It sits above all the load it must survive (statusd, forecaster, the hog), so restarts and drill faults land on time. It sits below the decision path, so supervising never preempts a decision. |
| 30 | statusd (main, worker, network) | This is the operator's view and commands. They stay responsive under the hog but never compete with the decision path or the supervisor. |
| **25** | **telemetry: every qs_link / status sender thread** (`QS_TELEMETRY_PRIO`): detector→statusd/forecaster/assets, asset_ctl→statusd, station_rm→statusd, replayer→statusd/detector, statusd→supervisor, supervisor→statusd/assets | These threads carry status lines, the drill evidence and the detector's re-open of a restarted asset (`name_open` runs on the link thread). Above the hog, the console and the drills keep flowing under load, and a SIGKILLed asset is re-reached at once. Below statusd, so telemetry cannot starve the operator. MsgSend is bounded (200 ms) and the queues are drop-oldest, so a stuck peer costs only queue slots. |
| 20 | forecaster (Task 8b), its control channel and its two qs_link threads | This is the AI escalation. It is advisory: the vote decides without it. It is the first thing the hog's load may delay. Its channel `qs/forecaster` is `_NTO_CHF_FIXED_PRIORITY`, so the detector's FIFO 60 pulses never lift it, and its own links (to qs/detector and qs/statusd) run at 20 too, not at telemetry 25: nothing the forecaster does runs above 20. |
| 18 | statusd wave reader | This is the waveform display only: below the forecaster, above the hog. |
| 15 | qs_hog (cpu_hog drill: `-t 4 -p 15 -s 20`) | This is the load the drill proves the system survives. It runs above nothing that matters, and its priority is capped at 39 in code. |
| 10 | detector / asset_ctl log threads | These only write stdout/slog2. Their rings drop the newest line when full (counted), never blocking. They may starve under the hog: logs are not evidence. |

## Users and privileges
Every QuakeStop process except the supervisor starts as root, sets up, then drops root for good with `qs_drop_root` (`target/common/qs_priv.c`). The non-root domain keeps `PROCMGR_AID_CONNECTION` only (so it can still `name_open` channels owned by other uids); every other non-root ability is denied and locked. Then come `setgroups(0)`, `setgid`, `setuid`, and every root ability denied and locked. It checks that the uid and gid took and that `setuid(0)` now fails, and exits 1 if any step fails. The uids are numeric (`QS_UID_*` in `target/include/qs_proto.h`); only the group `quakestop` (1002) is named in `/etc/group`, by `scripts/deploy-target.sh`.

| uid (gid) | process | drops after | sender checks (`target/common/qs_senders.h`, host-tested by `test_senders`) |
|---|---|---|---|
| 0 | supervisor | never: the launcher exception (it spawns children as root so they can set up, spawns under other uids, signals them, and needs `PROCMGR_EVENT_PROCESS_DEATH`) | qs/supervisor: root or the service uid |
| 1001 (1001) | replayer | link threads | none (it only sends) |
| 1002 (1002) | statusd | socket, channel, threads, start-up files | per connection: root or a QuakeStop uid; per message type: its producer only (decision/trigger/detnote 1003, asset 1005, health 1004, forecast 1002, replay 1001; process/drill lines root) |
| 1002 (1002) | forecaster | channel, threads, first station opens | TRIGGER / DECISION pulses: root or 1003 |
| 1003 (1002) | detector | channel, heartbeat timer, log / control / heartbeat threads, first station opens | ESCALATE / SETTINGS pulses: root or 1002 |
| 1004 (1004) | station_rm | every `resmgr_attach`, health timer, link, `thread_pool_create` | opening a device for write: the writer uid 1001 only |
| 1005 (1005) | asset_ctl | channel, tick timer, link, log thread (the restart snapshot is opened after the drop) | DECISION / HEARTBEAT pulses: root or 1003; RESET: root or 1002 |
| 1006 (1006) | qs_hog | spawned as 1006 by the supervisor (`POSIX_SPAWN_SETCRED`): no setup needs root | none |

The detector's gid is the service group so it can read `run/settings.conf` (0640, 1002:1002) after its drop. The devices are 0644, so every reader opens them as non-root.

The supervisor stays root but denies and locks, for root and non-root, the abilities that neither it nor any child uses: port I/O, interrupts, physical memory (`MEM_PHYS`, `MEM_ADD`), reboot, clock setting, CPU modes, run states, sysconf, the resource database, power, hypervisor, swap, mounts, chroot, tracing, cross-process debug and memory reads, and containers. Each is set with `PROCMGR_AOP_INHERIT_YES`, so every child also starts without them. QNX 8.0 has no key-data ability to deny.

No process keeps `PROCMGR_AID_PRIORITY`. procnto's `-P` (default 64) sets the unprivileged priority ceiling; the QSTI's `procnto-smp-instr` line passes no `-P`, so 1..63 needs no ability. Every priority above is at most 60.

Memory: every process calls `mlockall`, but on QNX 8.0 that call is a no-op. All memory is locked for the life of the process either way.

## System processes
The QSTI's own `io-sock` (or `io-pkt`) and `sshd` run at the image's default priorities. If they ran at or below 15, the hog would cut the console's TCP stream and ssh for its 20 s. Smoke §5 logs them from `pidin` and warns if they are ≤ 15. It is a warning, not a failure: QuakeStop does not change system processes.

## Checks
- Smoke §5 checks that, during the cpu_hog drill's hog window, `asset` lines keep arriving on the statusd TCP stream and no asset shows `offline` in `state` lines. That holds only if the asset and statusd telemetry outrank the hog.
- The `all` drill SIGKILLs a train mid-braking while the hog runs. It passes only if the detector re-reaches the restarted controller (its link thread at 25) and the train is safe again.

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

## System processes
The QSTI's own `io-sock` (or `io-pkt`) and `sshd` run at the image's default priorities. If they ran at or below 15, the hog would cut the console's TCP stream and ssh for its 20 s. Smoke §5 logs them from `pidin` and warns if they are ≤ 15. It is a warning, not a failure: QuakeStop does not change system processes.

## Checks
- Smoke §5 checks that, during the cpu_hog drill's hog window, `asset` lines keep arriving on the statusd TCP stream and no asset shows `offline` in `state` lines. That holds only if the asset and statusd telemetry outrank the hog.
- The `all` drill SIGKILLs a train mid-braking while the hog runs. It passes only if the detector re-reaches the restarted controller (its link thread at 25) and the train is safe again.

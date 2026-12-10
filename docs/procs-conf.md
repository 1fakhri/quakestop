# procs.conf (the supervisor's process table)

`/data/quakestop/procs.conf`, deployed from `target/conf/procs.conf`, read once by `supervisor` at start (parser: `qs_sup_conf_parse` in `target/supervisor/sup_core.c`, tested by `test_sup`, which also parses the shipped file). The supervisor runs as root, so it trusts the file only if it is a regular, root-owned file that is not group- or world-writable. Each binary it names must pass the same check, or it is not spawned. An error rejects the whole file: `line N: <reason>`, and the supervisor does not start.

## Syntax
One item per line. `#` starts a comment line. Blank lines are ignored. Lines may be at most 511 bytes.

### Globals (`key=value`)
| key | default | meaning |
|---|---|---|
| `corpus` | `/data/quakestop/corpus` | absolute path; `{corpus}` in args |
| `boot_event` | = `drill_event` | the event whose stations station_rm and the detector start with at boot (`none`: they wait for the first replay) |
| `drill_event` | `hero-ridgecrest-38457511` | the event every drill replays (`[a-z0-9_-]{1,64}`) |
| `drill_asset` | none | the asset id `kill_asset` kills; must be an `asset=` of an entry |
| `drill_duration_s` | 70 | `--duration` for drill replays (30..600). It must also cover the baseline's decision, the drill's latest fault and 5 s: otherwise the drill is refused (`drill_duration_s 40 < 44 s needed`), either at the command when a baseline exists or right after the baseline run |

### Processes (`proc field=value ...`)
At most 24 entries. Fields come in any order, with `args=` last (it takes the rest of the line).

| field | required | values |
|---|---|---|
| `name` | yes | `[A-Za-z0-9_.-]{1,31}`, unique; the `process` line's name |
| `role` | yes | `statusd`, `asset`, `forecaster`, `station_rm`, `detector`, `replayer`, `hog`, `other`. At most one of each, except `asset` and `other` |
| `path` | yes | absolute path (< 128 chars) |
| `prio` | yes | 1..254, set at spawn (`POSIX_SPAWN_SETSCHEDPARAM`). Shipped: detector 70, station_rm 68, replayer 67, assets 65 (the privileged band above 63, security gate 1 H1), statusd 30, forecaster 20, qs_hog 15. The supervisor locks its own `PROCMGR_AID_PRIORITY` to 64 up to the highest `prio` of the table, so an entry can never be spawned above that |
| `policy` | no | `fifo` (default), `rr`, `other` (`POSIX_SPAWN_SETSCHEDULER`) |
| `uid` / `gid` | no | 0..65535 (default 0; gid defaults to uid). A non-zero value is applied with `POSIX_SPAWN_SETCRED`. In the shipped table every QuakeStop process is `uid=0` because it starts as root and drops root itself after setup, to the uid in its args: statusd `-u 1002 -g 1002`, the forecaster `-u 1007 -g 1002`, the replayer `--uid 1001`, the detector `-U 1003 -G 1002`, station_rm `-U 1004` (and `-g 1002`, the group of its 0640 devices; `-d 1003 -f 1007 -s 1002`, the only uids besides root and the writer that may open them), each asset_ctl its own `-U`: 1010 + its index among the table's assets (1010–1014 shipped; statusd binds that uid to that asset's id). Sender uids in the args: `-u` service 1002 (asset_ctl, detector), `-d` detector 1003 (asset_ctl, forecaster), `-r` / `-w` writer 1001 (statusd, detector), `-f` forecaster 1007 (detector). station_rm's `-u` is not a sender uid: it is the writer uid 1001, the only uid that may open a station for writing. `scripts/deploy-target.sh` refuses to deploy if statusd's `-u` / `-g`, the forecaster's `-g`, the detector's `-u` / `-G` or any asset's `-u`, or station_rm's `-g` / `-s` differ from `QS_SERVICE_UID` / `QS_SERVICE_GID`. It also refuses if the detector's `-U` or station_rm's `-d` is not 1003, if the forecaster's `-u` or station_rm's `-f` is not 1007, or if the k-th asset's `-U` is not 1010 + k. statusd parses this file with the supervisor's own parser at start, after the same checks (root-owned, not group/world writable, no symlink, at most 16384 bytes: `common/qs_trust.c`), and refuses to start unless its assets match line.conf's (same ids, same order) and run as 1010 + k. `-U` and `-d` must be separate tokens and appear at most once per entry (`-U1011` or a second `-U` is a parse error, and deploy refuses it too), so every reader of the table gets the same uid. qs_hog needs no setup and is spawned straight as `uid=1006`. Only the supervisor stays root. The uid table is in docs/priorities.md, "Users and privileges" |
| `restart` | no | `always` (default) or `never`. A `replayer` or `hog` must be `never`, and defaults to it |
| `optional` | no | `0` (default) or `1`. A missing binary (ENOENT) on an optional entry is reported once (`process` line `state:"dead"`, `optional`, `missing`) and is not retried |
| `asset` | for role `asset` | the asset id (`--id`), also used for `QS_PC_RESET` and `kill_asset` |
| `args` | no | space-separated arguments. Tokens: `{stations}` (station_rm, detector, forecaster: the run's NET.STA list, sorted), `{event}` and `{limit}` (replayer: the event id, and `--duration <drill_duration_s>` on drill runs or nothing otherwise), `{asset}` (asset), `{corpus}` (any). An unknown `{token}` is an error |

## What the supervisor does with it
- **Boot**: spawns `statusd`, every `asset`, the `forecaster` and every `other` in table order. Then it spawns `station_rm` for `boot_event`'s stations (read from the `.qsr` headers in `<corpus>/<event>/`, sorted, like statusd's `/dev/qs/station/` scan). The `detector` follows once `/dev/qs/station/<id>` all exist (3 s at most), with the same list.
- **A forecaster with `{stations}`** (the shipped table) is not a boot process: it is started right after the detector with the same list, and stopped and started with it on every run. The detector's `QS_PC_TRIGGER` names the trigger station by its index in the detector's list, so both must read the same list in the same order. With no boot run (`boot_event=none` or an unreadable event) it starts at boot with no stations and scans `/dev/qs/station/` (rescanned whenever no event is open). Without `{stations}` it is a plain boot process that scans.
- **Stalled asset** (role `asset`, alive): no `QS_PC_ALIVE` pulse from it (sent every 500 ms straight to the supervisor; accepted from an asset uid with the pid the supervisor spawned) for 1 s (3 s after a spawn). It sets the process state `stalled` (a `process` line, log `stalled name=<n> ...`). Still silent 2 s later, it is SIGKILLed and restarted like any crash below (log `... SIGKILL, restart`), unless its last pulse said a level is latched or an event is on: then it stays `stalled`, never killed (log `marked, not killed`). A pulse in between clears it (`stall cleared`). Statuses relayed by statusd do not count.
  - **Recovering a stalled asset that holds a level.** The console shows its process line as `stalled`; the supervisor will not kill it on its own. If it stays stalled, kill it by hand as root on the target: `kill -9 <pid>`, with the pid from the `process` line or `pidin | grep asset_ctl`. The supervisor restarts it like a crash. It resumes from its snapshot (`/qs_asset_<id>`) with its latched level, t_cmd and safe state, so it stays in its safe state; release it afterwards with a normal reset once the event is over.
- **Restart** (`restart=always`, any death it did not ask for): the first restart comes after 0.1 s, then 0.2, 0.4, 0.8, 1.6 and 3.2 s, capped at 5 s. The streak resets once a process has been up for 10 s. 5 restarts within 30 s log `restart_storm name=<n>` and set `storm:true` on the process line until it has been up for 10 s. Restarts keep going (with backoff): a demo should heal on its own.
- **Replay** (statusd's `replay`): the supervisor replies `OK`, `BUSY` (a replay or drill is running) or `BADARG` (bad id, no corpus directory, no `event.conf`, no `.qsr`) at once. Then, without blocking the caller, it works through these steps:
  - It SIGTERMs the old replayer, hog, detector and station_rm (and a forecaster with `{stations}`).
  - It restarts `station_rm` for exactly the event's stations, then the detector (and that forecaster) with them once the devices exist.
  - It spawns the replayer at least 1.5 s later, and only once every asset has sent a status with its watchdog clear (`wd` 0, not `protection_degraded`) at least 400 ms after the new detector's spawn. That proves the heartbeats reach it, so no replay starts on a degraded line. The watchdog flag is checked, not only the state: an asset still held in its safe state (stopped, parked, held) shows that state even when no heartbeat arrives.
  - statusd has already sent `QS_PC_RESET` before forwarding, and the supervisor does not repeat it.

  These intended restarts do not count as restarts, and their process lines say `restarting`, never `dead`. Two cases fail the run, with no replay and a `run failed event=<id>: <why>` log line (for a drill, its end detail):
  - an asset is still not fed after 6 s. The first such asset is named, with the reason (the id is cut to 16 characters): `asset T2 silent after detector restart` (no status since the detector's spawn + 400 ms) or `asset T2 watchdog tripped after detector restart` (it reports, but no heartbeat reaches it);
  - the old station_rm (or detector, or a following forecaster) survives SIGTERM and SIGKILL for 5 s: `old station_rm did not exit`, so the replay never runs on the wrong station set. The detector, station_rm and a following forecaster that did exit come back on the old stations (their process lines go from `restarting` to `running`); one that never exits is reported `dead` once it does.

  A replay run that ends before its replayer was spawned (either failure above, a replayer that cannot be spawned, or the operator's `stop` during the preparation) still ends with a `replay` end line: the supervisor sends `QS_REPLAY_ABORT` itself (source `QS_REPLAY_SRC_SUPERVISOR`), so statusd emits `{"type":"replay","phase":"end","corpus_id":<id>,"aborted":true}` with no `start` line before it.
- **A replay without a START status** (the replayer's status link lost) gets an estimated t0 and is never recorded as a drill baseline.
- **Stop**: SIGTERM to the replayer and the hog, the flatline injection cleared, and a running drill ended as `fail` "stopped by operator".
- **Shutdown** (SIGTERM/SIGINT to the supervisor): stops the entries one at a time in reverse table order (SIGTERM, then SIGKILL after 2 s), then exits.

## Drills
`drill <name>` replays `drill_event` with a fault, compared with a baseline. The baseline is the last clean, unfaulted replay of `drill_event` in this supervisor's life: a console replay counts. A settings change the detector applied (`QS_DN_SETTINGS` a=1) drops it. A replay whose t0 was estimated never counts. Without a baseline, the drill first runs one, and the start line's detail says so (`baseline: clean replay first`, or `baseline: reused (clean replay N s ago)`). Each drill run sends `QS_PC_RESET` 0 to every asset twice after the detector settles, before the replay starts.

Faults are timed from the baseline, relative to the replay's t0 (the replayer's `START` status):
| drill | fault |
|---|---|
| `cpu_hog` | `qs_hog -t 4 -p 15 -s 20` (the `hog` entry), spawned 3 s before the baseline's first trigger |
| `flatline_station` | `DCMD_QS_INJECT` flatline, 3 s before the first trigger, on the station that triggered second in the baseline's deciding event; cleared at the end |
| `kill_forecaster` | SIGKILL to the forecaster 0.5 s after the first trigger. With no forecaster running, the drill fails at once with "no forecaster" |
| `kill_asset` | SIGKILL to `drill_asset`'s controller 2 s after the baseline's decision (mid-braking) |
| `all` | all four |

The drill passes when all of these hold:
- Every requested fault was in effect. A fault that never happened fails the drill: `fault <drill> not applied`, for example when the replay ended before kill_asset's time. `qs_hog` must be alive from before the run's first trigger until after its decision, or the drill fails with `qs_hog not running during detection (exit N)`.
- The level is the same as the baseline's.
- `|Δt| ≤ 20 ms`, where t is the decision latency measured from each run's own first trigger of the deciding event.
- Every asset reached its safe state during the faulted run.
- Every killed process was restarted (restarts ≥ 1) and is running.

The end line's detail carries the numbers first, then the first failed check: `level <run>=<base>, dt <±x.x> ms, <n>/<N> safe[, rst <fc|asset id>=<k> ...][; <reason>]`. The status field holds 63 characters, so only the reason can be cut. The worst `all` case, `level 2=2, dt +0.0 ms, 3/5 safe, rst fc=1 T2=1; no forecaster`, fits whole. The supervisor log has the full detail. Priorities: docs/priorities.md.

# QuakeStop

**An earthquake safe-stop controller for a whole metro line, running as C processes on QNX 8.0.**

QuakeStop reads the seismometers near a metro line, decides from the first seconds of P-wave shaking whether to slow or stop, and commands every train, elevator, escalator and platform door on the line to a safe state. It keeps that decision on time while a CPU hog, a dead process or a flat-lined sensor is injected on the same box. An operator console on the host shows the line, the decision and its timing budget, and lets the line's safety engineer tune, validate and review every stop.

- **Target:** QNX 8.0 for x86_64 in QEMU/KVM, an image built with the SDP's `mkqnximage` (`scripts/make-image.sh`). **Toolchain:** QNX SDP 8.0 (`qcc`).
- **Data:** real recordings from public seismic networks (SCEDC, NCEDC, GEOFON), replayed at their true timing.
- **Demo video:** https://youtu.be/f1Fpb7KqzO8
- **Devpost:** https://devpost.com/software/quakestop

![The Line screen live on QNX 8.0: 2.96 s after the first trigger the stop is decided and both trains brake from 77 km/h; the elevator, escalator and platform doors follow.](docs/img/line-midstop-1440.png)

![Processes & drills, live from QNX 8.0: every process with its FIFO priority, and the All four drill's verdict, Same decision, same time.](docs/img/processes-drills-1440.png)

## How it works
- **Stations:** each seismometer is a QNX resource manager device, `/dev/qs/station/<NET>.<STA>`, which also reports its health (gaps, stale data, flat-lines, spikes).
- **Decision:** a short-term/long-term average trigger per station and a 2-of-3 station vote, so one sensor, a distant quake or a glitch can't stop the line on its own. With too few healthy stations it falls back to an on-site estimate.
- **AI that can only escalate:** a gradient-boosted model, compiled to C, estimates shaking from the first 3 s. It may turn "slow" into "stop"; it can never trigger, delay or cancel a stop.
- **Assets:** one process per train, elevator, escalator and door set, each with its own watchdog. Their physics is simulated inside the controller; the decision path is not mocked.
- **Supervisor:** starts every process at its priority, hears about deaths at once, restarts them, and runs the fault drills.
- **Console:** Next.js on the host, connected to `statusd` on the target over an authenticated TCP link. Screens: Line, Timing, Settings, Validation, Events, Processes & drills.

## Run it
**Quick check for reviewers:** `scripts/quick-check.sh` builds the portable C cores with gcc and replays the 73 validation events through the same detector and forecaster code that runs on QNX, then prints the counts beside the QNX run's (`QUICK CHECK OK` when they match). It needs no QNX SDP and no QEMU: only gcc and make (in WSL from Git Bash) and the recordings from step 4 below. My run's log is in `evidence/host/`.

**You need:** Windows with QNX SDP 8.0 (`qcc`, `mkqnximage`) from the QNX Software Center; a WSL2 Ubuntu 24.04 distro named `qnx-ubuntu` (QEMU uses KVM when `/dev/kvm` is present); Git Bash, Node.js, pnpm and uv. QuakeStop runs on QNX 8.0 in QEMU: no hardware.

Run the commands below from `app/` in Git Bash, except where it says WSL. `<app>` is this folder's path seen from WSL, for example `/mnt/c/src/quakestop`.

**Once**
1. **WSL tools and the SSH key:** `wsl.exe -d qnx-ubuntu -u root -- bash <app>/scripts/wsl-setup.sh`. It installs QEMU, socat and the build tools, creates the key `/root/.ssh/qs_qnx` and the SSH alias `qnx` (127.0.0.1:2222). It is safe to re-run.
2. **Build the QNX image with that key** (Git Bash, in `app/`): `MSYS_NO_PATHCONV=1 wsl.exe -d qnx-ubuntu -u root -- cat /root/.ssh/qs_qnx.pub > qnx/qs_qnx.pub && scripts/make-image.sh qnx/qs_qnx.pub`. The SDP's `mkqnximage` builds a QNX 8.0 x86_64 QEMU image in `qnx/image/` (gitignored) whose only login is root over SSH with that key: no password is set, and there is no manual step on the target.
3. **Boot it:** `wsl.exe -d qnx-ubuntu -u root -- bash <app>/scripts/qemu-run.sh`. It boots the image in the background with a copy-on-write overlay (the built image is never written). Check from WSL: `ssh qnx uname -a` prints the target's QNX version. After rebuilding the image, stop QEMU and run `qemu-run.sh` again: it makes a new overlay, and the next run deploys again.
4. **Fetch the recordings:** in `corpus/`, `uv run qs-corpus build --set sets/hero.json --out out/hero` (the demo events) and `uv run qs-corpus build --set sets/validation.json --out out/` (the 73-event validation set). They download from the public FDSN services and are cached.
5. **Build:** `scripts/build-target.sh qnx` (`qcc` from SDP 8.0, `-Werror`, output in `target/build/qnx/`), then `cd console && pnpm install && pnpm build`.

**Every time**
- **Run:** `scripts/run-quakestop.sh`. It boots QEMU if it isn't running, checks SSH (and says how to fix it if it fails), deploys the build and the demo events with `scripts/deploy-target.sh` when they changed, starts the supervisor on the target, then starts the bridge and the console on 127.0.0.1. It prints a one-time console link (http://127.0.0.1:4310/#k=…): open it, pick **Replay event ▸**, and replay M7.1 Searles Valley. The token in `app/.env` is created on the first run, readable by your user only and never printed. `scripts/run-quakestop.sh stop` stops everything.
- **Quick smoke:** `scripts/smoke.sh --no-target-tests`. It builds, deploys and starts QuakeStop, then checks through the console's API that the Ridgecrest replay stops the line (decision level 2, a train at 0 km/h, the timing budget stored), the Napa replay doesn't, and `drill all` reaches the same decision as the clean run. It skips the 30-minute on-target unit tests. The last line is `SMOKE OK <commit>`.
- **Full smoke:** `scripts/smoke.sh` adds the on-target tests (`target/tests/target_smoke.sh`: station_rm, detector, assets, statusd, supervisor and drills, forecaster; about 30 min). `--sections "2"` runs one section, for example section 2, whose case H runs four non-root threads at FIFO 63 on every CPU through a stop and compares the decision time with the clean run.

**Validation:** on QNX, from the console's Validation screen, or `scripts/deploy-target.sh --set validation` then `node scripts/smoke-api.mjs --validate validation` while QuakeStop runs. On the host, `scripts/build-target.sh host` replays the same 73 events through the same detector and forecaster C cores (gcc in WSL).

**One recording through the detector on the host:** `cd target && make HOST=1 host_replay`, then `build/host/host_replay <corpus record dir> [settings.conf]`. A settings file with `mode=onsite` gives the sparse on-site mode.

## QNX evidence
- **On-target logs and results:** `evidence/smoke/` has the smoke log from our QNX 8.0 image (196 checks passed, 0 failed, 0 known) and `uname -a`. The 73-event validation run is `evidence/validation/run-mxk9dw4f-b7323c.json`. Drill results: `evidence/drills/dr-1797097850411-all.json` (the "all four" drill: same stop decision as the clean run, 0.05 ms apart, decide-to-command median 111 µs and worst 168 µs, 5/5 assets safe, the killed T2 resumed its stop 166 ms after the kill).
- **In the video:** `uname -a` on the QNX 8.0 target at 0:49, the same replay timed on one stop clock at 0:56 (normal load, four non-root FIFO 63 spinners, and the detector moved down to priority 60), and the drill at 1:10 (four faults injected mid-quake, the faulted run braking at the same moment as the clean one).
- **In the code:** the section below maps each QNX mechanism to its file and function.

## Where QNX is used
Process priorities (SCHED_FIFO) and the reason for each are in `docs/priorities.md`. The stop path runs in the privileged band above 63, which no non-root process can reach (procnto's default `-P 64`): detector 70, station_rm 68, replayer 67, asset controllers 65, supervisor 64, and every other thread of those processes (log, link and helper threads) at 64; station_rm's pool serves every client at 68 on a fixed-priority channel, so no thread of the stop path ever runs at a client's lower priority. An asset controller SIGKILLed under the drill's FIFO 15 hog or a non-root FIFO 63 spinner was reaped and restarted in 150–168 ms (smoke §5 and the all drill; the limits are in `docs/priorities.md`, "What remains"). Below it are statusd 30, statusd's link to the supervisor 25, forecaster 20, statusd's wave reader 18 and CPU hog 15. Each stop-path process keeps `PROCMGR_AID_PRIORITY` from 64 to its own priority only, locked (station_rm 64–70). Smoke §2 case H runs a non-root FIFO 63 spinner on every CPU through a stop and checks that the decision is not delayed.

- **Resource managers:** `target/station_rm/station_rm.c` serves every seismometer as `/dev/qs/station/<NET>.<STA>` (`resmgr_attach`, `iofunc_func_init`, its own `st_read` / `st_write` / `st_notify` / `st_devctl` handlers, a `thread_pool` at FIFO 68). The devices are 0640, group 1002, and every open (read, or no access mode at all) is admitted by uid: only root, the detector, the forecaster, statusd and the writer, and the detector has slots no other uid can take. The detector reads packets with `select()` on these devices; `DCMD_QS_HEALTH` reports a station's health and `DCMD_QS_INJECT` (writer uid or root only) injects the drills' faults.
- **Named channels at fixed priority:** `name_attach` on `ChannelCreate(_NTO_CHF_FIXED_PRIORITY | _NTO_CHF_DISCONNECT)` channels in `detector/detector.c`, `asset/asset_ctl.c`, `statusd/statusd.c`, `supervisor/supervisor.c` and `forecaster/forecaster.c`, so a server runs at its own priority, never its sender's.
- **Pulses:** decisions, heartbeats, triggers, escalations, settings reloads and ticks are pulses (`MsgSendPulse`), which never block the sender. A pulse to another process is sent at the receiver's priority, because the SDP requires a pulse above 63 to lie inside the receiving process's priority range. Status messages to statusd go through `common/qs_link.c`: a FIFO 64 thread (in the stop-path processes) with a bounded `MsgSend` (`TimerTimeout`) and a drop-oldest queue, so a slow peer cannot stall the decision path.
- **Timers:** `timer_create(CLOCK_MONOTONIC)` with `SIGEV_PULSE_INIT` drives the detector's 50 ms heartbeat to the assets, the assets' 20 ms physics tick, statusd's tick, station_rm's health tick and the supervisor's 50 ms loop. The replayer paces each station's 100 ms packets with absolute-time (`TIMER_ABSTIME`) monotonic timer pulses into a private channel.
- **Watchdog (fail safe):** the detector sends its heartbeat only while its station loop made progress in the last 150 ms and some station device was open in the last 2 s (with nothing to read it cannot decide); when heartbeats stop for 200 ms, each asset controller trips its watchdog and reports `protection_degraded`: trains brake at the service rate to 25 km/h and never accelerate, and an asset already in or heading to its safe state stays there (`asset/asset_core.h`, `asset/asset_ctl.c`).
- **Sender checks:** `ConnectClientInfo` on the sender's scoid before acting on every message or pulse, judged by the sender's uid at send time, with the rules in one portable file, `common/qs_senders.c` (host-tested by `test_senders` against every uid). These per-message checks are the enforcement: on QNX 8.0 `name_open` sends the server no connect message, so any process allowed to connect at all can open these names, and its pulses are then dropped. The rules:
  - **qs/asset/<id>:** DECISION and HEARTBEAT only from root or the detector's uid (1003). A normal RESET only from root or statusd's uid (1002); a forced RESET only from root (`qsctl reset force` on the target), and an asset applies it only where the detector is lost.
  - **qs/detector:** ESCALATE only from root or the forecaster's uid (1007), SETTINGS only from root or 1002, its TICK only from root or the replayer's uid (1001).
  - **qs/forecaster:** TRIGGER and DECISION only from 1003.
  - **qs/statusd:** messages only from root or a QuakeStop uid, each status type only from the process that produces it (for example a decision only from 1003, an asset status only from an asset uid 1010–1029, a forecast only from 1007). `qsctl` commands only from root.
  - **qs/supervisor:** messages only from root or 1002.

  Dropped pulses and refused messages are logged and counted.
- **statusd authentication:** a mutual challenge-response over TCP (`docs/statusd-protocol.md`, "Authentication"). statusd sends 16 random bytes from `/dev/urandom`. The client answers with HMAC-SHA-256 keyed by the token over the challenge and statusd's boot id. statusd checks it in constant time and proves itself back with a second HMAC over the client's nonce. The token never crosses the socket, a challenge answers once, and a wrong answer gets its `E_AUTH` 1 s late, on that connection only. SHA-256 and HMAC are a small portable C file (`common/qs_sha256.c`) tested on the FIPS 180-2 and RFC 4231 vectors. In procs.conf statusd binds only the QEMU guest address 10.0.2.15.
- **Privilege drops:** every QuakeStop process except the supervisor drops root after setup, with one shared function, `qs_drop_root` in `common/qs_priv.c`. It runs in this order:
  - `procmgr_ability` allows and locks `PROCMGR_AID_CONNECTION` for the non-root domain (and, for the stop path, `PROCMGR_AID_PRIORITY` for one subrange: 64 up to its own priority), and denies and locks every other non-root ability;
  - `setgroups(0)`, `setgid`, `setuid`;
  - after `setuid`, every root ability is denied and locked;
  - it checks the new ids and that `setuid(0)` fails, and the process exits if any step fails.

  The uids: replayer 1001; statusd (the only process with a network socket) 1002; detector 1003; station_rm 1004; forecaster 1007, so it holds none of statusd's powers and can only escalate; one uid per asset controller, 1010–1014, so no asset can signal another or touch its snapshot. The detector and the forecaster are in group 1002 only to read `run/settings.conf`. Each process drops once its channel, name and timers exist, and starts its `qs_link` threads only after the drop, so every connection it opens is made as its own uid. station_rm drops after its last `resmgr_attach` and `thread_pool_create`. The asset controllers drop before opening their restart snapshot, so the snapshot belongs to the uid that rewrites it. The drill load `qs_hog` is spawned directly as uid 1006 (`POSIX_SPAWN_SETCRED`). The supervisor is the documented exception: it stays root to spawn, signal and watch the others. It denies and locks the root abilities that neither it nor any child uses (port I/O, interrupts, physical memory, reboot, clock setting, and others), and every child inherits those denials. It locks its own `PROCMGR_AID_PRIORITY` to 64–70. It also restarts an asset controller that goes silent: each asset pulses the supervisor directly every 500 ms. After 1 s without a pulse it is `stalled`; 2 s later it is SIGKILLed and restarted, unless its last pulse said a level is latched or an event is on. The full table is in `docs/priorities.md`, "Users and privileges".
- **Memory locking:** the detector, asset controllers, statusd, supervisor and forecaster call `mlockall(MCL_CURRENT | MCL_FUTURE)`; on QNX 8.0 all memory stays locked for a process's lifetime anyway (the SDP's `mlockall` reference says the call does nothing), so this documents the intent rather than changing behaviour.
- **Shared memory:** each asset controller keeps a checksummed restart snapshot in `shm_open("/qs_asset_<id>")` (`snap_open`, `snap_write`), so a killed controller resumes in its latched safe state instead of starting fresh.
- **Supervisor:** `supervisor/supervisor.c` starts every process with `posix_spawn` (`POSIX_SPAWN_SETSCHEDULER | SETSCHEDPARAM`, policy and priority from `procs.conf`), learns of deaths through `procmgr_event_notify_add(PROCMGR_EVENT_PROCESS_DEATH)` and restarts with backoff. The policy (run phases, restarts, drills `cpu_hog`, `kill_forecaster`, `flatline_station`, `kill_asset`, `all`) is the portable `supervisor/sup_core.c`, host-tested with fake process operations. A drill replays a clean baseline, then the same event under the fault, and among its checks requires the same decision level with the latency moved by at most 20 ms.
- **Forecaster as a native C tree table:** a gradient-boosted tree model (xgboost, trained in Python in `model/train.py`) is exported by `model/export_c.py` to a generated C table, `target/forecaster/gbm_model.c` (200 trees of depth 3: at most 600 comparisons per estimate), evaluated by `forecaster/gbm.c` with no allocation. The C evaluator matches onnxruntime within 1e-5 on 199 rows: the validation features plus rows at split thresholds, NaN and ±inf (measured max difference 5.07e-07; `model/tests/test_export_c.py`, host test_forecaster). The forecaster can only escalate a decision from slow (1) to stop (2), never lower one.
- **Logging:** `slog2` buffer sets for the detector, the asset controllers and the supervisor. The detector and the assets hand log lines to a FIFO 64 log thread through a ring, so a slow console never stalls the decision path.

## Results
**On QNX 8.0 (our image in QEMU):** the full pipeline, forecaster included, replayed the 73-event validation set: 17 correct stops, 1 miss (strong-ncedc-73559265, a slow-only decision), 4 false stops and 51 correct no-stops, with 0 timeouts and 0 errors. No teleseism or injected glitch stopped the line. Decide-to-command took a median 72 µs, worst 259 µs. Warning time (strong shaking at the site minus the decision) over the 17 stops: median −0.93 s, from −4.43 s to +13.68 s. Beyond 17.4 km from the epicentre to the site's station, 5 of 5 stops warned (median +2.2 s); at 17.4 km and closer, 2 of 12 did. The run is `evidence/validation/run-mxk9dw4f-b7323c.json`.

**On the host** (`make HOST=1 test`, the same detector and forecaster C cores, gcc in WSL) the same 73 events give identical counts, event by event (`scripts/quick-check.sh`, log in `evidence/host/`). The validation set is 73 real events: 18 local stops, 39 local no-stops, 10 teleseisms and 6 injected glitches, labelled by the peak ground acceleration measured at the site's station.

| Validation, dense mode (2 of 3 stations vote) | stop correct (TP) | missed (FN) | false stop (FP) | no-stop correct (TN) |
|---|---|---|---|---|
| Detector alone | 16 | 2 | 3 | 52 |
| Detector + forecaster escalation | 17 | 1 | 4 | 51 |

- The forecaster turned one miss into a stop (strong-ncedc-71508850) and added one false stop (scedc-38583335).
- Decision latency, from the first station trigger to the level-2 decision, over the 16 stops the detector decided on its own: min 2.91 s, median 2.97 s, max 7.40 s. This counts from the packet that crossed the trigger, so it understates the real latency by up to one packet (about 100 ms).
- Warning time (strong shaking at the site minus decision time): beyond 17.4 km from the epicentre to the site's station, 5 of 5 stops warned (median +2.2 s). Over all 17 stops the median is −0.9 s: at short distances the decision usually comes after strong shaking has started at the site, and the stop limits how long trains keep running through it. No system can warn at the epicentre.
- No teleseism or injected glitch caused a stop (teleseisms: 9 no action, 1 slow; glitches: 6 no action). The glitch veto threshold was chosen with the validation set in view, so this is not an independent test of it.
- Hero events: the 2019 Ridgecrest M7.1 mainshock (hero-ridgecrest-38457511, site MMI 7.60) is stopped by vote 2.96 s after its decided event's first trigger, estimate MMI 6.26. The 2014 Napa M6.0 at the Oakland site (hero-napa-72282711, site MMI 2.84, label no stop) reaches slow only (estimate 3.88 against the stop threshold 4.0).
- Forecasts are sent a mean 2.959 s after the trigger sample (3 s window).

**What the QEMU numbers do and don't prove.** The decision path runs on a virtual CPU: QEMU with KVM, under WSL2 on my laptop. The decision-to-command and restart times are measured on that emulation, so they are not a board's numbers. What stays true on hardware is what QNX enforces on any CPU: the priority order, with nothing non-root above the stop path; the 2-of-3 vote and the decisions it reaches on the same recordings; the drill's checks and verdict; and a killed controller reaped without waiting on lower-priority work, because every one of its threads runs above 63. On a board I would re-measure decision-to-command, the restart time and station read latency under the same hog and spinners, and check where the board's drivers and interrupt threads sit against the stop path.

## Data
Real recordings from public FDSN data centres: SCEDC (Southern California Seismic Network), NCEDC (Berkeley Digital Seismic Network and Northern California Seismic Network) and GEOFON (the Cianjur hero event). Sources, DOIs and licences are in `NOTICE`; each record's network, URL, licence and retrieval date are in the corpus manifest (`corpus/out/<set>/manifest.json`, built from `corpus/sets/<set>.json` by the corpus builder in `corpus/`).

## Layout
- `target/` QNX 8.0 processes (C, `qcc`): station_rm, replayer, detector, asset controllers, forecaster, supervisor, statusd, tools; `target/conf/` the line, the processes and the settings
- `corpus/` corpus builder (Python): fetches, labels and converts the recordings
- `model/` the escalation-only forecaster: training (xgboost) and the export to the C tree table
- `console/` the operator console (Next.js) and its bridge to the target (Node, 127.0.0.1 only)
- `scripts/` QEMU, build, deploy, run and smoke-test scripts
- `docs/` priorities, process table, line config and the statusd protocol

Development and review tooling (the dev stand-in for the target, review captures, console tests) is described in `DEVELOPING.md`.

## License
MIT (see `LICENSE`). Third-party data keeps its own licences (see `NOTICE`).

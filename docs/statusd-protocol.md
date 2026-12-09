# statusd wire protocol (v1)

The contract between `target/statusd` (QNX, Task 6) and `console/bridge` (host, Task 9). Both sides build to this file; a change here changes both.

Transport: TCP, `QS_STATUSD_PORT` (5544) on the target, forwarded to `127.0.0.1:5544` on the host. UTF-8, one JSON object per line (`\n`), max line 16 KB. statusd accepts at most 4 clients.

## Server → client
Every line has `"type"`, `"seq"` (u64, increases by 1 per line per statusd process lifetime), and `"t"` (wall-clock ns, CLOCK_REALTIME, as a decimal string to keep u64 precision).

| type | when | fields |
|---|---|---|
| `hello` | first line on connect | `version:1`, `boot_id` (string, new per statusd start), `mode:"dense"\|"sparse"`, `stations:[{id,net,sta,lat,lon}]`, `assets:[{id,kind:"train"\|"elevator"\|"escalator"\|"doors",station?}]`, `settings` (the active settings object, same schema as the `settings` command) |
| `state` | 10 Hz while connected | `level:0\|1\|2`, `detecting:bool`, `event_id?`, `stations:[{id,flags,ratio}]`, `assets:[{id,state,speed_kmh?,floor?}]`, `settings_rev` (u32, increments on each accepted `settings` command; a client re-reads `settings` from the next `hello`-equivalent `settings` line) |
| `trigger` | a station's STA/LTA trigger | `event_id`, `station`, `t_trigger` |
| `decision` | detector decides or changes level | `event_id`, `level`, `mode:"vote"\|"onsite"\|"forecast"`, `est_mmi` |
| `forecast` | forecaster result | `event_id`, `est_mmi`, `model` (e.g. `"gbm-onnx v1"` or `"tau_c-pd fallback"`), `changed:bool` (true only if it escalated 1→2) |
| `asset` | an asset receives a command or reaches its safe state | `event_id?`, `asset`, `state`, `t_cmd?`, `t_safe?`, `speed_kmh?`, `floor?` |
| `health` | a station's health flags change | `station`, `flags` (QS_H_* bitmask) |
| `process` | supervisor sees a start/death/restart | `name`, `pid`, `prio`, `policy`, `state:"running"\|"dead"\|"restarting"\|"backoff"`, `restarts` |
| `budget` | replay/event end | `event_id`, `wave_s`, `link_ms`, `vote_s`, `decide_to_cmd_us:{<asset>:us}`, `worst_us` |
| `replay` | replay lifecycle | `phase:"start"\|"end"`, `event_id`, `corpus_id` |
| `event` | an event closes; also resent for the ring (last 32 closed events) right after `hello` on every new connection | `id`, `event` (full Event object, see spec data model) |
| `drill` | drill lifecycle | `phase:"start"\|"end"`, `name`, `result?:"pass"\|"fail"`, `detail?` |
| `wave` | 10 Hz while a replay/live stream runs | `station`, `t0` (wall ns string of the first sample), `rate_hz:50`, `z:[...]` (Z acceleration in m/s², decimated 100→50 Hz, 5 samples per line), `ratio` (STA/LTA at the last sample) |
| `settings` | after an accepted `settings` command, and right after `hello` | `settings` (full active object), `settings_rev` |
| `reply` | answer to a client command | `ok:bool`, `error?:"E_AUTH"\|"E_CMD"\|"E_ARG"\|"E_SIZE"\|"E_BUSY"`, `req?` (echo of the client's `req`) |

Clients must treat `event` lines as upserts keyed by `id` (the ring is resent on every reconnect). Unknown `type`s are ignored.

## Client → server
1. Authenticate first: `{"auth":"<QS_TOKEN>"}` → `reply {ok:true}` or `reply {ok:false,error:"E_AUTH"}` and the connection is closed.
2. Commands (only after auth): `{"cmd":"<name>","args":[...],"req":"<optional client id>"}`. Allow-list, validated exactly:
   - `replay` — args `[<corpus_event_id>]`, id matches `^[a-z0-9_-]{1,64}$`
   - `drill` — args `[<name>]`, name ∈ `cpu_hog`, `kill_forecaster`, `flatline_station`, `kill_asset`, `all`
   - `settings` — args `[<settings object>]` (schema and numeric ranges in Task 6/11)
   - `validate` — args `[<set_id>]`, id matches `^[a-z0-9_-]{1,64}$`
   - `stop` — no args
   Anything else → `E_CMD`; bad args → `E_ARG`; line > 16 KB → `E_SIZE` (connection closed); a command while a replay/drill runs → `E_BUSY`.

## Bridge-side commands
`validate <set_id>` is run by the bridge (it sequences `replay` commands and scores them); statusd also accepts `validate` for `qsctl` use on the target.

## Ordering and identity guarantees
- At the end of a replay statusd emits, in this order: `budget` → `event` (the closed event) → `replay {phase:"end"}`.
- Event ids are unique across statusd restarts: `ev-<unix_ms of first trigger>-<boot_id first 6 chars>`.
- `state` carries `settings_rev`; the full settings object comes only in `hello` and `settings` lines.

## Console extensions (optional fields, v1-compatible)
Added for the operator console (Task 10). All optional: a client that ignores them loses nothing, and the console degrades gracefully without them.
- `hello.source`: `"dev-fixture"` only from the dev fake target (`console/dev/fake-target.ts`); the real statusd omits it. The console shows "Dev fixture · not from QNX" while it is set, and never mixes dev-fixture events (`event.dev_fixture: true`) with real ones.
- `hello.line`: `{id?, name, stations:[{id, name, km}]}`, the metro line for the twin. Without it the console derives stations from the assets' `station` ids, evenly spaced.
- `state.assets[]` and `asset` for trains: `pos_km` (position along the line) and `dir` (`1` toward the last station, `-1` back). The console dead-reckons trains between 10 Hz state lines from these and `speed_kmh`.
- `decision.t_decision`: wall ns at which the detector decided (the line's own `t` is when statusd emitted it, which can be after the commands).
- `asset.decide_to_cmd_us` (on the command line): decision → command for that asset, measured on the target. The console shows it as it lands; the `budget` line remains authoritative. The console never derives this from line emission times.
- statusd resends the current process table (`process` lines) right after `hello`, like the event ring; the bridge also caches the latest line per process for consoles that connect later.

### Asset states (strings in `state` / `asset` lines)
| asset | normal | commanded (in transition) | safe state |
|---|---|---|---|
| train | `running` | `slowing` (level 1), `braking` | `stopped` |
| elevator | `in_service` | `parking` (to nearest floor) | `parked` (doors open) |
| escalator | `running` | `stopping` | `stopped` |
| doors | `normal` | `holding` | `held` |
| any | `protection_degraded` (watchdog: no detector heartbeat for 200 ms) | | |

Any asset may report `fault`. Unknown strings show as a fault with their raw text.
- `protection_degraded` (added in Task 5) is a valid state for every kind. It means the asset's watchdog tripped: no detector heartbeat for 200 ms. A train in this state brakes to 25 km/h at the service rate and never accelerates. An asset that is already in, or heading to, its safe state keeps reporting that state, and the watchdog shows only in the binary status (`wd`). The console must label `protection_degraded` as its own state, not as an unknown/fault string (needs a `console/lib/status.ts` entry, Task 10 follow-up).
- `fault`: the controller itself failed. The binary status says why in `fault_why` (qs_proto.h `QS_FAULT_*`): `1` deadline (its own physics step was later than `fault.tick_gap_ms`), `2` receive (its receive loop kept failing), `3` overrun (a train passed a line end, or reached it too fast to have stopped on its own). It takes the fail-safe action (the safe state) and reports `fault` until reset. An overrun is never reported as a clean `stopped`.
- Safe states are held until the asset receives `QS_PC_RESET` (qs_proto.h). statusd sends it to every asset at the start of each `replay` and on the operator's "reset line". The client command for that is Task 6's to add to the allow-list. **A normal reset (pulse value 0) is refused while it could release a safe state mid-event.** That is the case when a level is latched (1 or 2) and either:
  - the detector reports the event: its last heartbeat carried level 1/2, or a DECISION arrived since. The decision counts as the detector's level, so a reset between the two is also refused. A lower heartbeat can lower that level only from 100 ms (2 heartbeat periods, `QS_HB_LOWER_HOLD_NS`) after the decision on, so a stale level-0 heartbeat (loaded before the decision, or reordered) cannot reopen the reset. Equal or higher heartbeats apply at once, and the hold survives a restart from the snapshot. Log reason: `RESET_REFUSED_EVENT_ACTIVE`.
  - the detector is gone: the watchdog tripped, so the event state is unknown and the asset keeps holding. Log reason: `RESET_REFUSED_DETECTOR_LOST`.

  A refused reset changes nothing (state, level, `t_cmd`, `t_safe`), sends no status, and is logged `reset_refused reason=...`. The detector's level-0 heartbeat after `event_end` makes the reset apply again. So statusd sends it after `event_end`, and shows a refusal to the operator ("event still active" / "detector lost").
- **Forced reset (pulse value 1, operator only).** statusd exposes it as `reset` with an optional `force` argument. It applies even when blocked, and is logged `reset_forced overrode=<reason|none>`. It never clears the watchdog: a train stays `protection_degraded`, capped at 25 km/h and never accelerating, until heartbeats resume. Elevators, escalators and doors leave their safe state (back in service, running, unlocked) but report `protection_degraded`. Any other pulse value is dropped.
- Levels are raise-only per asset, so a later lower level never releases anything.
- A restarted controller (supervisor restart, the kill_asset drill) resumes from its shared-memory snapshot (`/qs_asset_<id>`, checksummed, rewritten every 20 ms tick) when the snapshot is valid, of the same id and kind, and younger than 2 s. It keeps its level, `cmd_src`, `t_cmd`, `t_safe` and physical state, integrated over the time it was down, so the twin does not jump. Otherwise it starts from line.conf in its normal state and adopts the level from the next heartbeat (`cmd_src` = heartbeat). A snapshot object not owned by the controller's euid, or open to group/other, is never trusted: it is logged `snapshot_untrusted`, unlinked and recreated, and the controller starts without resuming.
- statusd builds these lines from `QS_ST_ASSET` (`qs_status_t.u.asset`, qs_proto.h):
  - `state` = `qs_asset_state_name(kind, state)`.
  - `speed_kmh` for trains and escalators.
  - `floor` for elevators.
  - `pos_km` and `dir` for trains.
  - `t_cmd` = `t_cmd_ns` and `t_safe` = `t_safe_ns` (wall ns strings).
  - `decide_to_cmd_us` = (`t_cmd_ns` − `decision.t_decision`) / 1000. `t_cmd_ns` is the asset's receipt time on CLOCK_REALTIME, the detector's clock.
  - `cmd_src` says whether that level came from the decision pulse or a heartbeat. An asset restarted without a usable snapshot adopts the level from a heartbeat; leave those out of the budget. A resumed asset keeps its original `cmd_src` and `t_cmd`.
- Assets send a status on every state change and every 100 ms. `hello.line` and `hello.assets[]` come from `/data/quakestop/line.conf` (docs/line-conf.md).

### Bridge additions
- WS kind `wave`: `{kind:"wave", waves:[{station, t0, rate_hz, z, ratio}]}`, wave lines batched per 100 ms (malformed lines dropped, at most 600 buffered). Wave lines are never passed through as kind `line`.
- `GET /api/corpus`: replayable corpus events from `corpus/out/hero/manifest.json` and `corpus/out/manifest.json`.
- `GET /api/corpus/:corpusId/waves?station=NET.STA`: Z trace of `corpus/out/<corpusId>/<NET.STA>.qsr` (or under `out/hero/`), decimated to 50 Hz by averaging sample pairs: `{corpus_id, station, net, sta, rate_hz:50, t0_ns, link_delay_ms, n, z}` (NaN gaps as `null`). `corpusId` must match `^[a-z0-9_-]{1,64}$` and `station` `^[A-Z0-9]{1,8}\.[A-Z0-9]{1,8}$` (else 400); 404 when absent; 422 for a file that is not valid QSR1.

### Budget timing (ruling 2026-12-08)
- statusd emits a provisional `budget` line (`final:false`) as soon as the decision is made (wave_s, link_ms, vote_s known), updates it as each asset's command lands, and emits the final one (`final:true`) at replay end, in the order stated above. Clients upsert by `event_id` and treat `final:true` as authoritative.
- `wave_s` = first P arrival at the nearest station − origin (physics we don't control). Warning time is a separate metric: `warning_s = t_strong_at_site − t_decision`, computed host-side from the corpus manifest's `t_strong_ns`; it is null for events that never reach strong shaking.

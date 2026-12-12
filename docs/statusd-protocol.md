# statusd wire protocol (v1)

The contract between `target/statusd` (QNX, Task 6) and `console/bridge` (host, Task 9). Both sides build to this file; a change here changes both.

Transport: TCP, `QS_STATUSD_PORT` (5544) on the target, forwarded to `127.0.0.1:5544` on the host.
- **Bind address.** In procs.conf statusd binds the QEMU user-net guest address only (`-b 10.0.2.15`, security gate 1 L4). QEMU's `hostfwd=tcp:127.0.0.1:5544-:5544` (scripts/qemu-run.sh) names no guest address, so it delivers to the DHCP guest address 10.0.2.15. The connections arrive from the slirp gateway 10.0.2.2. statusd started by hand without `-b` listens on 0.0.0.0.
- **Lines.** UTF-8, one JSON object per line (`\n`), max line 16 KB (300 bytes before auth).
- **Clients.** statusd accepts at most 4 clients. When all 4 slots are taken, a new connection evicts the oldest client that has not authenticated yet, provided that client has had at least one read pass and is at least 250 ms old. With no such client the newcomer is refused (`E_BUSY`) and closed.

## Server → client
Every line has `"type"`, `"seq"` (u64, increases by 1 per line per statusd process lifetime), and `"t"` (wall-clock ns, CLOCK_REALTIME, as a decimal string to keep u64 precision).

| type | when | fields |
|---|---|---|
| `hello` | first line after a successful auth (right after the auth `reply`) | `version:1`, `boot_id` (string, new per statusd start), `mode:"dense"\|"sparse"`, `stations:[{id,net,sta,lat?,lon?}]` (statusd has no coordinates on the target: it omits lat/lon), `assets:[{id,kind:"train"\|"elevator"\|"escalator"\|"doors",station?}]`, `settings` (the active settings object, same schema as the `settings` command) |
| `state` | 10 Hz while connected | `level:0\|1\|2`, `detecting:bool`, `event_id?`, `stations:[{id,flags,ratio}]`, `assets:[{id,state,speed_kmh?,floor?}]`, `settings_rev` (u32, increments on each accepted `settings` command; a client re-reads `settings` from the next `hello`-equivalent `settings` line) |
| `trigger` | a station's STA/LTA trigger | `event_id`, `station`, `t_trigger` |
| `decision` | detector decides or changes level | `event_id`, `level`, `mode:"vote"\|"onsite"\|"forecast"`, `est_mmi` |
| `forecast` | forecaster result (QS_ST_FORECAST), and again when the detector accepts its escalation | `event_id`, `est_mmi` (null when `model:"none"`), `model` (`"gbm-c v1"`: the GBM evaluated natively in C; `"tau_c-pd fallback"`; `"none"`: no estimate), `changed:bool` (true once the detector has accepted ANY escalation 1→2 for this event: its `esc_accepted` note or an `escalated_by_ai` decision for the same event. statusd cannot tell whose `QS_PC_ESCALATE` it was (the forecaster's, or another root / service-uid sender's); `escalation_sent` says whether the forecaster requested one. It is never set from the forecaster's request alone), then `station`, `level` (the forecast's own level under the active policy), `escalation_sent:bool` (the forecaster requested 1→2), `reason?` (why not the GBM. With `model:"none"`: `gap`, `flatline`, `stale` (the window had samples the detector's health rules exclude: no estimate and never an escalation), `warmup`, `invalid`, `timeout` (< 1 s of clean samples), `no_station`, `superseded`. With `"tau_c-pd fallback"`, clean windows only: `no_model`, `invalid` (non-finite model output), `timeout` (>= 1 s of clean samples within 4 s)), `t_trigger?` (wall ns string of the station's trigger sample; the window is the next 3 s), `t_forecast` |
| `asset` | an asset receives a command or reaches its safe state | `event_id?`, `asset`, `state`, `t_cmd?`, `t_safe?`, `speed_kmh?`, `floor?` |
| `health` | a station's health flags change | `station`, `flags` (QS_H_* bitmask) |
| `process` | supervisor sees a start/death/restart | `name`, `pid`, `prio`, `policy`, `state:"running"\|"dead"\|"restarting"\|"backoff"\|"stalled"` (`stalled`: an asset alive but silent for over 1 s while the others report; SIGKILLed and restarted 2 s later unless it reports again, docs/priorities.md "Stalled assets"), `restarts`, then only when set: `last_restart` (wall ns string), `backoff_ms` (while restarting/backoff), `storm:true` (5 restarts within 30 s), `optional:true`, `missing:true` (an optional binary not installed). The supervisor has its own line (`name:"supervisor"`) |
| `budget` | provisional from the decision on, final at replay/event end (see "Budget timing") | `event_id`, `final:bool`, `wave_s`, `link_ms`, `vote_s`, `decide_to_cmd_us:{<asset>:us}`, `worst_us?` (absent while no command landed), `warning_s?` (absent until a level-2 decision; null when unknown) |
| `replay` | replay lifecycle | `phase:"start"\|"end"`, `event_id?` (not on `start`: the id is fixed by the first trigger; on `end` when the replay produced an event), `corpus_id`, `aborted?:true` (the replayer aborted; or the run never got to replay: the supervisor's preparation failed or the operator stopped it first, see below) |
| `event` | an event closes; also resent for the ring (last 32 closed events) right after `hello` on every new connection | `id`, `event` (full Event object, see spec data model) |
| `drill` | drill lifecycle | `phase:"start"\|"end"`, `name`, `result?:"pass"\|"fail"`, `detail?`. Start detail: `baseline: clean replay first` or `baseline: reused (clean replay N s ago)`. End detail (≤ 63 chars, numbers first): `level <run>=<base>, dt <±x.x> ms, <n>/<N> safe[, rst <fc\|asset id>=<k> ...][; <first failed check>]` (semantics: docs/procs-conf.md "Drills") |
| `wave` | 10 Hz while a replay/live stream runs | `station`, `t0` (wall ns string of the first sample), `rate_hz:50`, `z:[...]` (Z acceleration in m/s², decimated 100→50 Hz, 5 samples per line), `ratio` (STA/LTA at the last sample) |
| `settings` | after an accepted `settings` command, and right after `hello` | `settings` (full active object), `settings_rev`, `rejected_rev?` + `detail?` (the detector refused that revision: `settings` is the unchanged old object), `deferred_rev?` + `detail?` (the detector holds that valid revision until its open event closes, security gate 1 H2b: `settings` is still the active, old object; a plain `settings` line with `settings_rev` = that revision follows when it is applied) |
| `reply` | answer to a client command, or to the authentication answer | `ok:bool`, `error?:"E_AUTH"\|"E_CMD"\|"E_ARG"\|"E_SIZE"\|"E_BUSY"`, `detail?` (short human text, e.g. `"no supervisor"`), `req?` (echo of the client's `req`), `server_proof?` (only on the successful auth reply: see "Authentication") |

Before authentication statusd sends one line that has no `type`, `seq` or `t`: the challenge (see "Authentication").

Clients must treat `event` lines as upserts keyed by `id` (the ring is resent on every reconnect). Unknown `type`s are ignored.

## Authentication (security gate 1, M2)
Mutual challenge-response. The token never crosses the socket, and a recorded exchange cannot be replayed.

**Notation.**
- `H(m)` is the lowercase hex (64 characters) of HMAC-SHA-256 with key = the bytes of `QS_TOKEN` exactly as written in `.env` / `qs.env`, and message `m`, a UTF-8/ASCII string.
- Parts are joined with `|`. There are no spaces and no trailing newline in `m`.

**The exchange:**
1. **Challenge.** On accept, statusd sends one line: `{"challenge":"<C>","boot_id":"<B>"}\n`.
   - `C` is 32 lowercase hex characters: 16 bytes read from `/dev/urandom` for this connection only.
   - `B` is statusd's `boot_id`: 16 lowercase hex characters, the same as `hello.boot_id`.
   - Exactly these two keys, in this order, and nothing else on the line. No `type`, `seq` or `t`.
2. **Answer.** The client answers with one line, within 2 s of the challenge and in under 300 bytes: `{"auth":"<A>","cnonce":"<N>"}\n`.
   - `A = H("qs-c|" + C + "|" + B)`.
   - `N` is 32 lowercase hex characters (16 bytes) from a CSPRNG, new for every connection (the bridge uses `crypto.randomBytes(16).toString("hex")`).
   - Exactly these two keys, in either order. Both values are strings of exactly 64 and 32 characters of `[0-9a-f]`. Uppercase hex, other lengths, extra keys or trailing bytes are a failure.
3. **Check.** statusd recomputes `A` and compares it in constant time. The comparison walks a fixed 256 bytes whatever the inputs.
   - **Fail:** `{"type":"reply","seq":…,"t":"…","ok":false,"error":"E_AUTH"}`, then the connection is closed and the per-peer delay applies (below).
   - **Pass:** `{"type":"reply","seq":…,"t":"…","ok":true,"server_proof":"<P>"}`, with `P = H("qs-s|" + C + "|" + N + "|" + B)`. Then `hello`, `settings`, the event ring and the process table follow, as before. (The security review writes the reply as `"kind":"reply"`. On the wire it is the standard reply line, whose kind field is `type`.)
4. **The client checks the proof.** It recomputes `P` and compares it with `server_proof` in constant time (`crypto.timingSafeEqual` on the two 64-byte strings) before it acts on any other line. On a mismatch, or a reply without `server_proof`, it closes and reports "statusd identity check failed".
5. **A challenge answers once.** statusd wipes `C` after the first line of the connection, whatever that line was. A second auth line on an authenticated connection is a bad command (`E_CMD`). statusd keeps no state across connections except the per-peer delay. A recorded answer cannot be used on another connection, because every challenge is new.

**Worked example.** These are the host-test vectors in `target/statusd/tests/test_cmd.c`, computed independently with Python's `hmac` module:
- token `0123456789abcdef0123456789abcdef-token`, `C` = `00112233445566778899aabbccddeeff`, `B` = `0123456789abcdef`, `N` = `ffeeddccbbaa99887766554433221100`;
- `A = e68e8c66fb1274f6fe9e36d178ea7da315996baad963a2fccbb23e22ca5219ca`;
- `P = eb4a092b5c250429024ecff00e88dd03c26e216d6ae90c31790f583e66d4d3d5`.

**Other rules:**
- **Timeout.** A client that has not answered within 2 s of the challenge gets `E_AUTH` with `detail:"auth timeout"` and is closed.
- **Size.** A line over 300 bytes before auth gets `E_SIZE` and is closed. The one valid answer is 119 bytes.
- **What is sent before auth.** Before a successful auth statusd sends nothing but the challenge and the auth `reply`. A refused 5th client gets one `reply {ok:false,error:"E_BUSY"}` before it is closed, with no challenge. An unauthenticated client evicted for a new connection is closed without a line.
- **Failed-answer delay (L1, N2).** A wrong answer's `E_AUTH` reply is held 1 s (`QS_AUTH_FAIL_DELAY_NS`), then the connection closes. statusd does not read that connection in the meantime. Only that connection waits: statusd keeps no per-address state, because through QEMU's user net every host connection, the bridge's included, comes from 10.0.2.2. A timeout, an `E_SIZE` line or a command sent first is answered at once. The hold is well under the bridge's 5 s connect-to-`hello` deadline.
- **Randomness.** statusd opens `/dev/urandom` at start and refuses to start without it. The QSTI starts the `random` service (`random -U 22:22 -s /data/var/random/rnd-seed`, then `waitfor /dev/random`) before anything else. If a read fails, statusd closes that connection rather than send a guessable challenge.
- **qsctl** (local, root, `QS_ST_CMD`) does not use this protocol (see "qsctl").

## Client → server
Commands, only after authentication: `{"cmd":"<name>","args":[...],"req":"<optional client id>"}`. Allow-list, validated exactly:
- `replay`: args `[<corpus_event_id>]`, the id matching `^[a-z0-9_-]{1,64}$`.
- `drill`: args `[<name>]`, the name one of `cpu_hog`, `kill_forecaster`, `flatline_station`, `kill_asset`, `all`.
- `settings`: args `[<settings object>]`, 1 to 11 of the keys in "Settings schema" below. Any other key, a wrong type or an out-of-range value gives `E_ARG`.
- `reset`: args `[]`, a normal reset (`QS_PC_RESET` 0 to every asset of line.conf). `["force"]` is refused with `E_ARG` and `detail:"force reset is target-local (qsctl)"` (security gate 1, H2a). A forced reset is root-only: `qsctl reset force` on the target sends `QS_PC_RESET` 1 itself, and each asset applies it only where the detector is lost.
- `stop`: no args.

Errors:
- `E_CMD`: anything else, including `validate`, which is the bridge's.
- `E_ARG`: bad args.
- `E_SIZE`: a line over 16 KB (the connection is closed).
- `E_BUSY`: a command other than `stop` while a replay or drill runs.

Format rules: `args` may be omitted (= `[]`). A top-level key other than `cmd`, `args`, `req` gives `E_CMD`. `req` must match `^[a-z0-9_-]{1,64}$` (else `E_ARG`).

## Bridge-side commands
`validate <set_id>` is run by the bridge (it sequences `replay` commands and scores them) and is never forwarded: statusd answers it `E_CMD` (no corpus scoring on the target), and `qsctl validate` fails the same way.

## Ordering and identity guarantees
- At the end of a replay statusd emits, in this order: `budget` → `event` (the closed event) → `replay {phase:"end"}`.
- A replay that never started still ends: when the supervisor cannot prepare the run (an asset not fed by the new detector within 6 s, an old process that will not exit, a replayer that cannot be spawned) or the operator's `stop` comes before the replayer was spawned, the supervisor sends `QS_REPLAY_ABORT` (qs_proto.h, `source` `QS_REPLAY_SRC_SUPERVISOR`) and statusd emits `replay {phase:"end", corpus_id, aborted:true}` with no `start` line and no `event_id` before it. The reason is in the supervisor's log (`run failed event=<id>: <why>`, docs/procs-conf.md) and, for a drill, in its `drill` end detail. Clients must treat `aborted:true` as "no result", never as a replay that ran and decided nothing.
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
- `wave_s` = the first trigger's **sample time** − origin: the P wave's travel to the first station (physics we don't control). It is the time on the triggering sample (`t_origin` of its packet plus its offset), not when that packet reached the target, so it does not include the link delay. `vote_s` = the first decision, on the target's clock, − that same sample time: it **includes** `link_ms` (the packet's trip to the target), then the buffering and the wait for the vote. `link_ms` is therefore a part of `vote_s`, not a separate stage: origin → decision = `wave_s + vote_s`. Warning time is a separate metric: `warning_s = t_strong_at_site − t_decision(level 2)`, from the corpus `t_strong_ns` (statusd sends it in `budget` from event.conf; absent before a level-2 decision, null for events that never reach strong shaking).

## statusd implementation (Task 6)
Sources: `target/statusd/{json,cmd,state}.c` (portable, host-tested: `make HOST=1 test` runs `test_cmd` and `test_state`), `target/statusd/statusd.c` (QNX glue), `target/tools/qsctl.c`. `console/fixtures/statusd-core.jsonl` is the core's real output for a Ridgecrest-like replay (`HOST=1 make statusd-golden`); `console/bridge/tests/statusd-core.test.ts` serves it to the bridge unchanged.

### Settings schema
The wire keys of `settings` (command argument, `hello.settings`, `settings` lines).
- **Ranges.** They are the detector's (`qs_det_settings_validate`), tightened by security gate 1 (H2b) so that no setting can disable stops (mmi_stop 12, trigger_ratio 50) or force them (mmi_stop 1). The shipped defaults (mmi_slow 3, mmi_stop 4, trigger_ratio 5, detrig_ratio 2) are inside them.
- **Cross-key rules.** statusd merges the patch into the active settings, then also applies: `lta_s >= 5 * sta_s`, `detrig_ratio < trigger_ratio`, `mmi_stop > mmi_slow`, and `vote_k <=` the number of stations. A violation gives `E_ARG`.
- **During an event.** The detector applies a valid reload received while an event is open only when that event closes. In between, its `QS_DN_SETTINGS` note says `deferred`, and statusd's `settings` line carries `deferred_rev`. The forecaster holds a reload the same way while its event is open; it forgets an event 120 s after its trigger.
- Detection `mode` is not a setting.

| key | type | range | settings.conf key |
|---|---|---|---|
| `sta_s` | number | 0.05..2 | `sta_s` |
| `lta_s` | number | 2..120 | `lta_s` |
| `trigger_ratio` | number | 2..10 | `trig_ratio` |
| `detrig_ratio` | number | 1..10, below `trigger_ratio` | `detrig_ratio` |
| `vote_k` | integer | 1..32 | `vote_k` |
| `vote_window_s` | number | 0.5..30 | `vote_window_s` |
| `mmi_slow` | number | 3..6 | `mmi_slow` |
| `mmi_stop` | number | 4..7, above `mmi_slow` | `mmi_stop` |
| `event_close_s` | number | 5..600 | `event_close_s` |
| `spike_veto` | bool (or 0/1) | | `spike_veto` |
| `glitch_veto` | bool (or 0/1) | | `glitch_veto` |

An accepted `settings` command: statusd writes `/data/quakestop/run/settings.conf` (`QS_SETTINGS_CONF_DEFAULT` in qs_proto.h, the detector's default too; `-c` overrides) atomically (tmp + fsync + rename, header `# settings_rev=N`, `mode`/`stations`/`assets` kept), pulses `qs/detector` `QS_PC_SETTINGS` with value N, and replies `ok`. The `settings` line follows the detector's `QS_DN_SETTINGS` note for revision N: accepted → the new object with `settings_rev:N`; refused → the old object with the old `settings_rev`, `rejected_rev:N` and the detector's reason in `detail` (statusd then rewrites settings.conf with the old settings). Detector not running → the line comes at once (it reads the file when it starts), and the reply carries `detail`. `/data/quakestop/run/` is owned by statusd's service uid:gid (1002:1002, group `quakestop`), mode 0750; the file is 0640 (the detector reads it as uid 1003 in group 1002). statusd drops its supplementary groups and runs with gid 1002 (`-g`). `scripts/deploy-target.sh` creates run/ and seeds settings.conf from `target/conf/settings.conf` (the detector's defaults) when absent. If the file cannot be written the command fails `E_BUSY` with `detail:"cannot write settings.conf (...)"`.

### Commands forwarded to the supervisor
`replay`, `drill` and `stop` go to `qs/supervisor` as `qs_sup_cmd_t` (qs_proto.h; MsgSend bounded by 500 ms). Reply mapping: `QS_SUP_OK` → ok, `QS_SUP_BUSY` → `E_BUSY`, `QS_SUP_BADARG` → `E_ARG`, `QS_SUP_FAIL` → `E_BUSY` + detail, supervisor absent or timed out → `E_BUSY` `detail:"no supervisor"`. Before forwarding a `replay`, statusd sends `QS_PC_RESET` 0 to every asset. `reset` is handled by statusd itself; its reply `ok` means the pulses were sent (`detail` says if some assets were unreachable). An asset that refuses a normal reset (event active, detector lost) changes nothing, so the refusal shows only as an unchanged state in its next `asset`/`state` entry.

### Events, budgets, assets
- An event opens at its first trigger or decision (`ev-<unix_ms of the event start>-<boot_id[0:6]>`). A live event closes at the detector's `event_end`; during a replay it closes at replay end (late lines of the replay still belong to it); a newer detector event closes the open one. A detector event is named by its event seq together with its first trigger's sample time (`event_ns`), never by the seq alone, because the supervisor restarts the detector for every replay and each replay's first event is seq 1 again. Late messages of the last 32 closed events (statusd remembers only those) are counted and dropped; an older event's late message is not recognised and would open an event of its own. A message with the open event's seq but another `event_ns` (a detector restarted mid-event) closes the open event and opens a new one. A trigger or decision without `event_ns` that names no open event is dropped. Close = final `budget` → `event` (into the ring of 32, oldest resent first) → `replay end` when replaying.
- `wave_s` = the first trigger's sample time − origin (the detector's `ev_ns`: the triggering sample's own time; statusd's `event_ns − replay_wall(origin_ns)`), `vote_s` = the first decision (the detector's `t_ns`, its clock when it decided) − that sample time, so `vote_s` contains `link_ms`, `warning_s` = strong shaking at the site − the first level-2 (stop) decision: the warning a stop gave (statusd computes it from event.conf; absent while there is no level-2 decision, null when the event never reaches strong shaking). Replay times are scaled by the replay speed. `link_ms` = the first-picked station's measured `t_arrival − t_origin` (wave reader), else event.conf's `link_delay_ms`, else null. `decide_to_cmd_us[asset]` = `t_cmd` − the first decision at the asset's commanded level; heartbeat-sourced commands (`cmd_src`) are left out.
- The `event` object: `id, source:"replay"|"live", corpus_id?, started_at (unix ms), picks[{station,t}], vote{k,n,stations}, forecast[], decision?{t,mode,level,intensity}, commands[{asset_id,t_cmd,t_safe?}], budget{wave_s,link_ms,vote_s,decide_to_cmd_us,decide_to_cmd_us_worst?,warning_s?}, health_flags[{station,flags}], final_level, escalated_by_ai, mode_fallback, settings_rev`, plus from event.conf `label, mag, name, site_mode` on replays.
- `asset` lines are sent when an asset's state string, `t_cmd` or `t_safe` changes (its first status is recorded silently unless it carries a command of the open event); field order `event_id?, asset, t_cmd?, t_safe?, decide_to_cmd_us?, state, speed_kmh?, floor?, pos_km?, dir?, fault_why?`. `state.assets[]` lists only assets heard from; one silent for more than 1 s shows `state:"offline"` (the console shows unknown strings as a fault).
- `decision.mode_fallback`, `decision.escalated_by_ai`, `decision.settings_rev` and `trigger.ratio` are extra fields.
- `forecast` lines come from `qs_forecast_status_t` (qs_proto.h), sent by the forecaster (uid 1007; statusd accepts `forecast` only from it or root) when the trigger station's 3 s window is done (or at its 4 s timeout), and again if it escalates later (a level-1 decision that arrived after the forecast). statusd attaches it to the open event with the same `event_seq` (a forecast never opens an event; others are counted late and dropped) and emits the line; when the detector's acceptance arrives after the line, the line is sent once more with `changed:true` (clients keep the latest). `event.forecast` is `[]`, or one object `{model, est_mmi, level, station, changed, t}` (the latest forecast).
- `process` lines come from `qs_process_status_t` and `drill` lines from `qs_drill_status_t` (qs_proto.h), both sent to `qs/statusd` by the supervisor; a `process` line is sent when an entry changes (any field, the optional ones included). Process names outside `[A-Za-z0-9_.-]` are dropped. The supervisor resends its whole table 1.5 s and 4 s after it (re)starts statusd.
- statusd copies every `QS_ST_DECISION`, `QS_ST_TRIGGER`, `QS_ST_ASSET`, `QS_ST_REPLAY` and `QS_ST_DETNOTE` message it receives, after its `MsgReply`, to `qs/supervisor` through a qs_link (`QS_TELEMETRY_PRIO` 25, docs/priorities.md; drop-oldest, 200 ms send bound). Statusd never waits on it. The supervisor judges drills from these binary statuses, with no JSON parsing.
- Seismic station order (`QS_ST_TRIGGER` / `QS_ST_HEALTH` indices): settings.conf `stations=` if set, else `/dev/qs/station/` sorted by name, rescanned at every replay start (the detector's rule; the supervisor must start them with the same list).

### event.conf (per corpus event)
`/data/quakestop/corpus/<event_id>/event.conf`, written by `qs-corpus` (`corpus/quakestop_corpus/event_conf.py`; `qs-corpus event-conf --out out/hero --set sets/hero.json` regenerates it), read by statusd at replay start. `key=value` lines, `#` comments; unknown keys or bad values reject the file (budget `wave_s`/`warning_s` then null):
`origin_ns` (ns after the first sample of the .qsr files, or `none`), `t_strong_ns` (same reference, or `none`), `site_station` (NET.STA), `label` (`stop`|`no_stop`), `mag` (or `none`), `name` (display, the site's name), `site_mode` (`[a-z_]{1,15}`), `link_delay_ms` (0..60000).

### qsctl (local, no network)
`qsctl replay <id> | drill <name> | settings '<json>' | reset [force] | stop`
- **The usual path.** It builds the same command line, checks it with the same allow-list, and sends it as `QS_ST_CMD` (`qs_st_cmd_t`, qs_proto.h) to `qs/statusd`. statusd accepts it only from euid 0 (ConnectClientInfo; qsctl runs as root) and answers `qs_st_cmd_reply_t {ok, error, detail}`.
- **`reset force`.** It does not go through statusd (statusd refuses a forced reset from anyone). qsctl, as root, sends `QS_PC_RESET` 1 itself to every `qs/asset/<id>` of `/data/quakestop/line.conf`. The assets take a forced reset from root only, and apply it only where the detector is lost (watchdog tripped). Elsewhere it is refused like a normal reset, and their log says `reset_refused ... force=1`.
- **Exit status.** 0 ok, 1 refused, 2 invalid locally, 3 statusd unreachable.

### Senders on qs/statusd
statusd checks the sender (ConnectClientInfo) at `_IO_CONNECT` (or at the first message of a raw ConnectAttach) and at every message, with the rules in `target/common/qs_senders.c`. A connection is accepted only from euid 0 or a QuakeStop uid: writer 1001 (`-r`), service 1002 (`-u`), detector 1003, station_rm 1004, forecaster 1007, and the asset uids 1010–1029 (one per asset). Each status type is then accepted only from its producer (root may send any): decision, trigger and detector notes from 1003, asset from an asset uid, and only for its own asset (uid 1010 + k is the k-th asset of procs.conf, `-T`, default /data/quakestop/procs.conf, read with the supervisor's parser after the supervisor's own file checks (root-owned, not group/world writable, no symlink, at most 16384 bytes); statusd refuses to start if it fails them or its assets differ from line.conf's; a status for another id is refused and logged), health from 1004, forecast from 1007, replay from 1001; process, drill and budget lines from root (the supervisor). `QS_ST_CMD` (qsctl) only from euid 0. Anyone else gets `EPERM` (logged once per pid). A non-root euid is cached per connection (it is final after the sender's drop); a root one is read again at every message.

### Token
statusd reads `QS_TOKEN` from `/data/quakestop/qs.env` (`-e`; `KEY=VALUE` lines). It refuses to start unless the token:
- is 32 to 256 bytes long;
- has no whitespace, control characters, `"` or `\`;
- is not the `.env.example` value.

The bridge's `console/bridge/token.ts` applies the same rules; run-quakestop.sh generates 64 hex characters (security gate 1, L1). The token is only an HMAC key: it never crosses the socket, and it is never logged. statusd wipes the MACs it compares and the line buffers after use.

### Security notes
- **Settings file.** `run/settings.conf` is read by the detector and statusd through `qs_det_conf_read` (`O_NOFOLLOW | O_NONBLOCK`, then `fstat`: a regular file with one link, under the size cap); anything else keeps the defaults / old settings and is logged. `scripts/deploy-target.sh` stops statusd, takes `run/` back to root while it checks and seeds the file, never chowns/chmods or `rm -rf`s anything the service uid created there (a directory at `run/settings.conf` stops the deploy with a message), and hands `run/` back to the service uid at the end.
- **Residual connect-flood DoS.** A peer that opens connections faster than they time out can keep the 4 slots busy: each pending connection is evictable only after a read pass and 250 ms, so a sustained flood can make a reconnecting bridge see `E_BUSY` (or an eviction before it authenticates). This is availability only, never an auth bypass: nothing but the challenge and the auth reply (or that one `E_BUSY` line) is sent before a valid answer, and an authenticated bridge is never evicted. The QEMU forwards are bound to `127.0.0.1` (scripts/qemu-run.sh), so the flood needs local access to the host. Once the flood stops, the bridge's reconnect backoff (at most 8 s) gets it back in within about 8 s.

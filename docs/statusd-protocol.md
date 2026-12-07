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

# line.conf: the metro line and its assets

One file, `/data/quakestop/line.conf` (shipped default: `target/conf/line.conf`, copied by
`scripts/deploy-target.sh`). Two programs read it:
- `asset_ctl --id <id>` reads its own `asset=` entry (kind, station, initial state). CLI flags override it.
- statusd (Task 6) reads `line=` and `station=` for `hello.line`, and `asset=` for `hello.assets[]` (`id`, `kind`, `station`).

Parser: `qs_line_parse()` in `target/asset/asset_core.c`, host-tested in `target/asset/tests/test_asset.c`. The test also parses the shipped file.

## Syntax
- Plain text, one `key=value` per line.
- `#` starts a comment line. Blank lines are ignored.
- Whitespace around keys, values and fields is trimmed. `\r\n` line endings are accepted.
- Lines are at most 159 characters.
- Any error rejects the whole file and names the offending line: an unknown key or field, a bad number, a duplicate id, an unknown station, a position off the line, or stations out of km order.

| key | value | notes |
|---|---|---|
| `line` | `<id>,<name>` | Optional. Defaults to `line`,`Line`. Becomes `hello.line.id` and `.name`. |
| `station` | `<id>,<name>,<km>` | 2 to 16 stations, in strictly ascending km (0 to 1000). The first and last stations are the line ends. Becomes `hello.line.stations[]`. |
| `asset` | `<id>,<kind>[,field=value...]` | Up to 32 assets. `<kind>` is one of `train`, `elevator`, `escalator`, `doors`. The asset index (the order in the file, from 0) is the `source` of its `QS_ST_ASSET` status. |

Ids follow `[A-Za-z0-9_-]`: stations up to 15 characters, assets up to 31. Names are printable ASCII up to 47 characters, without `"`, `\` or `,`, so statusd can emit them into JSON verbatim.

### asset fields
| field | kinds | default | meaning |
|---|---|---|---|
| `station=<id>` | all (required for elevator, escalator, doors) | | The station the asset belongs to. A train's initial position is this station's km unless `pos_km` is given. |
| `pos_km=<km>` | train | the station's km | Initial position. Must lie within the line ends. A train needs `station` or `pos_km`. From it, at its initial speed, the train must be able to stop before the terminal it heads for at `train.stop_decel_ms2`, or the asset is rejected (`cannot stop before the terminal`). |
| `dir=<d>` | train: `1` or `-1`; elevator: `1`, `-1` or `0` | train `1`, elevator `0` | Train: `1` heads toward the last station, `-1` back. This is the protocol's `dir`. Elevator: travel direction, where `0` means stopped at a floor with its doors open. |
| `speed_kmh=<v>` | train | the cruise speed | Initial speed, 0 to 160. |
| `cruise_kmh=<v>` | train | policy `train.cruise_kmh` (80) | This train's line speed, 20 to 160. |
| `height_m=<h>` | elevator | 0 | Initial car height above floor 0. Must not exceed the top floor (policy `elevator.floors`, `elevator.floor_h_m`). |
| `floor=<n>` | elevator | | Initial floor, which sets `height_m = n × elevator.floor_h_m`. |

A field that does not apply to the kind is an error.

## Shipped demo line (`target/conf/line.conf`)
The line is fictional and carries no operator branding.
- The Ridgeway Line has 6 stations over 11.6 km: Harbour 0, Old Town 2.2, Central 4.4, University 6.5, Airport Rd 8.8, Ridgeway 11.6. The first five match the console's dev line (`console/dev/line-def.ts`).
- Two trains run at 80 km/h: T1 at 3.05 km heading out, T2 at 6.2 km heading back.
- Central (CEN) has an elevator, an escalator and a set of platform doors: E-CEN, X-CEN and D-CEN. It is treated as the station nearest the seismic stations. The elevator starts between floors on its way up, so a stop shows it parking at the next floor.

## Policy (`policy.conf`)
`asset_ctl --policy <file>` loads the policy, else `/data/quakestop/policy.conf`. The shipped file is `target/conf/policy.conf`, and it restates the compiled defaults.
- The format is the same `key=value` syntax.
- One file serves every asset, and each kind reads its own keys. Absent keys keep the default.
- Unknown keys or out-of-range values reject the file. With an explicit `--policy` that is an exit with status 1; with the default path the compiled defaults are used.
- Defaults are cited or derived in `qs_asset_policy_default()`.

| key | default | range |
|---|---|---|
| `train.cruise_kmh` | 80 | 20–160 |
| `train.slow_kmh` (level 1 target) | 40 | 5–120, ≤ cruise |
| `train.restricted_kmh` (watchdog) | 25 | 5–60, ≤ cruise |
| `train.stop_decel_ms2` (level 2, fault) | 1.0 | 0.3–3, and ≥ `train.service_decel_ms2` |
| `train.service_decel_ms2` (level 1, watchdog, terminal approach) | 0.8 | 0.3–2 |
| `train.accel_ms2` | 0.8 | 0.1–2 |
| `train.turnaround_s` | 20 | 0–600 |
| `elevator.speed_ms` | 1.0 | 0.1–10 |
| `elevator.floor_h_m` | 4.0 | 2–20 |
| `elevator.floors` | 3 | 2–100 (integer) |
| `elevator.dwell_s` | 6 | 0–600 |
| `elevator.door_open_s` | 2.0 | 0–30 |
| `escalator.speed_ms` | 0.5 | 0.1–0.75 |
| `escalator.stop_decel_ms2` | 0.5 | 0.1–1.0 (EN 115-1: ≤ 1 m/s²) |
| `doors.actuation_s` | 0.5 | 0–30 |
| `level1.elevator` | `continue` | `continue` \| `park` |
| `level1.escalator` | `run` | `run` \| `stop` |
| `level1.doors` | `normal` | `normal` \| `hold` |
| `watchdog.recover_s` | 0.5 | 0–60 |
| `fault.tick_gap_ms` | 500 | 100–10000 |

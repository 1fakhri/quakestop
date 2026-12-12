# Developing QuakeStop

Tooling for working on QuakeStop without the QNX target, and for reviewing the console. None of it is part of the product, and none of it runs on QNX. To build and run the real system, see `README.md`.

## Tests
- **Target C cores on the host:** `cd target && make HOST=1 test` (gcc in WSL), or `scripts/build-target.sh host`. Every portable core (station, DSP, detector, assets and physics, supervisor policy, statusd state and commands, sender rules, SHA-256/HMAC) has its own host test.
- **On the target:** `target/tests/target_smoke.sh` (run by `scripts/smoke.sh`).
- **Python:** `uv run pytest` in `corpus/` and in `model/`.
- **Console:** in `console/`, `pnpm test` (vitest), `pnpm typecheck`, `pnpm build`.

## Console in dev mode
`pnpm dev` in `console/` serves the console on 127.0.0.1:4310 with hot reload. `pnpm bridge` runs the bridge (127.0.0.1:4311), which connects to `statusd` at `QS_STATUSD_ADDR`.

`QS_DEV_SESSION` (read once by `bridge/main.ts`, then removed from its environment) gives the dev and e2e scripts a session without the one-time launch link. Never set it for a real run.

## Dev fake target (a statusd stand-in)
`console/dev/fake-target.ts` speaks `docs/statusd-protocol.md` on 127.0.0.1 while the QNX target is unavailable. It sends `"source":"dev-fixture"` in its hello, so the console labels everything "Dev fixture · not from QNX", and every budget inset says "dev fixture · synthetic".

1. `pnpm dev:fixture` builds `console/fixtures/dev-ridgecrest.jsonl`. The waveforms and trigger times come from the real 2019 Ridgecrest recordings (CI.SRT, CI.WBM, CI.LRL, read from the git-ignored `corpus/out/`). The decisions, forecasts, assets and budgets are synthetic. They follow `target/conf/policy.conf` and `line.conf`, but QNX did not produce them.
2. `QS_DEV_TOKEN=<64 hex> QS_STATUSD_ADDR=127.0.0.1:5545 pnpm dev:fake-target`. The fake target uses its own dev token and never the target's `QS_TOKEN`. Run the bridge with `QS_TOKEN` set to the same dev value.

Process lines follow the shipped `procs.conf` names, but the PIDs are made up. Drill verdicts are computed from the two scripted runs with the supervisor's rules.

### Fake-target knobs (dev only, never QNX behaviour)
| Variable | Effect |
|---|---|
| `QS_FAKE_DRILL_SHIFT_MS=<ms>` | shifts the faulted run's decision, so a drill can fail on timing |
| `QS_FAKE_DRILL_LIE=1` | the "supervisor" reports a pass regardless, to show the console/target disagreement state |
| `QS_FAKE_PROC_DEMO=1` | seeded process states for layout review: a restart storm in backoff, a restart pending, dead, stalled, not installed |
| `QS_FAKE_REJECT_SETTINGS=1` | the "detector" rejects every settings revision |
| `QS_FAKE_SETTINGS_DEFER=1` | the "detector" holds each valid revision as if an event were open, then applies it |
| `QS_FAKE_SETTINGS_SILENT=1` | statusd accepts a revision but the "detector" never confirms it (the pending state) |
| `QS_FAKE_CLOCK_SKEW_MS=<ms>` | the "target" clock runs this far behind the host (negative: ahead), as the QEMU guest's did (~172 s); the status strip's lag must not change |
| `QS_FAKE_CLOCK_DRIFT_MS_PER_S=<ms/s>` | on top of the skew, the "target" clock loses this many ms per second (negative: gains; ±50 max), as the QEMU guest's did (~6 ms/s); the status strip's lag must stay flat |

## Screenshot and review flows
All of these drive the real console and bridge against the dev fake target (statusd stand-in on 127.0.0.1:5545). They expect the console running and no bridge running; each script starts and stops the bridge and the fake target itself.

| Command (in `console/`) | What it captures |
|---|---|
| `QS_STATUSD_ADDR=127.0.0.1:5545 pnpm shots [outDir]` | Line and Timing: idle, live replay, all safe, disconnected, first run (`e2e/screenshots.ts`) |
| `QS_STATUSD_ADDR=127.0.0.1:5545 pnpm shots:states [outDir]` | loading, HTTP errors, selected and hover states (`e2e/states.ts`); holds a state by intercepting the page's bridge traffic |
| `QS_STATUSD_ADDR=127.0.0.1:5545 tsx e2e/t11.ts [outDir]` | Settings, Validation, Events, Event review |
| `QS_STATUSD_ADDR=127.0.0.1:5545 tsx e2e/t12.ts [outDir]` | Processes & drills |
| `QS_STATUSD_ADDR=127.0.0.1:5545 tsx e2e/review-extra.ts [outDir]` | the states the others don't reach |
| `QS_STATUSD_ADDR=127.0.0.1:5545 tsx e2e/security1.ts [outDir]` | the launch-link session states, confirm steps, target-local reset, settings ranges |
| `pnpm build && QS_HOST_RESULTS=<file> tsx e2e/wow.ts [outDir]` | the decision timeline strip, place-name titles, the Cianjur story and warning by distance. `QS_HOST_RESULTS` is a host run's per-event JSON lines; those shots carry a visible "SEEDED · host run, not QNX" chip and are skipped without it |

### Staged review (`pnpm stage-review`)
`scripts/stage-review.ts` stages every screen in every state and audits each one for accessibility (axe plus a computed contrast sweep). It builds the console into its own directory (`.next-review`), serves it on 127.0.0.1:4310 and runs the flows above with `QS_REVIEW_OUT` set, so each shot goes through `e2e/review-hook.ts` (viewport capture, plus `-full` when the page scrolls, and the a11y pass in that state). It names the captures `<nn>-<screen>-<state>-<1440|390>.png` in rail order and writes `MANIFEST.md` and `A11Y.md` next to them. Every state reached through a fake-target knob or intercepted traffic has `mock` in its file name.

Flags: `--skip-build`, `--only base,states,t11,t12,extra,security1,wow`, `--keep-raw` (keeps the raw captures; `QS_REVIEW_RAW` sets their folder), `--out <name>` (the capture folder's name, written under `../pitch/screenshots/<name>` next to this repo).

Captures from these flows are for review only. Anything published (README, video, write-up) is captured on the QNX target, with the console connected to the real statusd.

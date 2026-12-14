# pi-footer

A full-featured, standalone custom footer and telemetry meter for the [Pi coding agent](https://pi.dev). No external dependencies beyond Pi's own host packages.

```
 [plan] ~/src/pi-footer (main*) │ openrouter/meta/muse-ember-1.1:free · low [12k/200k · 6%] ██░░░░░░
 ↑34k ↓2.1k │ cache 72% R12k W3k │ $0.031 │ price $0.27/$1.10
 84 t/s │ ttft 1.2s │ avg 76 · μ 72 · p95 88 │ ▁▄▇▅▂▁▇█▅▃▆▇ │ elapsed 2.4s
 last 450 out · $0.001 · no stalls │ mcp 3/3 │ 14:05
```

Nothing disappears after a hold period: TPS, TTFT, elapsed, and last-request telemetry remain visible until the next request replaces them. When a live value is not available yet, the footer falls back to the latest recorded value instead of showing a dash or blank. The footer wraps by default so every segment is visible.

## Features

Everything below is enabled by default and configurable in `~/.pi/agent/pi-footer.json`.

- **Footer layout**: wraps by default, optional single-line mode
- **Mode and extension statuses**: `plan`/`phase` on the left, all `ctx.ui.setStatus()` values on the right
- **Location**: home-shortened cwd (toggle full path), session name, git branch with dirty `*` and `+staged ~unstaged ?untracked ↑ahead ↓behind` markers
- **Model info**: provider/model, thinking level, model price (`input/output` USD per 1M tokens)
- **Context**: `[used/total · pct%]`, color thresholds, and a `████░░░░` usage bar
- **Session usage**: `↑input ↓output`, cache hit rate plus `R`/`W` cache read/write tokens, cost (`~` marks catalog estimates)
- **Live TPS**: sliding-window tokens per second during streaming, provider-reported output or `chars/4` fallback, speed color tiers (fast/medium/slow)
- **TTFT**: time to first token, live and retained after the request
- **TPS stats**: rolling 60s average, all-time mean, p95, and a sparkline of the last 12 requests
- **Elapsed time**: live elapsed time while streaming and last request duration
- **Last request**: output tokens, cost, stall count and max stall duration
- **Stall diagnostics**: gaps of at least 500ms between deltas are counted and timed
- **Per-turn notification**: after each agent turn, a toast with tokens, throughput, TTFT, elapsed, cost, stalls, provider/model and thinking level
- **Telemetry history**: up to 500 requests retained for stats and export
- **Clock**: local `HH:MM`
- **Commands**:
  - `/footer` — settings menu to toggle every segment, wrap, full path, notifications, reload config
  - `/footer toggle` — switch between pi-footer and Pi's built-in footer
  - `/footer reload` — reload `~/.pi/agent/pi-footer.json`
  - `/footer path` — toggle home-shortened path vs full path
  - `/footer preset minimal|standard|verbose|performance`
  - `/tps` — detailed stats overlay: current TPS, TTFT, elapsed, aggregates, sparkline, context, session totals, last request, recent requests
  - `/tps trace` — ASCII waterfall timeline of the last request plus stall diagnostics
  - `/tps-export [path]` — export request telemetry as JSONL (default `~/.pi/agent/pi-footer-requests.jsonl`)
  - `/usage` — session usage overlay: model, price, context, tokens, cache, cost, per-model breakdown, TPS stats

## Install

From a local checkout:

```bash
pi install /path/to/pi-footer
```

Or try it for one run without adding it to settings:

```bash
pi -e /path/to/pi-footer
```

Restart Pi or run `/reload` after installing.

## Configuration

Optional config lives at `~/.pi/agent/pi-footer.json` (override path with `PI_FOOTER_CONFIG`). Missing keys use defaults; all segments default to `true` and `wrap` defaults to `true`.

```json
{
  "segments": {
    "cwd": true,
    "git": true,
    "model": true,
    "provider": true,
    "thinking": true,
    "context": true,
    "contextBar": true,
    "tokens": true,
    "cache": true,
    "cost": true,
    "price": true,
    "tps": true,
    "ttft": true,
    "tpsStats": true,
    "sparkline": true,
    "elapsed": true,
    "lastRequest": true,
    "statuses": true,
    "clock": true
  },
  "wrap": true,
  "fullPath": false,
  "tpsWindowSec": 1,
  "tpsUpdateMs": 200,
  "tpsMinElapsedSec": 1,
  "finalMinElapsedSec": 0.1,
  "tpsThresholds": { "fast": 50, "slow": 20 },
  "contextThresholds": { "warning": 60, "error": 85 },
  "statsWindowSec": 60,
  "sparklinePoints": 12,
  "stallThresholdMs": 500,
  "maxHistory": 500,
  "notifyOnTurn": true
}
```

- `tpsWindowSec` / `tpsMinElapsedSec` / `tpsUpdateMs` — live TPS sliding window, minimum window, update interval
- `finalMinElapsedSec` — shorter floor for final TPS on quick responses
- `tpsThresholds` — `fast`/`slow` color tiers
- `contextThresholds` — `warning`/`error` context colors
- `statsWindowSec` / `sparklinePoints` — rolling average window and sparkline length
- `stallThresholdMs` — delta gap that counts as a stall
- `maxHistory` — retained request count
- `notifyOnTurn` — show a summary toast after each agent turn

## How TPS is measured

- Live TPS uses a sliding window over provider-reported `usage.output`, falling back to a `chars / 4` estimate for providers that only report usage at the end.
- Timing starts at the first generated token, so TTFT does not drag the number down.
- Live TPS clamps very short windows to `tpsMinElapsedSec` (default 1s) to avoid spikes from provider usage lumps; final TPS clamps to `finalMinElapsedSec` (default 0.1s) so quick replies still show a nonzero rate.
- Text, thinking, and tool-call deltas all count toward generation speed.
- Final request TPS uses the completed output tokens over generation time (first token to end).

## Development

```bash
bun test
bun run all
```

`bun run all` upgrades dependencies and runs the full check suite (clean, format, lint, unused exports, and typecheck).

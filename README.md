# pi-footer

A full-featured, standalone custom footer and telemetry meter for the [Pi coding agent](https://pi.dev). No runtime dependencies beyond Pi's host packages.

![pi-footer screenshot](docs/screenshot.svg)

Nothing disappears after a hold period: TPS, TTFT, elapsed, and last-request telemetry remain visible until the next request replaces them. When a live value is not available yet, the footer falls back to the latest recorded value instead of showing a dash or blank. The footer wraps by default so every segment is visible.

## Features

Everything below is enabled by default and configurable in `~/.pi/agent/pi-footer.json`.

- **Footer layout**: wraps by default, optional single-line mode
- **Mode and extension statuses**: `plan`/`phase` on the left, all `ctx.ui.setStatus()` values on the right
- **Location**: home-shortened cwd (toggle full path), session name, git branch with dirty `*` and `+staged ~unstaged ?untracked ↑ahead ↓behind` markers
- **Model info**: provider/model, thinking level, model price (`input/output` USD per 1M tokens from the model or cached `models.dev` data), auto-refreshed `models.dev` catalog cache (24h), optional benchmark score from catalog data or `benchmarks` config (hidden when unknown)
- **Context**: `[used/total · pct%]`, color thresholds, and a `████░░░░` usage bar
- **Session usage**: `↑input ↓output`, cache hit rate plus `R`/`W` cache read/write tokens, **cache savings** estimate, cost (`~` marks catalog estimates)
- **Live TPS**: sliding-window tokens per second during streaming, provider-reported output or `chars/4` fallback, optional EMA smoothing, speed color tiers (fast/medium/slow)
- **TTFT**: time to first token, live and retained after the request
- **TPS stats**: rolling 60s average, mean, p95, and sparkline split into **this session** vs **all-time** (`statsScope` selects the footer view)
- **Elapsed time**: live elapsed time while streaming and last request duration
- **Last request**: output tokens, cost, stall count and max stall duration
- **Stall diagnostics**: gaps of at least 500ms between deltas are counted and timed, plus a live stall alert after `stallAlertMs`
- **Error telemetry**: failed/aborted requests are recorded with stop reason/error, shown in history/stats, and tracked as error counts
- **Tool timing**: slowest tool calls are tracked and shown in `/tps`
- **Quota bars**: polls OpenRouter, DeepSeek, OpenAI Codex, and Claude OAuth when credentials exist, showing usage percent/bar/remaining/balance/reset (hidden when none configured)
- **Alerts**: context warning/error toast thresholds and optional session budget alert
- **Persistence**: request telemetry auto-saves to `~/.pi/agent/pi-footer-history.jsonl` and reloads on session start, so stats survive restarts; persisted timelines are compacted
- **Per-turn notification**: optional summary toast (`notifyOnTurn`, default off) with semantic colors for tokens, throughput, TTFT, elapsed, cost, stalls, provider/model and thinking level
- **Color customization**: override metric colors through `colors` in config
- **Telemetry history**: up to 500 requests retained for stats and export (JSONL, CSV, Markdown)
- **Clock**: local `HH:MM`
- **Commands**:
  - `/footer` — settings menu to toggle every segment, wrap, full path, notifications, persistence, smoothing, context alerts, reload config
  - `/footer toggle` — switch between pi-footer and Pi's built-in footer
  - `/footer reload` — reload `~/.pi/agent/pi-footer.json`
  - `/footer path` — toggle home-shortened path vs full path
  - `/footer preset minimal|compact|standard|verbose|performance`
  - `/footer history [n]` — scrollable request history (default 50)
  - `/footer clear-history` — clear in-memory and persisted history
  - `/footer version` — installed version + latest npm version/update hint
  - `/tps` — scrollable detailed stats overlay: current TPS, TTFT, elapsed, session vs all-time stats, errors, slowest tools, context, usage, cache savings, per-model TPS breakdown, recent requests
  - `/tps trace` — ASCII waterfall timeline of the last request plus stall diagnostics
  - `/tps-export [jsonl|csv|md] [path]` — export telemetry (default `~/.pi/agent/pi-footer-requests.<ext>`)
  - `/usage` — session usage overlay: model, price, benchmark, context, tokens, cache, savings, cost, quota details, per-model breakdown, session/all-time TPS stats

## Install

From npm:

```bash
pi install npm:@chneau/pi-footer
```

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
    "cacheSavings": true,
    "cost": true,
    "price": true,
    "score": true,
    "tps": true,
    "ttft": true,
    "tpsStats": true,
    "sparkline": true,
    "elapsed": true,
    "lastRequest": true,
    "quota": true,
    "statuses": true,
    "clock": true
  },
  "wrap": true,
  "fullPath": false,
  "tpsWindowSec": 1,
  "tpsUpdateMs": 200,
  "tpsMinElapsedSec": 1,
  "finalMinElapsedSec": 0.1,
  "tpsSmoothing": true,
  "tpsEmaAlpha": 0.35,
  "tpsThresholds": { "fast": 50, "slow": 20 },
  "contextThresholds": { "warning": 60, "error": 85 },
  "statsWindowSec": 60,
  "sparklinePoints": 12,
  "stallThresholdMs": 500,
  "maxHistory": 500,
  "notifyOnTurn": false,
  "persistHistory": true,
  "historyPath": "",
  "budgetLimitUsd": 0,
  "contextAlerts": true,
  "quotaPollMs": 60000,
  "colors": {},
  "statsScope": "all",
  "separator": " │ ",
  "benchmarks": {},
  "stallAlertMs": 5000
}
```

- `tpsWindowSec` / `tpsMinElapsedSec` / `tpsUpdateMs` — live TPS sliding window, minimum window, update interval
- `finalMinElapsedSec` — shorter floor for final TPS on quick responses
- `tpsSmoothing` / `tpsEmaAlpha` — exponential moving average for live TPS to damp reasoning-token spikes (final TPS stays exact)
- `tpsThresholds` — `fast`/`slow` color tiers
- `contextThresholds` — `warning`/`error` context colors and context alert thresholds
- `statsWindowSec` / `sparklinePoints` — rolling average window and sparkline length
- `stallThresholdMs` — delta gap that counts as a stall
- `maxHistory` — retained request count
- `notifyOnTurn` — show a summary toast after each agent turn (default off to reduce noise)
- `persistHistory` / `historyPath` — auto-save/load request history; empty path uses `~/.pi/agent/pi-footer-history.jsonl`
- `budgetLimitUsd` — optional session cost alert threshold (`0` disables)
- `contextAlerts` — toast when context crosses warning/error thresholds
- `quotaPollMs` — quota polling interval; keys are read from `~/.pi/agent/auth.json` or `OPENROUTER_API_KEY` / `DEEPSEEK_API_KEY`; OAuth entries for `openai-codex` and `anthropic` are also used
- `statsScope` — `all` (default) or `session` for footer TPS stats; `/tps` shows both
- `separator` — footer segment separator (default `" │ "`)
- `benchmarks` — map of model ids/`provider/model` to benchmark scores, shown in the `score` segment
- `stallAlertMs` — stream stall alert threshold in ms (default 5000)
- `colors` — override semantic colors. Roles: `input`, `output`, `cacheGood`, `cacheWarn`, `cacheBad`, `costBilled`, `costEstimate`, `costOverBudget`, `fast`, `medium`, `slow`, `latencyGood`, `latencyWarn`, `latencyBad`, `durationGood`, `durationWarn`, `durationBad`, `stall`, `stallNone`. Values are Pi theme color tokens (`success`, `warning`, `error`, `accent`, `muted`, `dim`) or theme colors accepted by `theme.fg()`.

Example:

```json
{
  "colors": {
    "fast": "accent",
    "slow": "warning",
    "costOverBudget": "error"
  }
}
```

## How TPS is measured

- Live TPS uses a sliding window over provider-reported `usage.output`, falling back to a `chars / 4` estimate for providers that only report usage at the end.
- Timing starts at the first generated token, so TTFT does not drag the number down.
- Live TPS requires `tpsMinElapsedSec` (default 1s) to avoid spikes from provider usage lumps, and optionally smooths updates with an EMA. Final TPS uses `finalMinElapsedSec` (default 0.1s) so quick replies still show a nonzero rate.
- Text, thinking, and tool-call deltas all count toward generation speed.
- Final request TPS uses the completed output tokens over generation time (first token to end).

## Development

```bash
bun test
bun run all
```

`bun run all` upgrades dependencies and runs the full check suite (clean, format, lint, unused exports, and typecheck). CI runs `bun run check`, `bun test`, and `bun run typecheck` on every push and PR.

Release with:

```bash
bun run release patch   # or minor / major / explicit x.y.z
```

This bumps `package.json`, commits, tags `vX.Y.Z`, pushes, and triggers the trusted-publishing GitHub Actions workflow, which publishes to npm with provenance and creates a GitHub release.

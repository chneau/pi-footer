# pi-footer

A clean, standalone custom footer for the [Pi coding agent](https://pi.dev). No external dependencies beyond Pi's own host packages.

```
 ~/src/pi-footer (main*) │ meta/muse-ember-1.1:free · low [12k/200k · 6%]      ↑34k ↓2.1k · $0.031 · 84 t/s │ 14:05
```

## Features

- Working directory (home shortened to `~`) and session name
- Git branch with dirty `*` and `+staged ~unstaged ?untracked ↑ahead ↓behind` markers
- Active model and thinking level
- Context usage `[used/total · pct%]` with success/warning/error thresholds
- Session tokens (`↑input ↓output`) and cost (`~` marks catalog estimates rather than provider billing)
- Live **tokens per second** while streaming — bright for 4s after a turn, dimmed for 4s, then hidden
- Optional **time to first token** (`ttft 1.2s`)
- Extension statuses from `ctx.ui.setStatus()` (e.g. plan mode)
- Optional clock
- Configurable segments and timings via `~/.pi/agent/pi-footer.json`
- `/footer toggle` and `/footer reload` commands

## Install

From a local checkout:

```bash
pi install /path/to/pi-footer
```

Or try it for one run without adding it to settings:

```bash
pi -e /path/to/pi-footer
```

Once published to npm:

```bash
pi install npm:pi-footer
```

Restart Pi or run `/reload` after installing.

## Configuration

Optional config lives at `~/.pi/agent/pi-footer.json` (override path with `PI_FOOTER_CONFIG`). Everything is enabled by default except TTFT and the clock.

```json
{
  "segments": {
    "cwd": true,
    "git": true,
    "model": true,
    "thinking": true,
    "context": true,
    "tokens": true,
    "cost": true,
    "tps": true,
    "ttft": true,
    "statuses": true,
    "clock": true
  },
  "holdMs": 4000,
  "fadeMs": 8000,
  "wrap": false
}
```

- `holdMs` — how long TPS/TTFT stays bright after a turn ends
- `fadeMs` — total time until TPS/TTFT is hidden (dim between `holdMs` and `fadeMs`)
- `wrap` — wrap to multiple lines when the footer does not fit; otherwise it truncates

Reload config without restarting Pi:

```
/footer reload
```

Toggle between this footer and Pi's built-in footer:

```
/footer toggle
```

## How TPS is measured

- Live TPS uses provider-reported `usage.output` as it arrives, falling back to a `chars / 4` estimate for providers that only report usage at the end.
- Timing starts at the first generated token, so time-to-first-token does not drag the number down.
- A 1 second floor avoids spikes from providers that report reasoning tokens in one lump.
- The final rate after a turn uses the completed response's output tokens.

## Development

```bash
bun test
bun run all
```

`bun run all` upgrades dependencies and runs the full check suite (clean, format, lint, unused exports, and typecheck).

## License

MIT

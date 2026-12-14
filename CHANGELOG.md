# Changelog

## 0.2.2 - 2026-12-14

- Added history commands: `/footer history [n]`, `/footer clear-history`, `/footer version`
- Split TPS stats into this session vs all-time (`statsScope` config, both shown in `/tps`)
- Added CSV and Markdown export formats to `/tps-export`
- Added error telemetry, stream stall alerts (`stallAlertMs`), and slowest-tool timings
- Added automatic `models.dev` catalog refresh with cache, plus `benchmarks` overrides
- Added Codex and Claude OAuth quota providers, quota reset details, and OpenRouter reset
- Added compact preset and configurable footer `separator`
- Hide `score` when no benchmark is known; hide empty quota section
- Default `notifyOnTurn` off to reduce noise
- Compact persisted timeline data to keep JSONL history small
- Added release script (`bun run release patch|minor|major|x.y.z`) and GitHub release step
- Updated CI/publish workflows to current action versions

## 0.2.1

- Published via npm trusted publishing from GitHub Actions with provenance

## 0.2.0

- Added persistence, OpenRouter/DeepSeek quota bars, cache savings, catalog price lookup, EMA smoothing, context/budget alerts, per-model TPS breakdown, scrollable overlays, custom colors, CI, and screenshot

## 0.1.0

- Initial custom footer: cwd/git, model, context, tokens, cost, TPS/TTFT, stats, sparkline, statuses, commands

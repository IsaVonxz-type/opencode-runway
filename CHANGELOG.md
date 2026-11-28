# Changelog

Notable changes to `opencode-pulso` are recorded here.

## [1.0.1] - 2026-11-28

### Changed

- The panel now shows only the quota. The title, the session age and the refresh button were removed; the session age stays in the header button, and the panel refreshes when it opens.

## [1.0.0] - 2026-11-27

### Added

- A button in the session header, left of the context indicator, showing the session age and the weekly quota of the subscription behind the selected model.
- A panel with the 5-hour and weekly windows, a reset countdown and date, a refresh button, and a switch between percentage used and remaining.
- Claude quota from Claude Agent steps and from `anthropic-ratelimit-unified-*` response headers on subscription connections.
- ChatGPT quota from Codex response headers and `codex.rate_limits` WebSocket events.
- A first reading of Claude quota from recent sessions, so the panel is not empty after a restart.

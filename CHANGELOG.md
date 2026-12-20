# Changelog

Notable changes to `opencode-runway` are recorded here.

## [1.3.1](https://github.com/IsaVonxz-type/opencode-runway/compare/v1.3.0...v1.3.1) (2026-12-20)


### Bug Fixes

* wrap quota status messages in the panel ([0eec496](https://github.com/IsaVonxz-type/opencode-runway/commit/0eec4961ce869deb6d9f0161565e0b261afb3a3b))

# [1.3.0](https://github.com/IsaVonxz-type/opencode-runway/compare/v1.2.0...v1.3.0) (2026-12-19)


### Features

* migrate the desktop quota panel and add usage controls ([fed36c2](https://github.com/IsaVonxz-type/opencode-runway/commit/fed36c2562f0db719ce59179f3d7bf1c0151f617))

# [1.2.0](https://github.com/IsaVonxz-type/opencode-runway/compare/v1.1.1...v1.2.0) (2026-11-28)


### Features

* show the quota alone in the button and keep stale readings visible ([0d5b159](https://github.com/IsaVonxz-type/opencode-runway/commit/0d5b1591842f0f420dc6d5838596217d769cfbb3))

## [1.1.1](https://github.com/IsaVonxz-type/opencode-runway/compare/v1.1.0...v1.1.1) (2026-11-28)


### Bug Fixes

* remove styles left over from the panel checkbox ([1596e8e](https://github.com/IsaVonxz-type/opencode-runway/commit/1596e8e69111aaf209b6b35302511b4bb53fa637))

# [1.1.0](https://github.com/IsaVonxz-type/opencode-runway/compare/v1.0.1...v1.1.0) (2026-11-28)


### Features

* add pace marker, usage alerts and a settings page ([b1899b5](https://github.com/IsaVonxz-type/opencode-runway/commit/b1899b50ad09a050288fb6c6e6743d95fa35b579))

## [1.0.1] - 2026-11-28

### Fixed

- The last quota reading is now saved and restored on startup. Before, ChatGPT showed "waiting for data" after every restart of OpenCode or of the plugin until the next reply.

## [1.0.0] - 2026-11-28

First release under the name `opencode-runway`. The project was previously published as `opencode-pulso`, which is now deprecated.

### Added

- A button in the session header, left of the context indicator, showing the session age and the weekly quota of the subscription behind the selected model.
- A panel with the 5-hour and weekly windows, a bar for each, a reset countdown and date, and a switch between percentage used and remaining. It refreshes when it opens.
- Claude quota from Claude Agent steps and from `anthropic-ratelimit-unified-*` response headers on subscription connections.
- ChatGPT quota from Codex response headers and `codex.rate_limits` WebSocket events.
- A first reading of Claude quota from recent sessions, so the panel is not empty after a restart.

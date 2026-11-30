# Changelog

All notable changes to `antigravity-mem0` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.2] - 2026-11-30

### Fixed
- Added `mem0_pause` and `mem0_resume` MCP tools and updated `skills/pause`, `skills/resume`, and `skills/status` so they no longer depend on `${PLUGIN_ROOT}` being exported in agent shell commands.
- Made `src/capture-worker.mjs` lock acquisition PID-aware (`isProcessAlive`, `releaseLock` owner check) and raised `STALE_LOCK_MS` to 300s so slow local extraction runs cannot have their lock stolen mid-flight.
- Constructed `QdrantClient` in `oss` mode with `checkCompatibility: false` to eliminate client/server minor-version mismatch warnings and an extra root compatibility probe per recall.
- Synced `package.json`, `package-lock.json`, and `plugin.json` versions to `0.1.2` and documented reasoning-model `extractModel` latency considerations in `README.md`.

## [0.1.1] - 2026-11-30

### Fixed
- Hardened Desktop GUI Node ABI pinning, async `npm install`, `npm ci` optional dependency lockfile compatibility, and dynamic CLI version testing.

## [0.1.0] - 2026-11-30

### Added
- Dual backend adapter layer (`src/backends/`):
  - `oss` mode using `mem0ai/oss` with an existing Qdrant instance and OpenAI-compatible LLM/embedder endpoints, enforcing startup Qdrant vector dimension verification and explicit SQLite `historyDbPath` (`:memory:` for read-only recall, WAL mode in `$PLUGIN_DATA` for writes).
  - `server` mode using a zero-native-dependency `fetch()` REST client for an existing self-hosted Mem0 HTTP server (`none`, `api-key`, and `bearer` authentication).
- Interactive zero-dependency CLI (`npx antigravity-mem0 install`, `configure`, `doctor`, `status`, `pause`, `resume`, `uninstall`) with live Qdrant collection/dimension detection, live Mem0 server auth/reachability checks, masked TTY secret entry, and Node.js ABI alignment checks.
- Lifecycle hooks (`PreInvocation` recall with per-turn deduplication, timeout budget, pause/breaker fast-path; `Stop` async capture queue via detached `process.execPath` worker).
- MCP server (`src/mcp-server.mjs`) exposing `mem0_search`, `mem0_remember`, `mem0_delete` (strict single-ID deletion), and read-only `mem0_status`.
- Six progressive-disclosure Antigravity skills (`search`, `remember`, `forget`, `status`, `pause`, `resume`) and consolidated `rules/AGENTS.md`.
- Release hygiene audit script (`scripts/audit-release.mjs`), mocked HTTP/MCP/CLI integration tests, and GitHub CI/release workflows.

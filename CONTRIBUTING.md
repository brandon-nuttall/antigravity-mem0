# Contributing to antigravity-mem0

Thank you for contributing! Please keep the following architecture layout, engineering invariants, and release verification checks in mind before opening a pull request.

## Repository Layout

- `bin/cli.mjs` — Zero-dependency CLI (`install`, `configure`, `doctor`, `status`, `pause`, `resume`, `uninstall`).
- `src/mem0-core.mjs` — Config precedence loader, secret resolution (`env` > `$PLUGIN_DATA/secrets.json` > `fallbackSecretsFile`), pause & breaker persistence, URL/config redaction, transcript parser, `stderr` protection.
- `src/backends/` — Unified backend adapters (`oss-backend.mjs`, `server-backend.mjs`, `index.mjs`).
- `src/mcp-server.mjs` — Stdio MCP server exposing `mem0_search`, `mem0_remember`, `mem0_delete`, and `mem0_status`.
- `src/hook-pre-invocation.mjs` — Fast-path `PreInvocation` recall hook.
- `src/hook-stop.mjs` & `src/capture-worker.mjs` — Non-blocking `Stop` hook + detached background capture worker.
- `src/cli-prompts.mjs` & `src/installer.mjs` — Interactive TTY prompts, runtime payload copier, Node ABI verifier, `doctor`/`status`/`uninstall` implementations.
- `skills/` & `rules/AGENTS.md` — Six Antigravity slash skills and always-on rule guidance.
- `scripts/audit-release.mjs` — Hygiene, manifest, pinned-dependency, and safety audit script.
- `test/` — Offline unit, mocked HTTP/MCP/hook integration, CLI tests, and optional live smoke test.

## Load-Bearing Invariants

1. **Keep `@qdrant/js-client-rest` pinned to `1.18.0`** in both `dependencies` and `overrides`: `mem0ai@3.3.1` calls `client.search()`, which was removed in `@qdrant/js-client-rest@1.19.0+`.
2. **Always validate Qdrant collection dimensions first**: `mem0ai/oss` defaults to `1536` dims; mismatching a collection causes silent write failures or collection deletion on Python co-writers.
3. **Pass both `historyStore` and top-level `historyDbPath`**: `mem0ai/oss` uses a stripping Zod config schema and defaults to relative `./memory.db` in `cwd` if either key is missing. Use `:memory:` for read-only recall and an explicit absolute path in `$PLUGIN_DATA` with SQLite WAL mode for writes.
4. **Never write logs to `stdout`**: Call `redirectConsoleToStderr()` before importing `mem0ai/oss`. MCP uses `stdout` for JSON-RPC and Antigravity hooks parse `stdout` as JSON.
5. **Never call `reset()`, `deleteCol()`, `deleteAll()`, or unscoped `DELETE /memories`**: Collections may be shared across multiple agents. Only single-memory deletion by validated non-empty ID is permitted.
6. **Spawn workers with `process.execPath`** and keep `mem0ai/oss` dynamically imported only inside `oss` mode so `server` mode and paused/deduped hook skips remain fast with zero native-addon overhead.
7. **Keep `hooks.json` at the plugin root**, `rules/AGENTS.md` free of YAML frontmatter, and `plugin.json` restricted to Antigravity's allowed top-level fields.

## Verification & Release Workflow

Run the full offline test suite and release hygiene audit before every PR:

```bash
npm run check
agy plugin validate --strict --json .
```

GitHub Actions (`.github/workflows/ci.yml`) runs `npm ci`, `npm run check`, and a packed tarball install smoke check on Node 20 and 22. Tagging `vX.Y.Z` triggers `.github/workflows/release.yml` to run checks, publish to npm with `--provenance --access public`, and create a GitHub Release.

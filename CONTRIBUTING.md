# Contributing to antigravity-mem0

Thank you for contributing! Please keep the following architecture invariants and testing guidelines in mind before opening a pull request.

## Architecture Overview

- `src/mem0-core.mjs` — Config loader, secret resolution, Qdrant dimension verification, `mem0ai/oss` engine factory, transcript parser, atomic state/breaker persistence.
- `src/mcp-server.mjs` — Stdio MCP server exposing `mem0_search`, `mem0_remember`, and `mem0_delete`.
- `src/hook-pre-invocation.mjs` — `PreInvocation` lifecycle hook that fast-paths on repeat invocations in the same turn and injects `## Mem0 Memory` system messages on new turns.
- `src/hook-stop.mjs` & `src/capture-worker.mjs` — `Stop` lifecycle hook that writes a `0o600` job file and spawns a detached background worker under a per-conversation lockfile.

## Load-Bearing Invariants

1. **Keep `@qdrant/js-client-rest` pinned to `1.18.0`**: `mem0ai@3.3.1` calls `client.search()`, which was removed in `@qdrant/js-client-rest@1.19.0+`.
2. **Always validate Qdrant collection dimensions first**: `mem0ai/oss` defaults to `1536` dims; mismatching a collection causes silent write failures or collection deletion on Python co-writers.
3. **Pass both `historyStore` and top-level `historyDbPath`**: `mem0ai/oss` uses a stripping Zod config schema and defaults to relative `./memory.db` in `cwd` if either key is wrong/missing. Use `:memory:` for read-only hooks and an explicit absolute path in `$PLUGIN_DATA` with SQLite WAL mode for writes.
4. **Never write logs to `stdout`**: Call `redirectConsoleToStderr()` before importing `mem0ai/oss`. MCP uses `stdout` for JSON-RPC and Antigravity hooks parse `stdout` as JSON.
5. **Never call `reset()`, `deleteCol()`, or `deleteAll()`**: Collections may be shared across multiple agents. Only single-memory deletion by validated ID (`store.delete(id)`) is permitted.
6. **Spawn workers with `process.execPath`**: Ensures detached child processes use the exact Node ABI that loaded `better-sqlite3`.

## Running Tests

- Offline unit tests (no Qdrant/LLM required):
  ```bash
  npm test
  ```
- Optional live smoke tests against a throwaway collection (`antigravity_mem0_smoke_test`, deleted on exit):
  ```bash
  MEM0_QDRANT_URL=http://localhost:6333 \
  MEM0_LLM_BASE_URL=https://api.openai.com/v1 \
  MEM0_LLM_API_KEY=... \
  npm run test:smoke
  ```

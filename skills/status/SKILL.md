---
name: status
description: Check antigravity-mem0 configuration, pause and circuit-breaker state, and live backend health. Use when troubleshooting why memory recall or capture is inactive or failing.
disable-model-invocation: false
---

# Mem0 Status & Diagnostics

Inspect active configuration and live backend health without exposing secrets.

## Steps

1. Call the `mem0_status` MCP tool to inspect active mode (`oss` or `server`), redacted config, pause state, circuit-breaker state, and backend health.
2. When deeper local environment checks (Node ABI / `better-sqlite3`, manifest checks, file permissions) are useful, resolve `<plugin-dir>` from this skill file's `skills/status/SKILL.md` path (for example `~/.gemini/config/plugins/antigravity-mem0` or `./.agents/plugins/antigravity-mem0`) and run:
   ```bash
   node "<plugin-dir>/bin/cli.mjs" status --json
   node "<plugin-dir>/bin/cli.mjs" doctor --json
   ```
3. Summarize only observed fields:
   - Clearly distinguish `auth_error` (HTTP 401/403), `missing_secret`, `dimension_mismatch`, and `unreachable` from an empty search result ("no memories found").
   - If the circuit breaker is open or hooks are paused, state why and how to resume (`/antigravity-mem0:resume` or waiting out the cooldown).

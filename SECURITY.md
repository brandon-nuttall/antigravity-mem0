# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in `antigravity-mem0`, please report it privately via GitHub Security Advisories on the repository (`https://github.com/brandon-nuttall/antigravity-mem0/security/advisories/new`) rather than opening a public issue.

## Secret Handling Model

- **Out-of-repo storage**: API keys (`qdrantApiKey`, `llmApiKey`, `serverApiKey`) are never stored inside the plugin source directory or `config.json`.
- **Resolution order**:
  1. Environment variables (`MEM0_QDRANT_API_KEY`, `MEM0_LLM_API_KEY` / `OPENAI_API_KEY`, `MEM0_SERVER_API_KEY`)
  2. `$PLUGIN_DATA/secrets.json` (written atomically by the installer with file mode `0600` inside a `0700` data directory)
  3. Optional `fallbackSecretsFile`
- **Redacted diagnostics**: `mem0_status`, `antigravity-mem0 status`, and `antigravity-mem0 doctor` report whether keys are configured and which source provided them without printing secret values.
- **Never store secrets in memories**: Both `rules/AGENTS.md` and `/antigravity-mem0:remember` instruct agents never to save passwords, tokens, or API keys in Mem0.

## CodeQL Analysis & Documented Exceptions

Automated static analysis runs via [`.github/workflows/codeql.yml`](.github/workflows/codeql.yml) using [`.github/codeql/codeql-config.yml`](.github/codeql/codeql-config.yml) with the `security-extended` query suite across `src/**`, `bin/**`, and `scripts/**`.

### Exception 1: `js/file-access-to-http` (Excluded)

- **Why triggered**: CodeQL's taint-tracking rule flags outbound `fetch()` calls whose URLs or authentication headers originate from local JSON files on disk.
- **Why intentional**: `antigravity-mem0` is a local plugin and CLI client whose explicit function is to read the user's backend configuration (`$PLUGIN_DATA/config.json`) and credentials (`$PLUGIN_DATA/secrets.json` or optional `fallbackSecretsFile`) and send authenticated requests to the user's configured Qdrant (`src/backends/oss-backend.mjs`) or self-hosted Mem0 HTTP server (`src/backends/server-backend.mjs`).
- **Compensating controls**:
  - Endpoint URLs are restricted to `http://` and `https://` (`parseBaseUrl`, `validateHttpUrl`).
  - Secret files are written atomically at `0600` inside a `0700` `$PLUGIN_DATA` directory and `doctor` warns if permissions are wider than `0600`.
  - All outbound HTTP requests enforce `AbortSignal.timeout(...)` (`2000`–`5000` ms) and never read or transmit arbitrary workspace files.
  - Status, doctor, and error outputs redact credentials (`redactConfig`, `redactUrl`).
- **Review trigger**: Re-evaluate if `antigravity-mem0` ever introduces a network-accessible server or accepts untrusted remote configuration URLs.

### Exception 2: `test/**` Path Exclusion (`paths-ignore`)

- **Why excluded**: Unit, CLI, and integration tests (`test/**`) use ephemeral `127.0.0.1` mock HTTP servers and test fixtures that intentionally trigger edge-case behavior and would generate non-actionable findings.
- **Scope**: Only `test/**` is excluded; all shipped runtime code (`src/**`, `bin/**`) and release verification tooling (`scripts/**`) remain scanned.

## Dependency Vulnerability Tracking

- Direct `zod` dependency is upgraded to `^4.6.7` (addressing `GHSA-mrhx-c7xc-m3w5` for `src/mcp-server.mjs` and `@modelcontextprotocol/sdk`).
- Upstream `mem0ai@3.3.1` pins a nested `zod@^3.24.1` dependency used internally for its local OSS `MemoryConfigSchema` validation; this nested dependency cannot be upgraded without a breaking upstream `mem0ai` major bump (which would also affect the pinned `@qdrant/js-client-rest@1.18.0` adapter invariant). Revisit when upstream `mem0ai` stabilizes Qdrant + Zod v4 support.

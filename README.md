# antigravity-mem0

Self-hosted / OSS **Mem0** long-term memory plugin and CLI installer for **Google Antigravity** (CLI, Desktop IDE, and Antigravity 2.0).

`antigravity-mem0` connects Antigravity directly to an **already-running** local or remote Mem0 backend—it does **not** provision containers, databases, or model servers. Unlike cloud-only plugins tied to `mem0.ai`, it gives Antigravity automatic cross-session recall, asynchronous fact capture, MCP tools, and slash skills against your own infrastructure so Antigravity can share one memory pool across agents.

## Supported Backends

| Mode | How it connects | Best for | Native SQLite addon? |
|---|---|---|---|
| `oss` *(default)* | Runs `mem0ai/oss` in-process against your existing **Qdrant** + **OpenAI-compatible** LLM & embedder endpoint (OpenAI, LiteLLM, Ollama `/v1`, vLLM, LM Studio) | Sharing an existing Qdrant collection or running serverless directly against Qdrant + an OpenAI-compatible API | Yes (`better-sqlite3`, auto-checked by `install` / `doctor`) |
| `server` | Direct `fetch()` REST client for your existing **self-hosted Mem0 HTTP server** (`POST /search`, `POST /memories`, `GET /memories`, `DELETE /memories/{id}`) | Shared team Mem0 API servers, `none` / `X-API-Key` / `Bearer` auth, and zero native-addon ABI risk | **No** (pure Node.js `fetch()`) |

## Quickstart (< 2 minutes)

### Recommended: Interactive Installer via `npx`

```bash
npx antigravity-mem0 install
```

The installer walks you through choosing **Global** (`~/.gemini/config/plugins/antigravity-mem0`) or **Workspace** (`./.agents/plugins/antigravity-mem0`) scope, selecting `oss` or `server` mode, probing your Qdrant collections/dimensions or Mem0 server auth live, storing API keys safely in `$PLUGIN_DATA/secrets.json` (`0600`) or env vars, verifying Node.js ABI compatibility, and running `doctor`.

> Note: `npx` runs from a temporary cache, so `install` copies the runtime plugin payload into your chosen plugin directory rather than symlinking into `~/.npm/_npx`.

### Alternative: Global npm Install

```bash
npm install -g antigravity-mem0
antigravity-mem0 install
```

### Alternative: Manual Git Clone

```bash
git clone https://github.com/brandon-nuttall/antigravity-mem0 ~/.gemini/config/plugins/antigravity-mem0
cd ~/.gemini/config/plugins/antigravity-mem0
npm install --omit=dev
node ./bin/cli.mjs configure
```

After installing, Antigravity discovers plugins automatically on the next turn (or run `agy plugin enable antigravity-mem0` / toggle it under **Customizations > Plugins**). `antigravity-mem0` never edits `~/.gemini/config/config.json`.

## CLI Command Reference

```text
antigravity-mem0 <command> [options]
```

| Command | Purpose |
|---|---|
| `install` | Install plugin files into global/workspace/custom dir, install runtime deps, write config/secrets, verify ABI, and run `doctor` |
| `configure` | Reconfigure `$PLUGIN_DATA/config.json` and `secrets.json` without reinstalling plugin files |
| `doctor [--json]` | Run diagnostic checks (Node >= 20, manifest integrity, config, secret sources & permissions, live backend health, `better-sqlite3` ABI, pause/breaker state) |
| `status [--json]` | Display redacted active config, pause/circuit-breaker state, and live backend health |
| `pause [--reason <text>]` | Pause automatic `PreInvocation` recall and `Stop` capture hooks immediately (existing memories remain intact and searchable) |
| `resume` | Resume automatic recall and capture hooks |
| `uninstall [--purge-data]` | Remove installed plugin directory (and optionally `$PLUGIN_DATA`); never deletes Qdrant collections or remote memories |

### Non-Interactive Install Examples

Self-hosted Mem0 HTTP server:

```bash
npx antigravity-mem0 install \
  --mode server \
  --server-url https://mem0.example.com \
  --server-auth bearer \
  --server-api-key "your-server-token" \
  --user-id alice \
  --store-secrets file \
  --yes
```

Direct `oss` mode (Qdrant + local Ollama / LiteLLM gateway):

```bash
npx antigravity-mem0 install \
  --mode oss \
  --qdrant-url http://localhost:6333 \
  --qdrant-collection shared_memory \
  --qdrant-dimensions 768 \
  --llm-base-url http://localhost:11434/v1 \
  --llm-api-key ollama \
  --embed-model nomic-embed-text \
  --extract-model llama3.2 \
  --user-id alice \
  --store-secrets file \
  --yes
```

Key CLI flags: `--scope global|workspace`, `--dir <path>`, `--mode oss|server`, `--qdrant-url`, `--qdrant-collection`, `--qdrant-dimensions`, `--qdrant-api-key`, `--llm-base-url`, `--llm-api-key`, `--embed-model`, `--extract-model`, `--server-url`, `--server-auth none|api-key|bearer`, `--server-api-key`, `--user-id`, `--agent-id`, `--store-secrets file|env`, `--recall true|false`, `--capture true|false`, `--node-bin <path>`, `--skip-npm-install`, `--yes`, `--non-interactive`, `--json`.

## Configuration & Secret Precedence

### Config Merge Order (later wins)

1. Built-in defaults
2. `<pluginRoot>/config.json` (optional local override)
3. `$PLUGIN_DATA/config.json` (persistent across upgrades; defaults to `~/.gemini/antigravity/plugin_data/antigravity-mem0/config.json`)
4. `MEM0_*` environment variables

### Secret Resolution Order (later fallback)

1. Environment variables: `MEM0_QDRANT_API_KEY`, `MEM0_LLM_API_KEY` / `OPENAI_API_KEY`, `MEM0_SERVER_API_KEY`
2. `$PLUGIN_DATA/secrets.json` (written atomically at mode `0600` — recommended when Antigravity IDE launches without shell exports)
3. Optional `fallbackSecretsFile` (an existing OSS `mem0.json` file)

### Options & Environment Variables

| JSON Key | Env Variable | Default | Description |
|---|---|---|---|
| `mode` | `MEM0_MODE` | `"oss"` | Backend adapter (`oss` or `server`) |
| `userId` | `MEM0_USER_ID` | `$USER` / `"default"` | Principal identifier for memory scoping |
| `agentId` | `MEM0_AGENT_ID` | `""` | Leave empty to share one dedup pool across agents; set to isolate Antigravity |
| `qdrantUrl` | `MEM0_QDRANT_URL` | `"http://localhost:6333"` | Qdrant REST URL (`oss` mode) |
| `qdrantCollection` | `MEM0_QDRANT_COLLECTION` | `"antigravity_memory"` | Qdrant collection name (`oss` mode) |
| `qdrantDimensions` | `MEM0_QDRANT_DIMENSIONS` | `1536` | Must match your collection & embedder (`oss` mode) |
| `llmBaseUrl` | `MEM0_LLM_BASE_URL` | `"https://api.openai.com/v1"` | OpenAI-compatible base URL (`oss` mode) |
| `embedModel` | `MEM0_EMBED_MODEL` | `"text-embedding-3-small"` | Embedding model ID (`oss` mode) |
| `extractModel` | `MEM0_EXTRACT_MODEL` | `"gpt-4o-mini"` | Fact extraction model ID (`oss` mode) |
| `serverUrl` | `MEM0_SERVER_URL` | `"http://localhost:8000"` | Mem0 HTTP REST server base URL (`server` mode) |
| `serverAuthType` | `MEM0_SERVER_AUTH_TYPE` | `"none"` | Server auth (`none`, `api-key`, or `bearer`) |
| `serverTimeoutMs` | `MEM0_SERVER_TIMEOUT_MS` | `5000` | Request timeout for `server` mode HTTP calls |
| `fallbackSecretsFile` | `MEM0_FALLBACK_SECRETS_FILE` | `""` | Optional OSS `mem0.json` fallback path |
| `recallEnabled` | `MEM0_RECALL_ENABLED` | `true` | Enable `PreInvocation` recall hook |
| `recallTopK` | `MEM0_RECALL_TOP_K` | `5` | Max memories injected per turn |
| `recallThreshold` | `MEM0_RECALL_THRESHOLD` | `0.2` | Minimum similarity score (`0`–`1`) |
| `recallTimeoutMs` | `MEM0_RECALL_TIMEOUT_MS` | `2500` | Hard latency cap for `PreInvocation` recall |
| `captureEnabled` | `MEM0_CAPTURE_ENABLED` | `true` | Enable async `Stop` turn capture |
| `historyDbPath` | `MEM0_HISTORY_DB_PATH` | `$PLUGIN_DATA/mem0-history.db` | Explicit SQLite audit history path (`oss` write mode) |

## MCP Tools & Antigravity Skills

### MCP Tools (`src/mcp-server.mjs`)

- `mem0_search` — Semantic search scoped to `userId` (`query`, optional `topK`, `threshold`)
- `mem0_remember` — Store one concise, self-contained durable fact (`text`)
- `mem0_delete` — Delete a single memory by verified `id`
- `mem0_status` — Inspect redacted config, pause/breaker state, and live backend health
- `mem0_pause` — Pause automatic `PreInvocation` recall and `Stop` capture hooks (`optional reason`)
- `mem0_resume` — Resume automatic `PreInvocation` recall and `Stop` capture hooks

### Slash Skills

- `/antigravity-mem0:search [query] [--top-k n] [--threshold f]` — Search long-term memory
- `/antigravity-mem0:remember [fact]` — Distill a durable fact and store it via `mem0_remember`
- `/antigravity-mem0:forget [topic or id]` — Search, confirm IDs, and delete individually
- `/antigravity-mem0:status` — Run diagnostics and distinguish auth/dimension errors from empty results
- `/antigravity-mem0:pause [reason]` — Pause automatic recall/capture hooks while keeping memories intact
- `/antigravity-mem0:resume` — Resume automatic recall/capture hooks

## Built-In Safety Guards & Troubleshooting

- **Dimension mismatch (`oss` mode)**: Before initializing `mem0ai/oss`, the plugin checks `GET <qdrantUrl>/collections/<collection>`. If stored vector dimensions differ from `qdrantDimensions`, the engine disables itself and logs the exact mismatch to `stderr` rather than corrupting or resetting your collection. Fix `qdrantDimensions` via `antigravity-mem0 configure`.
- **Node ABI mismatch (`nvm` / `fnm` vs system `node`)**: In `oss` mode, `mem0ai/oss` loads `better-sqlite3`. If your shell uses `nvm` while Antigravity GUI spawns `/usr/bin/node`, `install` detects the mismatch and lets you either install deps with the system `node` or pin `--node-bin` inside the installed copy's `hooks.json` & `mcp_config.json`. Alternatively, `server` mode has zero native addons.
- **Auth rejected (`401` / `403`)**: Run `antigravity-mem0 doctor` to inspect whether `serverApiKey` / `qdrantApiKey` is missing or rejected and update it via `antigravity-mem0 configure`.
- **Circuit breaker open**: After 3 consecutive hook errors, automatic hooks pause for 10 minutes (`$PLUGIN_DATA/breaker.json`) so agent turns stay fast; explicit MCP tools (`mem0_search`, `mem0_status`) remain available.
- **Slow `mem0_remember` / extraction with reasoning models**: In `oss` mode, `mem0ai/oss` runs multiple sequential LLM calls per `add()`. Background `Stop` capture runs detached without blocking turns, but using a thinking/reasoning model as `extractModel` can make interactive `mem0_remember` calls take 30–70s. Prefer a fast non-thinking model for `extractModel` when snappy interactive writes matter.
- **No bulk wipes**: Neither hooks, MCP tools, nor `uninstall` ever reset collections or wipe all memories.

## Development & Testing

```bash
npm run check
agy plugin validate --strict --json .
```

Optional live integration smoke test against a throwaway collection (`antigravity_mem0_smoke_test`, deleted on exit):

```bash
MEM0_QDRANT_URL=http://localhost:6333 \
MEM0_LLM_BASE_URL=http://localhost:4000/v1 \
MEM0_LLM_API_KEY="your-api-key" \
MEM0_QDRANT_DIMENSIONS=384 \
npm run test:smoke
```

## License

[MIT](./LICENSE)

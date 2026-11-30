# antigravity-mem0

Self-hosted / OSS **Mem0** memory plugin for **Google Antigravity** (CLI, Desktop IDE, and Antigravity 2.0).

Unlike the official Mem0 Cloud plugin (which requires a `mem0.ai` Platform API key), `antigravity-mem0` runs `mem0ai/oss` **in-process** directly against your own **Qdrant** vector database and any **OpenAI-compatible** LLM & embedding endpoint (OpenAI, LiteLLM, Ollama/vLLM OpenAI endpoints, LM Studio, etc.). That lets Antigravity share one memory store seamlessly with other local agents.

## Features

- **Automatic Per-Turn Recall (`PreInvocation` hook)**: Queries relevant memories once per user turn (within a configurable latency budget, failing open to `{}` on slow/offline backends) and injects a `## Mem0 Memory` system message.
- **Asynchronous Fact Capture (`Stop` hook + detached worker)**: After normal turn completion (`NO_TOOL_CALL`), parses the turn from `transcript.jsonl`, ignores previously injected `## Mem0 Memory` blocks, truncates at sentence boundaries, and extracts durable facts in the background without blocking the UI.
- **MCP Memory Tools (`mcp_config.json`)**:
  - `mem0_search` — Semantic + BM25 hybrid search scoped to `user_id`
  - `mem0_remember` — Store a concise self-contained fact
  - `mem0_delete` — Delete a single memory by ID
- **Built-In Safety Guards**:
  - Verifies Qdrant collection vector dimensions before engine startup so dimension mismatches fail loudly instead of corrupting writes or wiping collections.
  - Never calls `reset()`, `deleteCol()`, or `deleteAll()`.
  - Shared circuit breaker pauses automatic hooks for 10 minutes after 3 consecutive failures while keeping explicit MCP tools available.

## Prerequisites

- **Node.js >= 20** (must match the `node` binary on Antigravity's `PATH`, because `mem0ai/oss` uses `better-sqlite3`).
- A reachable **Qdrant** instance (e.g. `http://localhost:6333`).
- An **OpenAI-compatible** LLM & embedding API (`MEM0_LLM_API_KEY` or `OPENAI_API_KEY`).

## Installation

1. Clone into Antigravity's global plugins directory:
   ```bash
   git clone https://github.com/<your-org>/antigravity-mem0 ~/.gemini/config/plugins/antigravity-mem0
   cd ~/.gemini/config/plugins/antigravity-mem0
   npm install --omit=dev
   ```
   > **Tip (`nvm` / multiple Node versions):** Run `npm install` with the same `node` executable Antigravity runs on its default `PATH` (for example `/usr/bin/npm` if Antigravity spawns `/usr/bin/node`) so `better-sqlite3` matches the runtime ABI.

2. Configure your endpoints (see **Configuration** below).
3. Antigravity discovers global plugins automatically from `~/.gemini/config/plugins/`. Verify or toggle it in **Customizations > Plugins**.

## Configuration

Configuration is merged in the following order (later wins):
1. Built-in defaults
2. `<pluginRoot>/config.json` (optional local override)
3. `$PLUGIN_DATA/config.json` (persistent across plugin updates; defaults to `~/.gemini/antigravity/plugin_data/antigravity-mem0/config.json`)
4. `MEM0_*` environment variables

Copy `config.example.json` to `$PLUGIN_DATA/config.json` (recommended) or `<pluginRoot>/config.json` and edit as needed.

### Key Options & Environment Variables

| JSON Key | Env Variable | Default | Description |
|---|---|---|---|
| `userId` | `MEM0_USER_ID` | `$USER` / `"default"` | Principal identifier for memory scoping |
| `agentId` | `MEM0_AGENT_ID` | `""` | Leave empty to share one dedup pool across agents |
| `qdrantUrl` | `MEM0_QDRANT_URL` | `http://localhost:6333` | Qdrant REST URL |
| `qdrantCollection` | `MEM0_QDRANT_COLLECTION` | `antigravity_memory` | Qdrant collection name |
| `qdrantDimensions` | `MEM0_QDRANT_DIMENSIONS` | `1536` | **Must match** your embedding model & Qdrant collection |
| — | `MEM0_QDRANT_API_KEY` | *(optional)* | Qdrant API key (omit for unauthenticated local Qdrant) |
| `llmBaseUrl` | `MEM0_LLM_BASE_URL` | `https://api.openai.com/v1` | OpenAI-compatible base URL |
| `embedModel` | `MEM0_EMBED_MODEL` | `text-embedding-3-small` | Embedding model ID |
| `extractModel` | `MEM0_EXTRACT_MODEL` | `gpt-4o-mini` | Fact extraction / dedup model ID |
| — | `MEM0_LLM_API_KEY` / `OPENAI_API_KEY` | *(required)* | API key for LLM & embedder |
| `fallbackSecretsFile` | `MEM0_FALLBACK_SECRETS_FILE` | `""` | Optional OSS `mem0.json` path to read API keys from |
| `recallEnabled` | `MEM0_RECALL_ENABLED` | `true` | Enable `PreInvocation` recall |
| `recallTopK` | `MEM0_RECALL_TOP_K` | `5` | Max memories recalled per turn |
| `recallThreshold` | `MEM0_RECALL_THRESHOLD` | `0.2` | Minimum score threshold (`0`–`1`) |
| `recallTimeoutMs` | `MEM0_RECALL_TIMEOUT_MS` | `2500` | Hard timeout for `PreInvocation` recall |
| `captureEnabled` | `MEM0_CAPTURE_ENABLED` | `true` | Enable `Stop` turn capture |
| `historyDbPath` | `MEM0_HISTORY_DB_PATH` | `$PLUGIN_DATA/mem0-history.db` | Explicit SQLite audit history path |

### Example: Local Qdrant + LiteLLM / Ollama

```json
{
  "userId": "alice",
  "agentId": "",
  "qdrantUrl": "http://localhost:6333",
  "qdrantCollection": "shared_memory",
  "qdrantDimensions": 384,
  "llmBaseUrl": "http://localhost:4000/v1",
  "embedModel": "text-embedding-3-small",
  "extractModel": "local-extract-model"
}
```

## Troubleshooting

- **`better_sqlite3.node` ABI mismatch (`NODE_MODULE_VERSION`)**: Re-run `npm rebuild better-sqlite3` using the exact `node` binary Antigravity spawns on `PATH`.
- **Dimension mismatch warning**: Check `GET <qdrantUrl>/collections/<qdrantCollection>` and align `qdrantDimensions` with your collection's `vectors.size` and embedding model output dimensions.
- **No memories recalled**: Confirm `MEM0_LLM_API_KEY` (or `OPENAI_API_KEY`) is exported in Antigravity's environment or configured via `fallbackSecretsFile`, and check stderr hook logs.

## Development & Testing

```bash
npm test
```

To run the optional live integration smoke test against a throwaway Qdrant collection (`antigravity_mem0_smoke_test`):

```bash
MEM0_QDRANT_URL=http://localhost:6333 \
MEM0_LLM_BASE_URL=http://localhost:4000/v1 \
MEM0_LLM_API_KEY=sk-... \
MEM0_QDRANT_DIMENSIONS=384 \
npm run test:smoke
```

## License

[MIT](./LICENSE)

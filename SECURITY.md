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

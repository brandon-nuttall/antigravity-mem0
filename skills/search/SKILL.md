---
name: search
description: Search the shared Mem0 long-term memory store for facts about user preferences, environment details, project conventions, or past decisions.
argument-hint: "[query] [--top-k number] [--threshold number]"
disable-model-invocation: false
---

# Search Mem0 Memories

Call the `mem0_search` MCP tool with the user's question or topic.

## Argument Handling

- Extract `--top-k <n>` (integer `1`–`50`) and pass it as `topK`; omit to use the configured default.
- Extract `--threshold <float>` (`0`–`1`) and pass it as `threshold`; omit to use the configured default.
- Strip `--top-k` and `--threshold` flags from `query` so only the semantic search question is sent.

## Reporting Results

- Summarize the returned memories concisely with their IDs when helpful.
- If `mem0_search` returns an error (for example `memory backend unavailable` or authentication failure), report the error clearly instead of saying no memories exist; suggest checking `/antigravity-mem0:status`.

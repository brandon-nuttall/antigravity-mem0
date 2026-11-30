---
name: remember
description: Distill and save a durable fact, standing preference, or architectural constraint to shared Mem0 memory. Use when the user explicitly asks to remember or save something for future sessions.
argument-hint: "[fact to remember]"
disable-model-invocation: true
---

# Remember a Durable Fact

Store an explicit durable memory using the `mem0_remember` MCP tool.

## Steps

1. **Reject secrets and transient state**: Refuse to store API keys, passwords, tokens, private credentials, or ephemeral one-off task status.
2. **Distill before saving**: Rewrite the fact into one or two concise, self-contained sentences that remain clear out of context (include relevant names, paths, or constraints).
3. **Save via MCP**: Call `mem0_remember` with `{ text: "<distilled fact>" }`.
4. **Confirm**: Report what was stored (and any returned memory IDs or extraction note), or surface any backend error returned by `mem0_remember`.

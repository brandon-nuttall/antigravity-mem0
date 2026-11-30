---
name: pause
description: Pause automatic Mem0 recall and capture hooks on this machine while keeping existing memories intact and searchable.
argument-hint: "[optional reason]"
disable-model-invocation: true
---

# Pause Automatic Mem0 Hooks

Temporarily pause `PreInvocation` recall and `Stop` background capture without disabling the plugin or removing memories.

## Steps

1. Call the `mem0_pause` MCP tool (pass `{ reason: "<reason>" }` if the user gave one).
   - If the MCP tool is unavailable, run `node <plugin-dir>/bin/cli.mjs pause` (resolving `<plugin-dir>` from the parent directory of this skill's `skills/pause/SKILL.md`, e.g. `~/.gemini/config/plugins/antigravity-mem0` or `./.agents/plugins/antigravity-mem0`).
2. Confirm that automatic recall and capture are now paused.
3. Remind the user that existing memories remain intact and manually searchable via `/antigravity-mem0:search` (`mem0_search`), and that they can re-enable automatic hooks anytime with `/antigravity-mem0:resume` (`mem0_resume`).

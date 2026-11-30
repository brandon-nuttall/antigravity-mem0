---
name: resume
description: Resume automatic Mem0 recall and capture hooks after pausing with /antigravity-mem0:pause.
disable-model-invocation: true
---

# Resume Automatic Mem0 Hooks

Re-enable `PreInvocation` recall and `Stop` background capture.

## Steps

1. Call the `mem0_resume` MCP tool.
   - If the MCP tool is unavailable, run `node <plugin-dir>/bin/cli.mjs resume` (resolving `<plugin-dir>` from the parent directory of this skill's `skills/resume/SKILL.md`, e.g. `~/.gemini/config/plugins/antigravity-mem0` or `./.agents/plugins/antigravity-mem0`).
2. Confirm that automatic recall and capture are active again, and note that turns completed while paused are not retroactively captured.

---
name: pause
description: Pause automatic Mem0 recall and capture hooks on this machine while keeping existing memories intact and searchable.
argument-hint: "[optional reason]"
disable-model-invocation: true
---

# Pause Automatic Mem0 Hooks

Temporarily pause `PreInvocation` recall and `Stop` background capture without disabling the plugin or removing memories.

## Steps

1. Run the CLI pause command (include `--reason` if the user gave one):
   ```bash
   node "${PLUGIN_ROOT}/bin/cli.mjs" pause
   ```
2. Confirm that automatic recall and capture are now paused.
3. Remind the user that existing memories remain intact and manually searchable via `/antigravity-mem0:search` (`mem0_search`), and that they can re-enable automatic hooks anytime with `/antigravity-mem0:resume`.

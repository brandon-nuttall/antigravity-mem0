---
name: resume
description: Resume automatic Mem0 recall and capture hooks after pausing with /antigravity-mem0:pause.
disable-model-invocation: true
---

# Resume Automatic Mem0 Hooks

Re-enable `PreInvocation` recall and `Stop` background capture.

## Steps

1. Run the CLI resume command:
   ```bash
   node "${PLUGIN_ROOT}/bin/cli.mjs" resume
   ```
2. Confirm that automatic recall and capture are active again, and note that turns completed while paused are not retroactively captured.

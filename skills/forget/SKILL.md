---
name: forget
description: Search for and individually delete outdated or incorrect memories from shared Mem0 memory after confirming exact memory IDs.
argument-hint: "[topic or memory ID]"
disable-model-invocation: true
---

# Forget Specific Memories

Only single-memory deletion by exact ID is permitted. Never attempt bulk deletion or collection resets.

## Steps

1. **Locate candidate IDs**: Unless the user already provided an exact verified memory ID, call `mem0_search` with the topic to retrieve matching entries and their exact `id` values.
2. **Confirm with the user**: List each candidate memory's `id` and `memory` text clearly and ask the user to confirm which exact ID(s) to delete.
3. **Delete individually**: After explicit confirmation, call `mem0_delete` once per confirmed `id`.
4. **Report outcome**: Confirm each deleted `id` or report any error returned by `mem0_delete`.

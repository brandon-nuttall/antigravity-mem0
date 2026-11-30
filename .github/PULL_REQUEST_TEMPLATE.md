## Summary
Brief overview of the change.

## Checklist
- [ ] Preserves pinned `@qdrant/js-client-rest` (`1.18.0`) in `dependencies` and `overrides`
- [ ] Preserves Qdrant vector dimension guard, explicit `historyDbPath`, and `redirectConsoleToStderr()`
- [ ] No destructive collection/memory wipes (`reset`, `deleteCol`, `deleteAll`, unscoped delete)
- [ ] No secrets, local paths, or private config files included
- [ ] `npm run check` passes locally
- [ ] `agy plugin validate --strict --json .` reports zero findings

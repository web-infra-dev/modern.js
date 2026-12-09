---
'@modern-js/plugin-module-federation': patch
---

refactor(mf): deduplicate Node/Edge Service runtime, avoid per-frame snapshot cloning, fix Edge cold-start & dynamic remote updates, and streamline tests

- Extract platform-neutral `server/serviceShared.ts` (zero `node:*`, zero `service-edge` binding) to decouple `service.ts` from `edgeService.ts`, share manifest URL/expose metadata/stylesheet extraction (optional-chaining `assets?.css?.sync` for slim snapshots), and normalize root expose `'.'`.
- Replace per-frame `structuredClone` + `JSON.stringify` in `composeProducerServiceRenderResult` with a single root clone and lightweight `name@buildVersion` dependency signature check, emitting `{ type: 'client' }` only when loaded downstream dependencies actually change.
- Coalesce concurrent cold-start `getRuntime()` initialization in `createEdgeBridgeServiceIngressMiddleware`, sync updated dynamic discovery remote entries/versions via `registerRemotes(..., { force: true })` on both Node and Edge ingress, and share the `bridgeStreamPlugin` factory across Node and Worker entries.
- Extract shared test helpers under `tests/helpers/serviceTestUtils.ts`, replace TCP-spawning 400/403 ingress rejection tests with a zero-network `it.each` matrix, and add regression tests for Edge cold-start coalescing and dynamic remote entry upgrades.

---
'@modern-js/runtime': minor
'@modern-js/plugin-module-federation': minor
---

feat(mf): add progressive 3-stage application discovery, route skeletons, and slim SSR snapshot delivery

- Decouple lightweight route skeletons (`{ route, title?, meta? }`) from MF module addressing (`moduleName`, `expose`, `versionOrUrl`, `moduleInfo`), relax versioned snapshot validation for unmatched sibling routes, and switch to lazy per-route `addGlobalSnapshot` + `registerRemotes` activation.
- Implement default `'matched-then-idle'` 3-stage progressive discovery:
  1. Stage 1 (Initial): SSR `dehydrate()` emits only matched route `moduleInfo` (projected `sync`-only) plus lightweight sibling skeletons and `sid`.
  2. Stage 2 (Idle Completion): schedules a single `priority: 'low'` `sid`-bound completion request via `requestIdleCallback` (with `setTimeout` fallback) into the Store memory index without eagerly registering sibling remotes.
  3. Stage 3 (Instant Navigation & Fast-Lane Race): Router transitions immediately to a unified `<Suspense>` placeholder shell; `ensureRouteResolved(pathname)` hits memory synchronously, cancels & escalates queued idle completion to `priority: 'high'`, or races an in-flight low-priority completion against a concurrent `priority: 'high'` single-route request with full `sid` expiration protection.
- Support composable strategies (`strategy: 'matched-then-idle' | 'on-demand' | 'eager'`), configurable `snapshot: { assetsMode, includeShared }`, `idleTimeoutMs`, custom `ctx.phase` / `loadCompletion` / `loadRoute` resolver hooks, and imperative `useDiscovery().prefetch(pathname)`.

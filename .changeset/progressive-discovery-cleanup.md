---
'@modern-js/runtime': patch
'@modern-js/plugin-module-federation': patch
---

refactor(mf): modularize discovery store, fix nested child transaction lifecycle, deduplicate browser/node bindings, and streamline tests

- Decompose `mf/discovery/store.ts` into unidirectional submodules (`mountState`, `activation`, `expiration`, `serialization`) while preserving distinct commit/activation/race boundaries across initial, nested, Stage 2, and Stage 3 flows.
- Fix `discoverNestedChildrenIfNeeded` so grandchild failures never call `onDiscard` on an already-committed parent child transaction, and add missing `aborted`/`disposed` and `sid` drift validation.
- Reuse `@module-federation/sdk` types, `DeploymentSnapshotExpiredError`, `isSnapshotExpiredError`, `findModuleInfoKey`, and `toRouteSkeleton`, and update `@module-federation/*` dependencies and peer requirement to `0.0.0-feat-enhanced-runtime-unification-20261209033612`; deduplicate Browser/Node `createDynamicRouteComponent`, root/child Router bindings in `plugin.tsx`/`plugin.node.tsx`, and `remote` instance/id resolution; forward `discoveryStore` during SSR Bridge `hydrate`.
- Streamline discovery test suites with shared fixtures and add regression tests for nested grandchild failure, `completion`-phase `sid` drift, and CLI option forwarding.

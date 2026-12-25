---
'@modern-js/plugin-module-federation': patch
'@modern-js/runtime-utils': patch
'@modern-js/server-core': patch
---

feat(mf): support `moduleFederation.service` (`modern.config.ts`) and `mfService` / `mfService.provider.authorize` (`modern.server.ts`) with CORS-safe `cacheScope` / `varyHeaders` cache partitioning, single-pass `forwardHeaders`, and cold-start-safe Service App `@modern-js/runtime/cache` AsyncLocalStorage context

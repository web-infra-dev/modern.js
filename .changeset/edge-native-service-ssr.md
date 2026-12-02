---
'@modern-js/plugin-module-federation': minor
'@modern-js/runtime': minor
'@modern-js/render': minor
'@modern-js/plugin': minor
'@modern-js/runtime-utils': minor
---

feat(mf): add Edge-Native (`webworker`) Service App SSR support

- Route `webworker` / `web-worker` builds into Edge Service mode without overwriting native target/library, injecting `@module-federation/node/runtimePlugin`, or emitting `ssrRemoteEntry.js`, while keeping Node SSR mixed-mode compatibility intact.
- Enforce `isService: true` exposes at build time for Edge SSR producers and statically assemble `dist/worker/mf-service-provider.js` (with finalized manifest snapshot injection) to serve `/_modern/mf/service/*` NDJSON streams with zero `node:fs`/`vm`/`eval`.
- Add zero-`node:*` Edge service exports (`createStaticBridgeServiceProvider`, `createEdgeBridgeServiceIngressMiddleware`) under `@modern-js/plugin-module-federation/service` (`worker` condition), supporting `fetch` / `resolveFetch` (e.g. Cloudflare Service Bindings) and diagnosing non-Service remote loads on Edge.
- Wire `extendStreamSSR` (`processReadableStream`) into `createReadableStream.worker.ts` and add `react-dom/server.edge` support in `renderApplication` when `MODERN_SSR_ENV === 'edge'`.

---
'@modern-js/runtime': minor
'@modern-js/plugin-module-federation': minor
---

feat(mf): support native CSR Data Loader early prefetch via MF Core `ExposeEagerPlugin` and `EarlyRuntimePlugin`

- Add pure zero-React `@modern-js/runtime/data-loader` subpath (`defineDataLoader`, `SKIP_PREFETCH`, `prefetchRouteLoader`, `consumeRouteLoader`) and WeakMap Consume-Once hook in Modern.js router `clientLoader`.
- Enable standalone `page.data.client.ts` / `layout.data.client.ts` in pure CSR builds and auto-aggregate them into eager `<Expose>.data.client` modules for `?modern-mf-root` exposes.
- Auto-configure `earlyRuntime` for CSR hosts with `discovery` enabled (with single-flight handoff to `mfDiscoveryPlugin`), configurable via `discovery: { prefetch: false }` or top-level `earlyRuntime: false`.

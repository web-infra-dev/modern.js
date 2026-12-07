---
'@modern-js/plugin-module-federation': minor
'@modern-js/runtime': minor
'@modern-js/render': minor
'@modern-js/builder': minor
'@modern-js/app-tools': minor
'@modern-js/utils': minor
---

feat(mf): add first-class RSC Service App support (Node & Edge `webworker`)

- Unlock WinterTC / `workerd` support in `@modern-js/render/rsc` (`react-server-dom-rspack/server.edge` and `client.edge`, zero `node:*`), add `moduleLoading` / `identifierPrefix` / `signal` / `onError` overrides to `renderRsc`, preserve `useId()` tree parity in `renderSSRStream`, and harden `injectRSCPayload` / `injectCSS` against early stream cancellation.
- Enable pure Edge Worker RSC builds (`server: { rsc: true, ssr: false }, deploy: { worker: { ssr: true } }`) across `@modern-js/utils`, `@modern-js/app-tools`, `@modern-js/builder`, and `@modern-js/runtime` by binding `rsbuild-plugin-rsc` to `workerSSR` while preserving `output.target = 'web-worker'` and aliasing `react-server-dom-rspack` to `.edge`.
- Implement compile-time dual-sided RSC Service exposes in `@modern-js/plugin-module-federation` (`mf-rsc-entry-*.tsx` with `'use server-entry'`, `mf-rsc-server-*.ts` in `Layers.ssr`, and zero-server-code `mf-rsc-client-*.ts`), enforce MF shared boundaries (pair `react`/`react-dom` on client, exclude `react-server-dom-rspack` everywhere and `react`/`react-dom` on RSC server/worker), emit async chunk loading globals (`RscContainerRuntimePlugin`), and anchor both Node and Edge Worker container entries so Rspack populates React Client Manifests.
- Mark `@modern-js/runtime/mf` (`<ReactRemote />`) with `'use client'` and support serializable `id` prop so both RSC Server Component hosts and classic non-RSC hosts can render RSC and non-RSC Service Apps side-by-side.

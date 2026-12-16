---
'@modern-js/plugin-module-federation': minor
'@modern-js/runtime': minor
'@modern-js/render': minor
'@modern-js/builder': minor
'@modern-js/app-tools': minor
'@modern-js/plugin': minor
'@modern-js/runtime-utils': minor
'@modern-js/utils': minor
---

feat(mf): add Service App SSR across Node, Edge (`webworker`), and React Server Components

- Automatically publish and serve Service App endpoints (`isService: true`) with validated same-origin Host ingress, private request policies, optional response caching, and opt-in `direct` CORS mode for pure static CSR hosts.
- Add zero-`node:*` Edge-Native (`webworker`) Service App SSR providers and ingress middleware under `@modern-js/plugin-module-federation/service`.
- Support first-class RSC Service Apps across Node and Edge Worker runtimes, enabling RSC and classic hosts to render RSC and non-RSC Service Apps side-by-side via `<ReactRemote />`.

feat(mf): 新增跨 Node、Edge（`webworker`）与 React Server Components 的 Service App SSR 支持

- 自动发布并提供 Service App 服务端点（`isService: true`），内置同源 Host 校验代理、私有请求策略、可选渲染缓存，以及面向纯静态 CSR 宿主的 `direct` CORS 直连模式。
- 在 `@modern-js/plugin-module-federation/service` 下提供零 `node:*` 依赖的 Edge-Native（`webworker`）Service App SSR 生产者与入口中间件。
- 支持跨 Node 与 Edge Worker 运行时的原生 RSC Service App，允许 RSC 与传统宿主通过 `<ReactRemote />` 并行渲染 RSC 与非 RSC 远程服务应用。

---
'@modern-js/plugin-module-federation': minor
'@modern-js/runtime': minor
'@modern-js/server-core': minor
'@modern-js/prod-server': minor
'@modern-js/server': patch
'@modern-js/app-tools': patch
'@modern-js/plugin-data-loader': patch
'@modern-js/plugin': patch
'@modern-js/runtime-utils': patch
---

feat(mf): coordinate SSR hot updates, development HMR readiness, and server generation draining

- Add opt-in SSR application coordination in `@modern-js/server-core` and `@modern-js/prod-server` to drain active streams and loaders before publishing updated server resources, isolate per-generation HTML cache and request work, and enforce `wait` / `csr` / `reject` request policies during updates.
- Expose `shouldUpdateRemote` and `updateRemotes` (including `defer: 'after-response'`, explicit `manifest` / `moduleInfo` separation, and whole-snapshot diffing) via `@modern-js/runtime/mf/update`, supporting in-place `snapshot` updates for unloaded remotes and whole-application generational `application` rebuilds while disposing detached Node providers.
- Coordinate development manifest readiness before admitting SSR requests, support independent Service App deployment switching and nested SSR dependency snapshots, and add structured `DEBUG=modern-js:mf-ssr` observability.

feat(mf): 协同 SSR 热更新、开发态 HMR 就绪校验与服务端代际排空

- 在 `@modern-js/server-core` 与 `@modern-js/prod-server` 中支持可选的 SSR 应用更新协调，在排空活跃流与 loader 后发布新代服务端资源，按代隔离 HTML 缓存与请求级工作，并支持更新期间的 `wait` / `csr` / `reject` 请求策略。
- 通过 `@modern-js/runtime/mf/update` 暴露 `shouldUpdateRemote` 与 `updateRemotes`（支持 `defer: 'after-response'`、`manifest` / `moduleInfo` 区分与全量快照差量对比），支持未加载远端的原地 `snapshot` 快照更新与整应用代际 `application` 重建并释放失效 Node 生产者实例。
- 在开发态接收 SSR 请求前校验远端 manifest 就绪状态，支持 Service App 独立部署切换与嵌套 SSR 依赖快照更新，并提供 `DEBUG=modern-js:mf-ssr` 结构化调试日志。

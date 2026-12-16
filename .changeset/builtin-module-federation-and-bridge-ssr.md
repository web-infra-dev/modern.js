---
'@modern-js/app-tools': minor
'@modern-js/plugin-module-federation': minor
'@modern-js/runtime': minor
'@modern-js/plugin': minor
'@modern-js/plugin-i18n': patch
---

feat(mf): integrate built-in Module Federation with route-scoped Bridge streaming SSR and unified consumer APIs

- Automatically detect `module-federation.config.ts` and expose built-in `moduleFederation` configuration (`moduleFederation: false` opts back into legacy plugin mode).
- Expose unified function-input React consumers (`createReactRemote`, `ReactRemote`, `createModernReactRemote`, `useRemoteBasename`) and Bridge application producers (`createBridgeComponent`, `createModernBridgeComponent`) from `@modern-js/runtime/mf` with full TypeScript prop inference.
- Support route-scoped Modern application exports via `createRoot({ route })`, streaming Bridge SSR with progressive hydration, per-instance runtime plugin lifecycle, isolated i18n/prefetch contexts, and synchronized Browser, Hash, and explicit Memory Router navigation.

feat(mf): 内置集成 Module Federation，支持按路由选区的 Bridge 流式 SSR 与统一消费端 API

- 自动识别 `module-federation.config.ts` 并提供内置 `moduleFederation` 配置（设置 `moduleFederation: false` 可保留旧版插件接入方式）。
- 在 `@modern-js/runtime/mf` 中提供统一函数输入的 React 消费端（`createReactRemote`、`ReactRemote`、`createModernReactRemote`、`useRemoteBasename`）与 Bridge 应用导出（`createBridgeComponent`、`createModernBridgeComponent`），完整保留组件 Props 类型推导。
- 支持通过 `createRoot({ route })` 导出按路由裁剪的 Modern 子应用，接入流式 Bridge SSR 与渐进式水合、实例级运行时插件生命周期、独立 i18n 与路由预取隔离，以及 Browser、Hash 与显式 Memory Router 导航同步。

---
'@modern-js/app-tools': minor
'@modern-js/plugin-module-federation': minor
'@modern-js/runtime': minor
'@modern-js/plugin': minor
'@modern-js/plugin-i18n': patch
---

feat(mf): integrate built-in Module Federation with route-scoped Bridge streaming SSR and unified consumer APIs

- Automatically detect `module-federation.config.ts` and expose built-in `moduleFederation` configuration (`moduleFederation: false` opts back into legacy plugin mode, and `autoShared` defaults to `false`).
- Expose `createReactRemote` from `@modern-js/runtime/mf` with automatic Modern.js instance, routing, and SSR integration plus an `autoInject: false` escape hatch to native `@module-federation/bridge-react`, alongside dedicated `@modern-js/runtime/mf/discovery` and `@modern-js/runtime/mf/provider` subpaths with full TypeScript prop inference.
- Support route-scoped Modern application exports via `createRoot({ route })`, streaming Bridge SSR with progressive hydration, per-instance runtime plugin lifecycle, isolated i18n/prefetch contexts, and synchronized Browser, Hash, and explicit Memory Router navigation.

feat(mf): 内置集成 Module Federation，支持按路由选区的 Bridge 流式 SSR 与统一消费端 API

- 自动识别 `module-federation.config.ts` 并提供内置 `moduleFederation` 配置（设置 `moduleFederation: false` 可保留旧版插件接入方式，`autoShared` 默认为 `false`）。
- 在 `@modern-js/runtime/mf` 中提供统一的 `createReactRemote` 消费端入口（默认自动注入 Modern.js 实例、路由与 SSR 上下文，支持通过 `autoInject: false` 退回原生 `@module-federation/bridge-react`），并通过 `@modern-js/runtime/mf/discovery` 与 `@modern-js/runtime/mf/provider` 子路径提供发现与生产者能力，完整保留组件 Props 类型推导。
- 支持通过 `createRoot({ route })` 导出按路由裁剪的 Modern 子应用，接入流式 Bridge SSR 与渐进式水合、实例级运行时插件生命周期、独立 i18n 与路由预取隔离，以及 Browser、Hash 与显式 Memory Router 导航同步。

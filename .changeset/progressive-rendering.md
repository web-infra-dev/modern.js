---
'@modern-js/app-tools': minor
'@modern-js/runtime': minor
---

feat!: unify staged rendering under `performance.stagedRendering` and flat `@modern-js/runtime/stage` exports (RFC V6)

- Breaking Change: replace experimental `performance.resourceStages` and top-level `performance.eventReplay` with `performance.stagedRendering` (`true` or 7-field config object).
- Breaking Change: replace `@modern-js/runtime/resources` and `@modern-js/runtime/progressive` with flat, tree-shakeable named exports from `@modern-js/runtime/stage` (`stagedComponent`, `stagedImport`, `StageBoundary`, `activateStage`, `useEarlyAction`, `NoSSR`).
- Add independent SWC dual-target `stagedComponent()` transform supporting named/aliased/namespace imports across Modern.js, EdenX, and PIA.
- Add built-in zero-FOUC selective CSS (exclude `ssr: false` CSS while preserving all SSR-rendered CSS), route-scoped static leak checks, compile-time contract validation with `Did you mean` hints, strict `critical` budget protection, and automatic ModuleGraph-driven `eventReplay: 'auto'`.

feat!: 统一分阶段渲染为 `performance.stagedRendering` 配置与 `@modern-js/runtime/stage` 扁平具名导出（RFC V6）

- Breaking Change：移除旧实验性 `performance.resourceStages`、顶层 `performance.eventReplay` 与 `@modern-js/runtime/resources`、`@modern-js/runtime/progressive` 入口，统一收敛至 `performance.stagedRendering` 与 `@modern-js/runtime/stage`（`stagedComponent`、`stagedImport`、`StageBoundary`、`activateStage`、`useEarlyAction`、`NoSSR`）。
- 新增独立 SWC 双端宏转换、内置零 FOUC 精准 CSS、路由级静态依赖泄露检测、编译期契约校验（含 `Did you mean` 纠错提示）、显式 `critical` 不静默降级保护，以及基于 Rspack 模块图的 `eventReplay: 'auto'` 按入口自动注入。

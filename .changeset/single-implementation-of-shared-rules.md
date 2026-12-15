---
'@modern-js/utils': patch
'@modern-js/app-tools': patch
'@modern-js/runtime': patch
'@modern-js/plugin-ssg': patch
---

refactor: keep a single implementation of two rules that were written more than once. String SSR and stream SSR now share one `serializeErrors`, and app-tools and the runtime CLI share the new `isStreamSSRConfig` helper from `@modern-js/utils`. Also remove two unreferenced copies of `formatPath` and `replaceWithAlias`

refactor: 合并写了多份的两条规则。String SSR 与 Stream SSR 共用同一个 `serializeErrors`；app-tools 与 runtime 的 CLI 共用 `@modern-js/utils` 新增的 `isStreamSSRConfig`。同时删除没有任何引用的 `formatPath` 和 `replaceWithAlias` 副本

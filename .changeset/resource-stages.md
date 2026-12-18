---
'@modern-js/runtime': minor
'@modern-js/app-tools': minor
'@modern-js/utils': minor
---

feat: add experimental staged resource loading: declare the stage of an `import()` with `stagedImport` from `@modern-js/runtime/resources`, enabled and configured by `performance.resourceStages`.

feat：新增实验性的按阶段加载，用 `@modern-js/runtime/resources` 的 `stagedImport` 声明 `import()` 在哪个阶段下载，通过 `performance.resourceStages` 开启和配置。

---
'@modern-js/plugin-data-loader': patch
'@modern-js/runtime-utils': patch
---

perf(plugin-data-loader): avoid importing lodash in the data loader runtime, so the server compilation no longer builds all of `lodash-es`. The runtime now uses the `isPlainObject` check exported from `@modern-js/runtime-utils/browser`

perf(plugin-data-loader): data loader 运行时不再引用 lodash，server 编译不再构建整个 `lodash-es`。运行时改用 `@modern-js/runtime-utils/browser` 导出的 `isPlainObject` 判断

---
'@modern-js/plugin-data-loader': patch
---

perf(plugin-data-loader): avoid importing lodash in the data loader runtime, so the server compilation no longer builds all of `lodash-es`

perf(plugin-data-loader): data loader 运行时不再引用 lodash，server 编译不再构建整个 `lodash-es`

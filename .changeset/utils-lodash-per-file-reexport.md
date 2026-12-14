---
'@modern-js/utils': patch
---

perf(utils): re-export each lodash function from its own file in the ESM entry of `@modern-js/utils/lodash`, so a bundler builds only the imported functions instead of all of `lodash-es`

perf(utils): `@modern-js/utils/lodash` 的 ESM 入口改为逐个文件重导出 lodash 函数，打包工具只需构建被引用的函数，不再构建整个 `lodash-es`

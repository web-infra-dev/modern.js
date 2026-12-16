---
'@modern-js/server': patch
---

perf(server): compile the ignore globs of the dev server's dependency tree once, instead of for every cached module on each server-side file change

perf(server): 开发服务器的依赖树只编译一次 ignore glob，不再在每次 server 端文件变更时对每个已缓存模块重新编译

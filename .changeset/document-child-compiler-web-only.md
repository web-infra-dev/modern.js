---
'@modern-js/runtime': patch
---

perf(runtime): run the Document child compiler only for the web target, because HTML is not generated in the other compilations

perf(runtime): Document 的子编译器只在 web 环境运行，其他环境的编译不生成 HTML

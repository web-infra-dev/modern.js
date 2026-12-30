---
'@modern-js/app-tools': patch
---

fix(app-tools): explain parallel build decisions and reject Rspack compiler dependencies across processes

fix(app-tools): 输出并行构建的进程分配或跳过原因，阻止跨进程的 Rspack 编译器依赖被忽略

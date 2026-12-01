---
'@modern-js/plugin-parallel-build': minor
'@modern-js/server-utils': patch
---

feat: add `@modern-js/plugin-parallel-build`, which builds the client and server environments of an SSR app in two processes; the server compile now writes its generated tsconfig per output directory, so two compiles of the same app can run at the same time

feat: 新增 `@modern-js/plugin-parallel-build`，SSR 应用的 client 与 server 两个构建环境在两个进程中并行构建；服务端编译生成的临时 tsconfig 改为按输出目录命名，同一应用的两次编译可以同时进行

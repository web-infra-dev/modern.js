---
'@modern-js/app-tools': minor
'@modern-js/server-utils': patch
---

feat: add the experimental `performance.parallelBuild` option, which compiles the `server` build environment (present when SSR or SSG is enabled) in a worker process while the client environment is compiled in the main process; the server compile now writes its generated tsconfig per output directory, so two compiles of the same app can run at the same time

feat: 新增实验性配置 `performance.parallelBuild`，构建中的 `server` 环境（开启 SSR 或 SSG 时存在）在 worker 进程中编译，client 环境留在主进程；服务端编译生成的临时 tsconfig 改为按输出目录命名，同一应用的两次编译可以同时进行

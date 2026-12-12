---
'@modern-js/app-tools': minor
---

feat: add the experimental `performance.parallelBuild` option, which compiles the `server` build environment (present when SSR or SSG is enabled) in a worker process while the client environment is compiled in the main process

feat: 新增实验性配置 `performance.parallelBuild`，构建中的 `server` 环境（开启 SSR 或 SSG 时存在）在 worker 进程中编译，client 环境留在主进程

---
'@modern-js/app-tools': patch
---

fix(app-tools): with `performance.parallelBuild`, the worker process now waits for its stdout and stderr to be written before it exits, so the end of the server build log (the file size table, warnings) is no longer cut off.

fix(app-tools): 开启 `performance.parallelBuild` 时，worker 进程在退出前等待 stdout 与 stderr 写完，server 构建日志的末尾（产物体积表、警告）不再被截断。

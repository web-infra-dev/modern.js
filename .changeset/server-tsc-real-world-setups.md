---
'@modern-js/server-utils': patch
'@modern-js/utils': patch
'@modern-js/app-tools': patch
---

fix(server-utils): keep the server compile and dev loading working for parallel builds, inherited paths and ts-node settings as before 3.14

fix(server-utils): 并行构建、继承的 paths 与 ts-node 配置等场景下，服务端编译与 dev 加载恢复 3.14 之前的行为

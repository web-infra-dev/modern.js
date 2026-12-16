---
'@modern-js/utils': patch
'@modern-js/app-tools': patch
'@modern-js/runtime': patch
---

refactor: move `getServerCombinedModuleFile` to `@modern-js/utils`, so the runtime CLI that writes the combined server loader module and app-tools that adds it to the server build resolve the path with the same function

refactor: 将 `getServerCombinedModuleFile` 移到 `@modern-js/utils`，写入合并后的 server loader 模块的 runtime CLI 与把它加入服务端构建的 app-tools 使用同一个函数计算路径

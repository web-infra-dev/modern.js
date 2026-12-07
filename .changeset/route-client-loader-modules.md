---
'@modern-js/runtime': patch
'@modern-js/plugin-data-loader': patch
---

fix(router): attach page and splat route files independent of scan order and compile client loaders with their own file extension

fix(router): 消除目录扫描顺序对页面和通配路由约定文件的影响，并按客户端 loader 自身的扩展名编译

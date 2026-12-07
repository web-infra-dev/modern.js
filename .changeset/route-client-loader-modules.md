---
'@modern-js/runtime': patch
'@modern-js/plugin-data-loader': patch
---

fix(router): attach page and splat route files independent of scan order and compile client loaders with their own file extension. The client build now fails if it cannot resolve the client loader specified by a route.

fix(router): 消除目录扫描顺序对页面和通配路由约定文件的影响，并按客户端 loader 自身的扩展名编译。如果路由指定的客户端 loader 无法解析，客户端构建会报错并终止。

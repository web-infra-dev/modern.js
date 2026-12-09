---
'@modern-js/runtime': patch
'@modern-js/plugin-data-loader': patch
---

fix(router): attach page and splat route files independent of scan order and compile client loaders with their own file extension. Client loaders that were previously ignored because their extension differed from the server loader will now execute on the client. The client build now fails if it cannot resolve the client loader specified by a route, and warns when a route defines `clientData` without a matching `.data.*` or `.loader.*` file.

fix(router): 消除目录扫描顺序对页面和通配路由约定文件的影响，并按客户端 loader 自身的扩展名编译。此前因扩展名与服务端 loader 不一致而未生效的客户端 loader，升级后会正常执行。如果路由指定的客户端 loader 无法解析，客户端构建会报错并终止；如果路由仅定义了客户端 loader 而缺少对应的 `.data.*` 或 `.loader.*` 文件，构建时会输出警告。

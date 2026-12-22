---
'@modern-js/server-utils': patch
'@modern-js/app-tools': patch
---

fix(server-utils, app-tools): always emit the server config and server cache. The server build now adds `server/<meta>.server.ts|js` and `server/cache.ts|js` to the `tsc` program even when the project tsconfig `include`/`files` leaves them out or it only type-checks (`noEmit`/`emitDeclarationOnly`). JavaScript entries are compiled with `allowJs` enabled, and the build fails with the expected and source paths when a required entry has no emitted JavaScript after a successful compile.

fix(server-utils, app-tools)：服务端构建始终产出服务端配置和缓存文件。即使项目 tsconfig 的 `include`/`files` 没有包含 `server/<meta>.server.ts|js`、`server/cache.ts|js`，或配置只做类型检查（`noEmit`/`emitDeclarationOnly`），这些入口也会加入 `tsc` 编译程序并产出。JavaScript 入口会在开启 `allowJs` 后编译；成功编译后必需入口仍没有 JS 产物时，构建失败并给出期望产物与源文件路径。

---
'@modern-js/server-core': patch
'@modern-js/runtime-utils': patch
---

refactor: the server uses `parseQuery` and `getPathname` from `@modern-js/runtime-utils/universal/request` instead of its own copies, and that export now has a CommonJS entry for Node.js. Also remove the unreferenced `getHost` and `parseCookie` copies from the server

refactor: server 改用 `@modern-js/runtime-utils/universal/request` 的 `parseQuery` 和 `getPathname`，不再保留自己的副本，该导出同时为 Node.js 补充了 CommonJS 入口。同时删除 server 中没有任何引用的 `getHost` 和 `parseCookie` 副本

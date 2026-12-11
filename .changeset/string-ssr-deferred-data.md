---
'@modern-js/runtime': minor
'@modern-js/server-core': patch
---

feat: add `server.ssr.deferredDataTimeout` so string SSR waits that long for deferred loader data and the browser loads the late values per `<Await>` region; off unless set, and such pages skip the SSR cache

feat: 新增 `server.ssr.deferredDataTimeout`，字符串 SSR 在该时间内等待 loader 中的 deferred 数据，超时的数据由浏览器按 `<Await>` 区块补取；不配置时不生效，有补取数据的页面不写入 SSR 缓存

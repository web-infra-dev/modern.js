---
'@modern-js/server-core': patch
---

perf(server-core): render each SSR cache key once for concurrent requests, so stale pages revalidate in one background render and GET requests that miss share the render in flight

perf(server-core): 并发请求同一 SSR 缓存 key 时只渲染一次，stale 页面只在后台重新渲染一次，未命中的 GET 请求共享正在进行的渲染

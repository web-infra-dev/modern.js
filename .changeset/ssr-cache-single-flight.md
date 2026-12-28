---
'@modern-js/server-core': patch
'@modern-js/types': patch
---

perf(server-core): render each SSR cache key once for concurrent requests, so stale pages revalidate in one background render and GET requests that miss share the render in flight

feat(server-core): add per-route `singleFlight` cache options to disable miss/expired render sharing or shorten its wait timeout without disabling stale background revalidation deduplication

perf(server-core): 并发请求同一 SSR 缓存 key 时只渲染一次，stale 页面只在后台重新渲染一次，未命中的 GET 请求共享正在进行的渲染

feat(server-core): SSR 缓存支持按路由配置 `singleFlight`，可关闭 miss/expired 渲染合并或缩短等待时间，stale 后台刷新仍保持去重

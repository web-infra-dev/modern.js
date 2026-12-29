---
'@modern-js/server-core': patch
'@modern-js/types': patch
---

feat(server-core): add opt-in per-route `singleFlight` cache options for sharing miss/expired renders with a configurable wait timeout. Foreground requests render independently by default to preserve Streaming SSR first-byte latency, while stale background revalidation is always deduplicated

feat(server-core): SSR 缓存支持按路由显式开启 `singleFlight` 并配置等待时间。miss/expired 前台请求默认独立渲染以保障 Streaming SSR 首字节速度，stale 后台刷新始终保持去重

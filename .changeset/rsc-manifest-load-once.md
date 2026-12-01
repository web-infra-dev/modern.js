---
'@modern-js/server-core': patch
---

perf(server-core): load RSC manifests once on prepare in production instead of on every request

perf(server-core): 生产环境在 prepare 阶段一次性加载 RSC manifest，不再在每个请求中重复加载

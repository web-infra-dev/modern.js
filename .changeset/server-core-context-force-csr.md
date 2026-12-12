---
'@modern-js/server-core': patch
---

fix(server-core): let `c.set('forceCSR', ...)` from server middlewares fall back to CSR without requiring `server.ssr.forceCSR`

fix(server-core): 服务端中间件调用 `c.set('forceCSR', ...)` 时无需开启 `server.ssr.forceCSR` 即可降级到 CSR

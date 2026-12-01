---
'@modern-js/runtime': patch
---

perf(runtime): reuse the SSR route objects and static handler across requests and inject route CSS from the rendered matches

perf(runtime): SSR 在请求间复用路由对象和 static handler，并根据已渲染的匹配结果注入路由 CSS

---
'@modern-js/server-core': patch
---

perf(server-core): pass rendered bytes through the SSR cache without decoding and re-encoding them, and keep pages in the default memory cache as bytes so cache hits skip JSON parsing and HTML encoding

perf(server-core): SSR 缓存直接透传渲染产物的字节，不再解码再编码，默认内存缓存以字节形式保存页面，命中时无需解析 JSON 和编码 HTML

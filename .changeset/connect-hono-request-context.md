---
'@modern-js/server-core': patch
---

fix(server): preserve the request context when Connect middleware resumes a request after compilation

fix(server): 修复 Connect 中间件在编译完成后继续处理请求时丢失请求上下文的问题

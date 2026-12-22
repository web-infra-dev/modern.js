---
'@modern-js/runtime': patch
---

fix(runtime): log 404 responses thrown by SSR loaders at debug level and keep reporting other loader errors

fix(runtime): 将 SSR loader 主动抛出的 404 响应记录为调试日志，其他 loader 错误仍按错误级别记录

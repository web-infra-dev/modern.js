---
'@modern-js/runtime': patch
---

fix(runtime): respect explicit false values in server.ssrByEntries during code generation and request handling

fix(runtime): 修复生成入口代码和处理请求时忽略 server.ssrByEntries 中显式 false 配置的问题

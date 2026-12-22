---
'@modern-js/runtime': patch
---

fix(runtime): render the same hydration fallback on the server and client when a route loader returns undefined in non-RSC string or streaming SSR

fix(runtime): 修复非 RSC 的字符串和流式 SSR 中路由 loader 返回 undefined 时服务端首屏与浏览器水合不一致的问题

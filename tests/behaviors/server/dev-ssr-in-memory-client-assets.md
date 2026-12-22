# 开发 SSR 只写服务端产物时仍交付首屏和客户端资源

- 适用形态：开发服务，`dev.writeToDisk: false` 且 `environments.server.dev.writeToDisk: true`。覆盖流式和字符串 SSR。

## 必须做到的

两种渲染方式的首个 HTTP 响应都交付当前页面的服务端正文和对应的客户端资源链接，链接指向的资源可以从开发服务获取。

## 绝不能出现的

不能返回只有客户端渲染外壳的成功响应，也不能通过重新写入客户端清单、HTML 或 JavaScript 来让 SSR 工作。

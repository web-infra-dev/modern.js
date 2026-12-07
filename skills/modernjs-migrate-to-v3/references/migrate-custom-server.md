# 自定义 Web Server：恢复原有行为

`server/modern.server.*` 里的空 `defineServerConfig({})` 不会运行注释中的旧代码。按项目原本使用的 API 选一路，不要把两套互斥的旧写法叠加：

- **`unstableMiddleware`**：在 `defineServerConfig` 的 `middlewares` 中按原顺序注册 `{ name, handler }`。需要继续渲染时 `await next()`，有意直接响应时不要继续链路。
- **`afterRender`**：改为 `renderMiddlewares`。先 `await next()` 取得渲染响应，再按原意改写 HTML，保留状态码和必要响应头。

handler 使用 Hono Context。读 Cookie 用 `getCookie(c, key)`，路径用 `c.req.path`，Host、查询和请求头分别用 `c.req.header('Host')`、`c.req.query()`、`c.req.header()`。写响应用 `c.status(code)`、`c.res.headers.set(name, value)` 和 `c.text()` / `c.json()`。用原请求核对响应，不能只看 build 通过。完整示例见[自定义 Server 变更](https://modernjs.dev/zh/guides/upgrade/web-server)。

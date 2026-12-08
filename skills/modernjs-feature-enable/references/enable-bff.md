# BFF 人工接入

未使用 `src/routes/` 或已有业务页面时，把报告中的调用放到需要它的页面，保留原有路由。前端从 `@api/<模块>` 导入的处理函数会被编译为 HTTP 请求。先核对处理函数的参数和返回值，再接入 UI。

[函数式调用](https://modernjs.dev/guides/advanced-features/bff/function.html) · [自定义 API 前缀](https://modernjs.dev/configure/app/bff/prefix.html)

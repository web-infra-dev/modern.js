# Bun 运行开发、构建和生产 SSR，并显式启用独立入口的 AOT

- 适用形态：Linux 上的 Bun 1.5.0，启用字符串 SSR 的应用，以及 `modern deploy` 生成的 Node 自托管部署包

## 必须做到的

开发服务在客户端禁用 JavaScript 时仍交付路由内容和 loader 数据。生产构建及 `modern serve` 保持同样的服务端渲染结果。只把部署包搬到项目外，也能用 `bun --aot --aot-allow-code-from-disk .output/index.js` 启动，动态加载路由及 loader，并在客户端站内导航时取得数据而非页面 HTML。

AOT 只在开发者显式使用上述 Bun 参数启动独立 SSR 入口时生效，不改变普通 Node 或 Bun 启动方式，也不要求包含构建期依赖的 `modern serve` CLI 进入 AOT。

## 绝不能出现的

开发或生产响应退化为没有路由内容、loader 数据的空壳，动态路由或 loader 模块加载失败，站内导航的数据请求收到页面 HTML，或者现有 Node 路径被迫依赖 Bun 或默认开启 AOT。

# 按项目选择接入方式

- **styled-components**：若已有组件库依赖，核对其 peer 约束后选择版本。[官方插件](https://modernjs.dev/plugin/official/cli-plugins/plugin-styled-components.html)。
- **Tailwind CSS**：骨架面向 v3。若项目已选 v4，按[对应主版本的 Rsbuild 接入方式](https://modernjs.dev/guides/basic-features/css/tailwindcss.html)处理，不要混用两套 PostCSS 配置。
- **Web Server**：决定哪些请求应直接响应、哪些应 `await next()`，再补业务逻辑。[自定义 Web Server](https://modernjs.dev/guides/advanced-features/web-server.html)。
- **微前端**：先明确主机、远端、路由归属与独立部署边界。采用 Module Federation 时，对照 [host 和 remote 示例](https://github.com/web-infra-dev/modern.js/tree/main/examples/module-federation/app-export) 配置暴露的模块与消费端。

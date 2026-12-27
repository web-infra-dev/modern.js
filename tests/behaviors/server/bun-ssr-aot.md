# Bun 开发、构建、生产 SSR，以及 CLI 和独立入口的 AOT 启动冒烟

- 适用形态：验证基线为 Linux x64 上的 Bun 1.5.0，启用字符串 SSR 的应用，以及 `modern deploy` 生成的 Node 自托管部署包。其他平台及渲染或部署组合按 best-effort 支持

## 必须做到的

开发服务在客户端禁用 JavaScript 时仍交付路由内容和 loader 数据。生产构建及普通 `modern serve` 保持同样的服务端渲染结果。CLI 通过 `bun --aot --aot-allow-code-from-disk` 启动 `modern serve` 时也不得再出现 Rsdoctor HTML import 导致的 TS100050，并能返回相同 SSR 和 loader 数据。

只把部署包搬到项目外，也能用 `bun --aot --aot-allow-code-from-disk .output/index.js` 启动，动态加载路由及 loader，并在客户端站内导航时取得数据而非页面 HTML。独立产物仅使用 `--aot` 时应出现 TS100064，加入 allow-disk 后完整请求及导航过程中不得出现该诊断。

这些信号只验证 AOT 分析及启动参数路径。该契约仅覆盖 CLI serve 与独立产物的 AOT 启动冒烟，不断言完整 AOT 代码生成、编译代码执行、dev/build 的 AOT 适用性或性能收益。

## 绝不能出现的

开发或生产响应退化为没有路由内容、loader 数据的空壳，动态路由或 loader 模块加载失败，站内导航的数据请求收到页面 HTML，CLI 出现 TS100050，allow-disk 路径出现 TS100064，或者现有 Node 路径被迫依赖 Bun 或默认开启 AOT。

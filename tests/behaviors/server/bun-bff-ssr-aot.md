# Bun BFF API 与 SSR 数据及 AOT 入口启动冒烟

- 适用形态：验证基线为 Linux x64 上的 Bun 1.5.0，启用 BFF 和 SSR 的现有 deploy fixture，以及 `modern deploy` 生成的 Node 自托管部署包。其他平台及部署组合按 best-effort 支持

## 必须做到的

普通 Bun 生产服务、CLI AOT 生产服务和独立产物 AOT 服务调用 `/api/context` 时都返回包含 `message: Hello Modern.js` 的业务 JSON 和自定义响应头 `x-id: 1`。请求 `/one?name=...` 时，SSR HTML 必须包含本次查询参数对应的 loader 数据。

CLI AOT 路径不得出现 TS100050。独立产物仅使用 `--aot` 时应出现 TS100064，加入 `--aot-allow-code-from-disk` 后 API 和 SSR 请求过程中不得出现该诊断。这些信号只验证 AOT 分析及启动参数路径，不断言完整 AOT 代码生成、编译代码执行或性能收益。

## 绝不能出现的

API 返回 HTML、缺少业务 JSON 或自定义响应头，SSR 页面缺少当前请求的 loader 数据，CLI 仍因 Rsdoctor HTML import 出现 TS100050，或者独立产物 allow-disk 启动后出现 TS100064。

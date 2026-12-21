# Bun 流式 SSR 与 AOT 入口启动冒烟

- 适用形态：验证基线为 Linux x64 上的 Bun 1.5.0，现有流式 SSR fixture，以及 `modern deploy` 生成的 Node 自托管部署包。其他平台及部署组合按 best-effort 支持

## 必须做到的

Bun 开发服务、CLI AOT 生产服务和独立产物 AOT 服务返回的响应流都先交付 `loading user data` fallback，再交付延迟 loader 提供的 `user1` 和 18 岁数据，并保留自定义响应头 `x-custom-key: 123`。

CLI AOT 路径不得出现 TS100050。独立产物仅使用 `--aot` 时应出现 TS100064，加入 `--aot-allow-code-from-disk` 后完整流式响应过程中不得出现该诊断。这些信号只验证 AOT 分析及启动参数路径，不断言完整 AOT 代码生成、编译代码执行或性能收益。

## 绝不能出现的

把完整 HTML 一次性返回却缺少流式 fallback 与最终数据的先后顺序，丢失延迟 loader 数据或自定义响应头，CLI 仍因 Rsdoctor HTML import 出现 TS100050，或者独立产物 allow-disk 启动后出现 TS100064。

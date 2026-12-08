# 配置兼容：只处理未解决的项

- **`applyBaseConfig`** 是仓库 integration 测试的包装，不是标准用户配置。先查清 helper 注入的基础配置，再展开为 `defineConfig` 并合并，不要仅替换函数名。报告中的“结构迁移未完成”不能算作成功。
- **SSR**：v3 默认 `stream`，React 17 需显式设 `server.ssr.mode: 'string'`。React 18+ 不必为了升级强制退回字符串渲染，用到 Data Loader / Suspense 时验证实际页面。
- **webpack**：字段已改名不代表自定义插件兼容 Rspack，逐项确认实现或替代方案。对遗留的 `html.appIcon` 字符串，v3 形式为 `{ icons: [{ src, size: 180 }] }`。
- **Tailwind v2/v3**：把原来放在 `modern.config.*` 的 Tailwind 配置合并进 `tailwind.config.{ts,js}`。CSS 中的 `@import 'tailwindcss/*.css'` 改为 `@tailwind base`、`@tailwind components`、`@tailwind utilities` 三条指令。已有 PostCSS 配置时核对插件，不要覆盖。
- **路由**：迁移 `pages` 后核对动态路径和残留引用。约定式路由默认 React Router v7，需要 v5/v6 的应用走自控式路由。

更多字段对照见[配置变更](https://modernjs.dev/zh/guides/upgrade/config)。

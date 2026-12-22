# 通过独立 PostCSS 配置接入 Tailwind CSS v4 后显示项目主题色

- 适用形态：Modern.js 开发服务、客户端渲染。ESM 项目配置了 TypeScript `paths`，仅在 `postcss.config.mjs` 中注册 Tailwind CSS v4，通过样式表的 `@config` 引用项目主题。

## 必须做到的

无需额外配置 `tools.postcss`，页面上主色和副色对应的色块就应可见，并分别显示各自标签所指的项目主题色。

## 绝不能出现的

独立配置被忽略，页面能打开却缺少任一主题色，或两个色块同色、标签与颜色颠倒。

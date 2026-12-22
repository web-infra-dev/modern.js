# 通过 tools.postcss 接入 Tailwind CSS v4 后显示项目主题色

- 适用形态：Modern.js 开发服务、客户端渲染。ESM 项目配置了 TypeScript `paths`，仅通过 `tools.postcss` 的 `addPlugins` 注册 Tailwind CSS v4，通过样式表的 `@config` 引用项目主题。

## 必须做到的

没有独立 PostCSS 配置文件时，页面上主色和副色对应的色块仍应可见，并分别显示各自标签所指的项目主题色。

## 绝不能出现的

`tools.postcss` 注册的插件未生效，页面能打开却缺少任一主题色，或两个色块同色、标签与颜色颠倒。

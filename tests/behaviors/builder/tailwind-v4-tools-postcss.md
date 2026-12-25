# Modern.js 通过 tools.postcss 将 Tailwind v4 插件应用到页面样式

- 适用形态：开发服务、CSR。Tailwind v4 ESM 应用配置了 `tsconfig.paths`，没有独立 PostCSS 配置文件。

## 必须做到的

通过 `tools.postcss` 回调的 `addPlugins` 注册 Tailwind 插件后，页面上的色块显示项目配置的主题色。同一份样式表中的普通手写样式也应生效。

## 绝不能出现的

应用仍能打开、普通样式仍然生效，但色块没有显示配置的主题色。不得用独立 PostCSS 配置或手写主题色掩盖回调接入失效，也不得把整份样式表失效当成插件未接入。

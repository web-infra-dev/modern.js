# 通过 PostCSS 配置接入 Tailwind CSS v3 后显示项目主题色

- 适用形态：Modern.js 开发服务、客户端渲染。应用通过 `postcss.config.cjs` 注册 Tailwind CSS v3，通过 `tailwind.config.js` 扩展主题。

## 必须做到的

页面上使用主色和副色的两个色块应可见，各自的背景色应与其标签所指的项目主题色一致。

## 绝不能出现的

宏组件带有样式但普通主题色块缺色、两块同色，或标签与颜色的对应关系颠倒。

# 字符串 SSR 在初始响应中交付 styled-components 样式

- 适用形态：启用 styled-components 插件的开发服务，`server.ssr.mode: 'string'`。

## 必须做到的

浏览器禁用 JavaScript 时，直接访问页面即可看到服务端渲染的组件内容，并看到组件声明的样式生效。

## 绝不能出现的

初始响应只提供空壳，或仅提供组件内容却未让声明的样式在目标组件上生效。未声明该样式的相邻内容不得被误染。

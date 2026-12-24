# 流式 SSR 随首屏内容交付 styled-components 样式

- 适用形态：启用 styled-components 插件的开发服务，`server.ssr.mode: 'stream'`。

## 必须做到的

浏览器禁用 JavaScript 时，即使页面的延迟内容仍在等待，已到达的首屏组件也呈现其声明的样式。

## 绝不能出现的

首屏组件先以默认样式出现，要等后续内容到达或客户端脚本执行才能正确显示。未声明该样式的相邻内容不得被误染。

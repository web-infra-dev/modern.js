# 混合入口的渲染与脚本策略互不干扰

- 适用形态：生产 build + serve，同一应用包含 CSR、字符串 SSR 和流式 SSR 三种入口，native/JS HTML 与独立/合并 runtime。

## 必须做到的

原始 HTML 中，CSR 入口没有组件正文，字符串和流式入口有组件正文。显式注入 body 并使用默认脚本策略时，CSR 和字符串入口的外链脚本留在 body 且为 defer、没有 async；流式入口的外链脚本为 async、没有 defer，非 runtime 初始脚本仍在 head。合并 runtime 时，流式入口的外链入口脚本是唯一移到 body 的脚本，且不会把流式入口专用的 preload 加到 CSR 或字符串入口。

## 绝不能出现的

不能因为同一应用存在流式入口就改写其他入口的脚本位置或加载属性；合并 runtime 时不能给 CSR 或字符串入口添加流式入口专用的 preload。

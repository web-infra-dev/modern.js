---
'@modern-js/render': patch
'@modern-js/runtime': patch
---

refactor: export `CSSLinks` from `@modern-js/render/css-links`, so the runtime router and `renderSSRStream` render the stylesheet links of an RSC page with the same component

refactor: 通过 `@modern-js/render/css-links` 导出 `CSSLinks`，runtime 的路由与 `renderSSRStream` 使用同一个组件输出 RSC 页面的样式链接

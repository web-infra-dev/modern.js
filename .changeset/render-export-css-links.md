---
'@modern-js/render': patch
'@modern-js/runtime': patch
---

refactor: the runtime router and `renderSSRStream` render the stylesheet links of an RSC page with the same `CSSLinks` component. `@modern-js/render/css-links` is an internal entry through which `@modern-js/runtime` imports this component. It is not an API for applications

refactor: runtime 的路由与 `renderSSRStream` 使用同一个 `CSSLinks` 组件输出 RSC 页面的样式链接。`@modern-js/render/css-links` 是供 `@modern-js/runtime` 引用该组件的内部入口，不是面向应用的 API

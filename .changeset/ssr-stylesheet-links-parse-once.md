---
'@modern-js/runtime': patch
---

perf(runtime): parse the `<link>` tags of the HTML template once per SSR request when checking which route stylesheets are already present, instead of once per css asset

perf(runtime): SSR 判断路由样式表是否已存在时，每个请求只解析一次 HTML 模板里的 `<link>` 标签，不再对每个 css 资源各解析一次

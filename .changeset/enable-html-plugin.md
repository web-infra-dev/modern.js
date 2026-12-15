---
'@modern-js/builder': patch
---

fix(builder): generate entry HTML with the configured Document when `tools.htmlPlugin` is `true`

fix(builder): 修复显式设置 `tools.htmlPlugin: true` 时构建失败的问题，使入口 HTML 仍按配置的 Document 生成

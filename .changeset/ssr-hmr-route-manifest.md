---
'@modern-js/app-tools': patch
---

fix(ssr): keep hot-update assets out of the route manifest so streaming HTML only loads startup scripts

fix(ssr): 从路由清单中排除热更新产物，避免流式 HTML 将其作为启动脚本加载

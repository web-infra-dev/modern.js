---
'@modern-js/plugin-module-federation': patch
---

fix(plugin-module-federation): resolve Service stream `meta.stylesheets` against client `publicPath` instead of `ssrPublicPath`, and forward browser-safe `credentials`/`headers` Service policies

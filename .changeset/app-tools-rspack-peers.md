---
'@modern-js/app-tools': patch
'@modern-js/bff-core': patch
'@modern-js/bff-runtime': patch
'@modern-js/builder': patch
'@modern-js/create-request': patch
'@modern-js/i18n-utils': patch
'@modern-js/plugin': patch
'@modern-js/plugin-bff': patch
'@modern-js/plugin-data-loader': patch
'@modern-js/plugin-i18n': patch
'@modern-js/plugin-polyfill': patch
'@modern-js/plugin-ssg': patch
'@modern-js/plugin-styled-components': patch
'@modern-js/prod-server': patch
'@modern-js/render': patch
'@modern-js/runtime': patch
'@modern-js/runtime-utils': patch
'@modern-js/sandpack-react': patch
'@modern-js/server': patch
'@modern-js/server-core': patch
'@modern-js/server-runtime': patch
'@modern-js/server-utils': patch
'@modern-js/utils': patch
---

fix: provide @rspack/core in app-tools for builder plugins and align @swc/helpers with Rsbuild across packages

fix: 在 app-tools 中为构建插件提供 @rspack/core，并将各包的 @swc/helpers 依赖范围与 Rsbuild 对齐

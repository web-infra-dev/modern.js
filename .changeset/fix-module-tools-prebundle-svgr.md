---
'@modern-js/module-tools': patch
---

fix(module-tools): rebuild the prebundled @svgr/core, @svgr/plugin-svgo and @rollup/plugin-json so they include svgo 3.3.5, js-yaml 4.3.3 and picomatch 4.0.4. typescript is now an external of the svgr bundles.

fix(module-tools): 重新预打包 @svgr/core、@svgr/plugin-svgo 和 @rollup/plugin-json，使其内置 svgo 3.3.5、js-yaml 4.3.3 和 picomatch 4.0.4。svgr 产物中的 typescript 改为外部依赖。

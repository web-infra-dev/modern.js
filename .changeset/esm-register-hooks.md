---
'@modern-js/app-tools': patch
---

fix(app-tools): compile TypeScript in `"type": "module"` apps with `module.registerHooks()`, which avoids the `module.register()` deprecation warning (DEP0205) on Node.js 26

fix(app-tools): `"type": "module"` 应用改用 `module.registerHooks()` 编译 TypeScript，避免在 Node.js 26 上出现 `module.register()` 的弃用警告（DEP0205）

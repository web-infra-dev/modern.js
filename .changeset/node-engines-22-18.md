---
'@modern-js/app-tools': minor
'@modern-js/create': minor
'@modern-js/mcp-apps': minor
'@modern-js/plugin-data-loader': minor
'@modern-js/plugin-i18n': minor
'@modern-js/prod-server': minor
'@modern-js/runtime': minor
'@modern-js/server-core': minor
---

chore: drop Node.js 20 support by raising `engines.node` to `^22.18.0 || >=24.3.0`, and warn in the `modern` CLI below Node.js 22.18.0

chore: 不再支持 Node.js 20，将 `engines.node` 提升至 `^22.18.0 || >=24.3.0`，并在低于 Node.js 22.18.0 时由 `modern` 命令行给出警告

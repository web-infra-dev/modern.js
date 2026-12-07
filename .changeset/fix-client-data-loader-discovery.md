---
'@modern-js/runtime': patch
'@modern-js/plugin-data-loader': patch
---

fix: attach page/splat route convention files regardless of readdir order and resolve clientData across JS/TS extensions

fix: 修复 nestedRoutes 扫描受 readdir 顺序影响丢弃 page/splat 约定文件的问题，并支持跨 JS/TS 扩展名解析 clientData 文件

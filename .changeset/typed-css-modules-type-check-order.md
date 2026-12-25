---
'@modern-js/builder': patch
---

fix(builder): wait for CSS Modules declarations before running type checker

fix(builder): 开启 CSS Modules 类型声明生成时，等待声明生成完成后再启动类型检查以避免并发竞态

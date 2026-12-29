---
'@modern-js/plugin-i18n': patch
---

fix(i18n): let CSR and SSR applications update the language cookie on language switches so subsequent redirects honor the selection

fix(i18n): 修复 CSR 和 SSR 应用切换语言后无法更新语言 Cookie，导致再次访问时重定向到旧语言的问题

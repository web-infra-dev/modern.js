---
'@modern-js/plugin-i18n': patch
---

fix(i18n): persist CSR language switches across redirects even when a legacy HttpOnly cookie prevents browser updates

fix(i18n): 修复旧版 HttpOnly Cookie 阻止浏览器更新语言偏好，导致 CSR 入口重定向后丢失语言选择的问题

---
'@modern-js/server': patch
---

fix(server): keep dev server reloads working when consecutive edits are observed during file truncation

fix(server): 修复连续编辑时文件监听器两次读到空文件导致开发服务器漏掉热重载的问题

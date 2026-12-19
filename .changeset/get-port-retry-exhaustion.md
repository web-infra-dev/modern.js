---
'@modern-js/utils': patch
---

fix(utils): throw instead of returning an unchecked port when getPort exhausts its retries

fix(utils): getPort 重试耗尽时抛出错误，不再返回未经检查的端口

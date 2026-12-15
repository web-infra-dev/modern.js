---
'@modern-js/runtime': patch
---

fix(runtime): serialize concurrent Document entry writes and retry transient Windows EPERM/EACCES/EBUSY rename failures

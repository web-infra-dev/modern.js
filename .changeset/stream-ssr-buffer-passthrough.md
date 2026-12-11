---
'@modern-js/runtime': patch
---

perf(runtime): pass streaming SSR chunks after the shell through as bytes instead of decoding and re-encoding them when no deferred data script can be inserted

perf(runtime): 流式 SSR 在不会插入 deferred 数据脚本时，shell 之后的分块直接按字节透传，不再先解码成字符串再重新编码

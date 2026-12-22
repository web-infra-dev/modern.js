---
'@modern-js/runtime': patch
---

perf(runtime): skip text, attribute value and script runs at once when streaming SSR places deferred data scripts, instead of tokenizing them char by char

perf(runtime): 流式 SSR 放置 deferred 数据脚本时整段跳过文本、属性值和脚本内容，不再逐字符解析

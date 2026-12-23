# 整页合用首屏预算

- 适用形态：流式与字符串 SSR 的生产构建告警及页面交付。

## 必须做到的

入口、各级 layout 和 page 合在一起计算 `critical` 预算。预算足够时所需 JS 都被预载且不告警；预算不足时布局保留、页面资源转为 visible 并给出指向该页的构建告警。同一 CSS URL 不能同时作为 stylesheet 和 preload，也不能重复 preload；流式样例的入口 CSS 单独 preload，字符串样例已有该 stylesheet 时页面 JS 仍留在首屏预算。

## 绝不能出现的

不能每层各算一遍，不能预算不足就丢掉资源，不能把同一 CSS URL 同时当 stylesheet 和 preload 或多次 preload，也不能靠丢弃入口组件正文或样式来省出预算。

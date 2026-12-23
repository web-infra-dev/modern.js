# 分阶段预取沿用最终跨域设置

- 适用形态：流式 SSR 生产服务，同源 SRI 与跨源 bundler 配置对照。

## 必须做到的

只启用 SRI、没有另配凭据模式时，同源资源的 visible prefetch 实际收到的 link 使用 anonymous；不启用 SRI 时，跨源资源提示遵循 bundler 最终设置的 anonymous。

## 绝不能出现的

不能配置已经写进 HTML 但用户实际收到的 link 缺少必要的跨域属性，也不要求每个 visible prefetch 自带文件摘要。

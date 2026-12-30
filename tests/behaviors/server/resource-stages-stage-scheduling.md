# 页面阶段、元素意图和链接导航可在实际下载与报告中区分

- 适用形态：流式、字符串 SSR 与 CSR 的生产服务，支持 prefetch 的正常 Chromium，含多字节源码。

## 必须做到的

visible、idle、自定义阶段和交互资源分别归入对应阶段并产生成功的完成记录；同一阶段的两个独有资源按声明顺序发起；visible 不晚于 interactive，自定义阶段在配置的前置阶段后、未主动 mark 时仍按 timeout 到达。交互前不预取该元素资源，hover 后预取其 JS 和 CSS，但只记录下载、不执行模块。同一路由文件在链接 hover 后仅记录 linkRequested，点击后 linkRequested 不晚于 requested、requested 不晚于 loaded，并在同一文档成功导航。

## 绝不能出现的

不能只修改报告而没有实际下载，不能使用错误的公共路径，不能在预取时执行模块，不能把 idle 提前下载说成自定义阶段已经到达，也不要求下载完成的先后与发起顺序相同。

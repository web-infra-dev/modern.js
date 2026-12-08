# 选择预渲染范围

已有按入口计算的配置时，先确认哪些入口应生成静态页面，不要以全局 `ssg: true` 替换它。[按入口配置 SSG](https://modernjs.dev/configure/app/output/ssgByEntries.html)。

动态路由还需要确定构建时可枚举的路径以及每页的数据。见 [SSG 指南](https://modernjs.dev/guides/basic-features/render/ssg.html) 的 `ssgParams` 与 `loader`。

# SSG 构建为路由应用的配置语言路由生成静态页面

- 适用形态：生产构建 + SSG 插件，约定式 `[lang]` 路由应用，配置路由包含 `/zh/about` 与 `/en/about`

## 必须做到的

使用 SSG 配置构建退出码为 0，本次构建生成 `dist-ssg/html/index/zh/about/index.html` 含 `关于` 与 `dist-ssg/html/index/en/about/index.html` 含 `About`。

## 绝不能出现的

- 任一语言页面未生成。
- 生成页面是空壳或显示另一语言。
- 构建失败却把旧产物当作本次构建结果。
